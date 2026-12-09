import MessageHelper from '../../Helpers/MessageHelper'
import Session from '../../Models/Session'
import { WpMessage } from '../../Types/WpMessage'
import { Store } from '../store/Store'
import { MessageTypes } from '../whatsapp/constants/MessageTypes'
import { runAgentTurn } from './agent/AgentTurn'
import { runLocationAssistantTurn } from './assistant/LocationAssistantFlow'
import { sendGatedMessage } from './TurnSupport'
import {
  cancelService,
  handleInTripMessage,
  insistService,
  isCancelButton,
  isInsistMessage,
} from './deterministic/DeterministicHandlers'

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
 * Precedence mirrors design D5's pseudocode exactly: SUPPORT/COMPLETED is a
 * no-op regardless of line settings; an `assistant` line always runs the
 * deterministic location flow (a line is never configured with both flags,
 * but if it were, assistant wins, same order as the design table); a
 * `chatBot` line runs the agent, except the CANCEL/INSIST *button* replies in
 * REQUESTING_SERVICE, which are short-circuited deterministically without a
 * model call (free text "cancelar" still reaches the agent, which owns its
 * own cancel_service action there); a merged turn that is only courtesy or
 * only a location is silenced the same way once a service exists — in
 * REQUESTING_SERVICE, and in SERVICE_IN_PROGRESS when agentInTrip is
 * enabled (design D7, status-agnostic: "while a service exists") — without
 * reaching the agent; SERVICE_IN_PROGRESS on a chatBot line runs the agent
 * only when agentInTrip is enabled, otherwise falls back to the cancel-only
 * deterministic handler. Neither flag set is a no-op.
 */
export async function dispatchTurn(session: Session, message: WpMessage): Promise<void> {
  if (session.status === Session.STATUS_SUPPORT || session.status === Session.STATUS_COMPLETED) {
    return
  }

  const wpClient = Store.getInstance().wpClients[session.wp_client_id]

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
    if (isCancelButton(message)) {
      await cancelService(session.service_id, session)
      return
    }
    if (isInsistMessage(message)) {
      await insistService(session.service_id, session, (m) => sendGatedMessage(session, m))
      return
    }
    if (session.service_id && isSilentTurn(message)) {
      return
    }
  }

  // BOOKING, or REQUESTING_SERVICE not short-circuited above (including free
  // text "cancelar", which the agent handles via its own cancel_service action).
  await runAgentTurn(session, message)
}
