import MessageHelper from '../../Helpers/MessageHelper'
import Session from '../../Models/Session'
import { WpMessage } from '../../Types/WpMessage'
import { ChatBotMessage } from '../../Types/ChatBotMessage'
import { Store } from '../store/Store'
import { MessageTypes } from '../whatsapp/constants/MessageTypes'
import { runAgentTurn } from './agent/AgentTurn'
import { runLocationAssistantTurn } from './assistant/LocationAssistantFlow'
import { sendGatedMessage } from './TurnSupport'
import { bookPin, resolvePinPlace } from './PinBooking'
import { handleInTripMessage } from './deterministic/DeterministicHandlers'
import { classifyServiceAction, ServiceAction } from './serviceActions/ServiceActionClassifier'
import { executeServiceAction } from './serviceActions/ServiceActionExecutor'
import { pinTextNote } from './PinTextNote'
import { MAX_SERVICE_COMMENT_LENGTH, NOTE_SEPARATOR } from '../../Repositories/ServiceRepository'

// Design D7: while a service exists, a merged turn made only of courtesy/acknowledgment
// words (MessageHelper.isCourtesyMessage, extended with "me avisas"/"quedo atento" style
// acknowledgments) or only of a GPS location produces no reply and no model call.
function isSilentTurn(message: WpMessage): boolean {
  if (message.type === MessageTypes.LOCATION) {
    return !message.msg || MessageHelper.isCourtesyMessage(message.msg)
  }
  return message.type === MessageTypes.TEXT && MessageHelper.isCourtesyMessage(message.msg)
}

/**
 * Design D3 ("GPS location fixes the place without search"): a GPS pin arriving on a
 * `chatBot` line while the session is still `BOOKING` never reaches `search_place` —
 * `toolsForTurn` already withholds that tool for any turn with a location. A pin with
 * no other text is booked here directly, through the shared `bookPin` (`PinBooking`,
 * also used by the `assistant` flow, task 8.1), with no model call at all (spec "Pin
 * without a name"). A pin with text pre-sets the place with the shared coverage-check-
 * then-resolve step (`resolvePinPlace`) and then runs the agent as usual: the model
 * sees a confirmed place and an un-offered `search_place`, so only `set_comment` (the
 * reference text, spec "Pin plus reference in one message") and `set_client_name`
 * are meaningful — D1's automatic booking (`AgentExecutor.autoBookIfReady`) books
 * once the model's actions have run. Either way the coverage check is preserved: a
 * pin outside the covered city ends the session with `NON_COVERED_AREA` and no
 * booking, agent call or place ever gets set.
 *
 * Design D3 (task 10.1, added after the 2026-12-09 QA run): the text that arrives
 * with the pin is kept as `session.state.comment` by this function itself, before
 * the agent runs — `AgentExecutor.autoBookIfReady` already books with whatever
 * `session.state.comment` holds, and a later `set_comment` still replaces it. This
 * is safe to write ahead of the turn gate because the turn queue never runs two
 * turns of one session at once, and a superseded turn is re-merged and re-seeded by
 * the winning one.
 */
async function handleBookingPin(session: Session, message: WpMessage): Promise<void> {
  const location = message.location
  if (!location) return
  const sendMessage = (m: ChatBotMessage) => sendGatedMessage(session, m)

  if (message.msg.trim() === '') {
    await bookPin(session, location, sendMessage)
    return
  }

  const place = await resolvePinPlace(session, location, sendMessage)
  if (!place) return // non-covered: NON_COVERED_AREA already sent, session completed

  await session.setPlace(place)

  const note = pinTextNote(message.msg)
  if (note) {
    const existingComment = session.state.comment
    if (!existingComment) {
      await session.setState({ comment: note })
    } else {
      const merged = `${existingComment}${NOTE_SEPARATOR}${note}`
      if (merged.length <= MAX_SERVICE_COMMENT_LENGTH) {
        await session.setState({ comment: merged })
      }
    }
  }

  await runAgentTurn(session, message)
}

