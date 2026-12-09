import * as Sentry from '@sentry/node'
import Session from '../../../Models/Session'
import { Store } from '../../store/Store'
import { createService } from '../ServiceBooking'
import * as Messages from '../Messages'
import { MessagesEnum } from '../MessagesEnum'
import { SendMessage } from '../deterministic/DeterministicHandlers'
import { consumeRebookTicket } from './RebookTicketStore'

/**
 * Consumes the re-book ticket CancelPendingServicesJob left for this
 * line/client (design D13 "Re-booking after expiry", task 7.5) and, when one
 * is still live, creates a replacement service with the same pickup place,
 * comment and client data — no questions asked. Called from
 * ServiceActionExecutor's INSIST branch exactly when resolveActiveService
 * found no active service to re-queue, which is the only other reason an
 * INSIST tap can reach this point. consumeRebookTicket reads and deletes the
 * ticket in one synchronous step before this function's first `await`, so a
 * double tap (spec "Double tap") can never consume it twice.
 *
 * Fix F3: the service itself is created through `ServiceBooking.createService`,
 * the same shared core `bookService` uses, so this path gets the city/country
 * normalization of `start_loc` and the fix F2 re-book-ticket invalidation for
 * free, instead of duplicating them. The turn-validity gate only applies when
 * a session is given — see below.
 *
 * How the new service links back to a conversation depends on which entry
 * point produced this call:
 * - TurnDispatcher's unconditional INSIST short-circuit (design D9) always
 *   has a `session` — it is the one running this very turn, already
 *   persisted, so `assertStillValid` is that session's `assertTurnStillValid`
 *   (same turn gate `bookService` uses) — and the new service links onto it
 *   directly (setService + REQUESTING_SERVICE) instead of creating a second,
 *   parallel one.
 * - WhatsAppClient's session-less service-action step never has a session, and
 *   so has no turn to gate on. Only a `chatBot` line also creates one there,
 *   through ChatBot's existing creation path (`createLinkedSession`,
 *   register-before-persist, same as `findOrCreateSession`) so later agent
 *   turns have context; an `assistant` line gets the service only, same as an
 *   operator-created one with no session (design D13).
 *
 * Fix F3: on a failure linking the new service to a session or chat (the
 * `setService`/`createLinkedSession` write), `ERROR_CREATING_SERVICE` is sent
 * through the caller's `sendMessage` (gated on `enabled`, same convention as
 * every other catalog send — design D13's "session's gated send when a
 * session exists, otherwise WhatsAppClient.sendMessage").
 *
 * The new service is announced like any other new service — `functions`
 * writes the `new` RTDB notification and `onNewService` sends
 * `SERVICE_CREATED` — so nothing is sent from here on the success path.
 *
 * Fix F7: returns whether a ticket was actually found and consumed, so
 * `ServiceActionExecutor` can report the INSIST action as handled or not —
 * `false` (no ticket, spec "Too late"/"Customer had canceled") means the tap
 * did nothing at all, and the caller must let the message fall through to
 * ordinary processing instead of swallowing it. Once a ticket is found it is
 * already deleted (`consumeRebookTicket`'s one-step read+delete), so every
 * branch past that point returns `true` — the action ran, even on the
 * failure-reporting path below, which still attempted the creation.
 */
export async function rebookExpiredService(
  wpClientId: string,
  chatId: string,
  session: Session | undefined,
  sendMessage: SendMessage
): Promise<boolean> {
  const ticket = consumeRebookTicket(wpClientId, chatId)
  if (!ticket) return false

  const dbService = await createService({
    wpClientId,
    chatId,
    place: ticket.place,
    phone: ticket.phone,
    name: ticket.name,
    comment: ticket.comment,
    assertStillValid: session ? () => session.assertTurnStillValid() : async () => undefined,
  })
  const serviceId = dbService.id as string

  async function reportCreationFailure(e: Error): Promise<void> {
    console.error('error rebooking expired service', chatId, e.message, e.stack)
    Sentry.captureException(e)
    const message = Messages.getSingleMessage(MessagesEnum.ERROR_CREATING_SERVICE)
    if (message.enabled) await sendMessage(message)
  }

  if (session) {
    session.service_id = serviceId
    await session
      .setService(serviceId)
      .then(async () => {
        await session.setStatus(Session.STATUS_REQUESTING_SERVICE)
      })
      .catch(async (e: Error) => {
        await reportCreationFailure(e)
        await session.setStatus(Session.STATUS_BOOKING)
      })
    return true
  }

  const wpClient = Store.getInstance().wpClients[wpClientId]
  if (!wpClient?.chatBot) return true

  const whatsappClient = Store.getInstance().getWhatsAppClient(wpClientId)
  await whatsappClient
    ?.getChatBot()
    ?.createLinkedSession(chatId, serviceId)
    ?.catch(reportCreationFailure)
  return true
}
