import Session from '../../../Models/Session'
import * as Messages from '../Messages'
import { MessagesEnum } from '../MessagesEnum'
import { cancelService, insistService, SendMessage } from '../deterministic/DeterministicHandlers'
import { ServiceAction } from './ServiceActionClassifier'
import { rebookExpiredService } from './RebookService'

export { SendMessage }

export interface ServiceActionLogContext {
  wpClientId: string
  chatId: string
  messageId: string
  hasSession: boolean
}

// Fix F7: logs unconditionally, one line per classified action, with a `handled`
// flag — not "only actions that ran" — so the log stays a complete record of every
// classified tap/text even when it did nothing (e.g. INSIST with no active service
// and no live re-book ticket, spec "Too late"). `handled` is `true` for every
// action except that one case: see executeServiceAction's own comment.
function logServiceAction(
  context: ServiceActionLogContext,
  action: ServiceAction,
  serviceId: string | null,
  handled: boolean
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
      handled,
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
 *   (design D13, task 7.6). With no active service there is nothing to
 *   cancel — a no-op (spec "No active service": nothing executed, nothing
 *   sent). `cancelService` already no-ops safely on a null id; the guard here
 *   keeps that contract explicit at this layer too, symmetric with the other
 *   three actions below.
 * - `CONFIRM_CANCEL` leaves the service untouched and sends the confirmation
 *   prompt, only when it is enabled and there is an active service — with
 *   none, asking "do you want to cancel?" would be answering a question the
 *   customer never asked (same "No active service" scenario).
 * - `INSIST` re-queues and sends `INSISTING` only when there is an active
 *   service to re-queue AND `insistService` actually commits the requeue
 *   (fix, validator finding L1: it won't when the bound service id is stale —
 *   already terminal by the time this turn runs). Whenever that didn't
 *   happen — no bound service id, or a bound id that failed to requeue — this
 *   instead tries to consume a re-book ticket CancelPendingServicesJob may
 *   have left for this line/client (design D13 "Re-booking after expiry",
 *   task 7.5); with no live ticket either, this is a clean no-op, same as
 *   before.
 * - `KEEP` is a pure no-op: the service stays active and nothing is sent.
 *
 * Callers decide separately whether "no active service" should still count as
 * this step having run at all: `WhatsAppClient`'s session-less step always
 * calls this (and always logs, below) once a message classifies as an action;
 * `TurnDispatcher` instead skips calling this entirely for CANCEL/
 * CONFIRM_CANCEL/KEEP with no bound service, letting the turn fall through to
 * the normal flow instead (see its own comment) — so no `service_action` line
 * is logged for that case there.
 *
 * Fix F7: returns whether the action actually did something (`handled`), so
 * both callers can tell a swallowed action apart from one that classified but
 * had nothing to act on. Every action is `handled: true` except INSIST with no
 * bound service and no live re-book ticket (spec "Too late"/"Customer had
 * canceled") — `rebookExpiredService` itself reports that case as `false`.
 * When `handled` is `false`, the caller MUST let the message continue to
 * ordinary processing instead of swallowing it: `WhatsAppClient.
 * runServiceActionStep` falls through to `isProcessableMsg`/the chatbot path,
 * and `TurnDispatcher` falls through to its own normal flow, the same way it
 * already does for CANCEL/CONFIRM_CANCEL/KEEP with no bound service.
 */
export async function executeServiceAction(
  action: ServiceAction,
  serviceId: string | null,
  session: Session | undefined,
  sendMessage: SendMessage,
  logContext: ServiceActionLogContext
): Promise<boolean> {
  let handled = true
  switch (action) {
    case ServiceAction.CANCEL:
      if (serviceId) {
        await cancelService(serviceId, session)
      }
      break
    case ServiceAction.CONFIRM_CANCEL: {
      if (serviceId) {
        const message = Messages.getSingleMessage(MessagesEnum.CONFIRM_CANCEL)
        // Fix F6: Store.findMessageById synthesizes an always-enabled DEFAULT_MESSAGE
        // placeholder (its `id` comes back as DEFAULT_MESSAGE, not CONFIRM_CANCEL)
        // when the CONFIRM_CANCEL catalog row is missing — e.g. its seed migration
        // hasn't run yet. Sending that literal placeholder text to the customer
        // would be worse than sending nothing, so this only sends a message that is
        // actually the CONFIRM_CANCEL row.
        if (message.id === MessagesEnum.CONFIRM_CANCEL && message.enabled) {
          await sendMessage(message)
        }
      }
      break
    }
    case ServiceAction.INSIST: {
      // Fix (validator finding L1): a bound service id no longer guarantees
      // insistService actually did anything — it only commits while the
      // service is still pending. A bound-but-stale id is treated exactly
      // like no bound id: fall through to the re-book-ticket path below.
      const requeued = serviceId ? await insistService(serviceId, session, sendMessage) : false
      if (!requeued) {
        handled = await rebookExpiredService(
          logContext.wpClientId,
          logContext.chatId,
          session,
          sendMessage
        )
      }
      break
    }
    case ServiceAction.KEEP:
      break
  }

  logServiceAction(logContext, action, serviceId, handled)
  return handled
}
