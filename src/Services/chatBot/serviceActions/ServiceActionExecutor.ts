import Session from '../../../Models/Session'
import * as Messages from '../Messages'
import { MessagesEnum } from '../MessagesEnum'
import { cancelService, insistService, SendMessage } from '../deterministic/DeterministicHandlers'
import { ServiceAction } from './ServiceActionClassifier'

export { SendMessage }

export interface ServiceActionLogContext {
  wpClientId: string
  chatId: string
  messageId: string
  hasSession: boolean
}

function logServiceAction(
  context: ServiceActionLogContext,
  action: ServiceAction,
  serviceId: string | null
): void {
  console.log(
    JSON.stringify({
      event: 'service_action',
      wpClientId: context.wpClientId,
      chatId: context.chatId,
      messageId: context.messageId,
      action,
      serviceId,
      hasSession: context.hasSession,
    })
  )
}

/**
 * Executes one classified service action and logs a single `service_action`
 * line (design D9/D13, task 7.4). Shared by the two entry points that wire the
 * service-action step: `WhatsAppClient.onMessageReceived` (button replies and
 * text from a chat with no session, with no `session` argument) and
 * `TurnDispatcher` (the merged turn once a session exists, before choosing a
 * flow).
 *
 * - `CANCEL` cancels the service and sends nothing itself: `CANCELED` stays
 *   event-driven through the existing notification/`serviceChanged` paths
 *   (design D13, task 7.6).
 * - `CONFIRM_CANCEL` leaves the service untouched and sends the confirmation
 *   prompt, only when it is enabled.
 * - `INSIST` re-queues and sends `INSISTING` only when there is an active
 *   service to re-queue. Re-creating a just-expired service with none is task
 *   7.5's re-book-ticket hook; until then this is a clean no-op, matching the
 *   "No active service" scenario (nothing executed, nothing sent).
 * - `KEEP` is a pure no-op: the service stays active and nothing is sent.
 */
export async function executeServiceAction(
  action: ServiceAction,
  serviceId: string | null,
  session: Session | undefined,
  sendMessage: SendMessage,
  logContext: ServiceActionLogContext
): Promise<void> {
  switch (action) {
    case ServiceAction.CANCEL:
      await cancelService(serviceId, session)
      break
    case ServiceAction.CONFIRM_CANCEL: {
      const message = Messages.getSingleMessage(MessagesEnum.CONFIRM_CANCEL)
      if (message.enabled) {
        await sendMessage(message)
      }
      break
    }
    case ServiceAction.INSIST:
      // task 7.5 owns consuming the re-book ticket when there is no active
      // service to re-queue; until then, no ticket means no side effect.
      if (serviceId) {
        await insistService(serviceId, session, sendMessage)
      }
      break
    case ServiceAction.KEEP:
      break
  }

  logServiceAction(logContext, action, serviceId)
}
