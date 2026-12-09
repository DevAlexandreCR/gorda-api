import MessageHelper from '../../Helpers/MessageHelper'
import Session from '../../Models/Session'
import { WpMessage } from '../../Types/WpMessage'
import { Store } from '../store/Store'
import { MessageTypes } from '../whatsapp/constants/MessageTypes'
import { runAgentTurn } from './agent/AgentTurn'
import { runLocationAssistantTurn } from './assistant/LocationAssistantFlow'
import { sendGatedMessage } from './TurnSupport'
import { handleInTripMessage } from './deterministic/DeterministicHandlers'
import { classifyServiceAction, ServiceAction } from './serviceActions/ServiceActionClassifier'
import { executeServiceAction } from './serviceActions/ServiceActionExecutor'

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
 * exists") — without reaching the agent; SERVICE_IN_PROGRESS on a chatBot
 * line runs the agent only when agentInTrip is enabled, otherwise falls back
 * to the cancel-only deterministic handler (now mostly superseded by the D9
 * step above, kept as a harmless fallback for cancel-shaped text the
 * classifier does not recognize). Neither flag set is a no-op.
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
    // is logged for that fallthrough case: this step never actually ran. INSIST keeps
    // short-circuiting unconditionally — INSIST with no bound service is task 7.5's
    // re-book-ticket seam (ServiceActionExecutor's own no-op), not a message the agent
    // or assistant flow should ever see.
    const shortCircuits = action === ServiceAction.INSIST || Boolean(session.service_id)
    if (action && shortCircuits) {
      await executeServiceAction(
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
      return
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

  // BOOKING, or REQUESTING_SERVICE not silenced above (the CANCEL/INSIST buttons
  // and clear/ambiguous cancel texts were already short-circuited by the D9 step
  // above; anything cancel-shaped that reaches here is handled by the agent's
  // own cancel_service action instead).
  await runAgentTurn(session, message)
}