/**
 * Dispatches one conversation turn by the WhatsApp line's mode (design D5,
 * spec chatbot-session-state "Dispatch by line mode"). Session.processMessage
 * calls this in place of the deleted ResponseContext.getResponse(status) map.
 *
 * Design D9 ("Service actions are a pre-dispatch step") runs first, ahead of
 * even the SUPPORT/COMPLETED no-op: on any line with `chatBot` or `assistant`
 * enabled, a merged turn that classifies as a service action (the CANCEL/
 * INSIST/KEEP button replies, or a clear/ambiguous cancel text) is executed
 * deterministically in every status and never reaches a flow or the agent —
 * this is also where the CANCEL/INSIST button short-circuits that used to
 * live inside REQUESTING_SERVICE now run. A line with neither flag enabled
 * never classifies a message (spec "Line without a bot mode").
 *
 * Precedence for everything else mirrors design D5's pseudocode exactly:
 * SUPPORT/COMPLETED is a no-op regardless of line settings; an `assistant`
 * line always runs the deterministic location flow (a line is never
 * configured with both flags, but if it were, assistant wins, same order as
 * the design table); a `chatBot` line runs the agent; a merged turn that is
 * only courtesy or only a location is silenced the same way once a service
 * exists — in REQUESTING_SERVICE, and in SERVICE_IN_PROGRESS when
 * agentInTrip is enabled (design D7, status-agnostic: "while a service
 * exists") — without reaching the agent; a BOOKING turn on a `chatBot` line
 * that carries a GPS location is handled by handleBookingPin (design D3, task
 * 5.3) instead of reaching the agent directly — a pin with no other text is
 * booked with no model call, a pin with text pre-sets the place and still
 * runs the agent; SERVICE_IN_PROGRESS on a chatBot line runs the agent only
 * when agentInTrip is enabled, otherwise falls back to the cancel-only
 * deterministic handler (now mostly superseded by the D9 step above, kept as
 * a harmless fallback for cancel-shaped text the classifier does not
 * recognize). Neither flag set is a no-op.
 */
export async function dispatchTurn(session: Session, message: WpMessage): Promise<void> {
  const wpClient = Store.getInstance().wpClients[session.wp_client_id]

  if (wpClient?.chatBot || wpClient?.assistant) {
    const action = classifyServiceAction(message)
    // Follow-up to the initial D9 wiring: CANCEL/CONFIRM_CANCEL/KEEP only short-circuit
    // when the session actually has a bound service. With none (e.g. "cancela, mejor
    // otro día" from a BOOKING session before any service exists), there is nothing to
    // cancel/confirm/keep, and swallowing the turn here would silently drop a message a
    // normal flow should see — it falls through below instead (the agent, or the
    // assistant flow, interprets it as ordinary conversation). No `service_action` line
    // is logged for that fallthrough case: this step never actually ran. INSIST always
    // calls executeServiceAction too (task 7.5's re-book-ticket seam) — but fix F7:
    // when it reports `handled: false` (no bound service AND no live re-book ticket,
    // spec "Too late"/"Customer had canceled"), the tap did nothing at all, so the turn
    // falls through to the normal flow below exactly like the no-bound-service
    // fallthrough case above, instead of dead-ending here.
    const shortCircuits = action === ServiceAction.INSIST || Boolean(session.service_id)
    if (action && shortCircuits) {
      const handled = await executeServiceAction(
        action,
        session.service_id,
        session,
        (m) => sendGatedMessage(session, m),
        {
          wpClientId: session.wp_client_id,
          chatId: session.chat_id,
          messageId: message.id,
          hasSession: true,
        }
      )
      if (handled) return
    }
  }

  if (session.status === Session.STATUS_SUPPORT || session.status === Session.STATUS_COMPLETED) {
    return
  }

  if (wpClient?.assistant) {
    await runLocationAssistantTurn(session, message)
    return
  }

  if (!wpClient?.chatBot) {
    return
  }

  if (session.status === Session.STATUS_SERVICE_IN_PROGRESS) {
    if (wpClient.agentInTrip) {
      if (session.service_id && isSilentTurn(message)) {
        return
      }
      await runAgentTurn(session, message)
    } else {
      await handleInTripMessage(session, message)
    }
    return
  }

  if (session.status === Session.STATUS_REQUESTING_SERVICE) {
    if (session.service_id && isSilentTurn(message)) {
      return
    }
  }

  // Design D3 (task 5.3): a BOOKING turn carrying a GPS location is booked (or
  // pre-sets the place for the agent run below) by handleBookingPin, never
  // reaching the fallthrough runAgentTurn call directly.
  if (session.status === Session.STATUS_BOOKING && message.type === MessageTypes.LOCATION) {
    await handleBookingPin(session, message)
    return
  }

  // BOOKING, or REQUESTING_SERVICE not silenced above (the CANCEL/INSIST buttons
  // and clear/ambiguous cancel texts were already short-circuited by the D9 step
  // above; anything cancel-shaped that reaches here is handled by the agent's
  // own cancel_service action instead).
  await runAgentTurn(session, message)
}
