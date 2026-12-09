import * as Sentry from '@sentry/node'
import Container from '../../../Container/Container'
import ChatIdHelper from '../../../Helpers/ChatIdHelper'
import Service from '../../../Models/Service'
import Session from '../../../Models/Session'
import ServiceRepository from '../../../Repositories/ServiceRepository'
import { Store } from '../../store/Store'
import { consumeRebookTicket, RebookTicket } from './RebookTicketStore'

async function createServiceFromTicket(
  wpClientId: string,
  chatId: string,
  ticket: RebookTicket
): Promise<string> {
  const service = new Service()
  service.wp_client_id = wpClientId
  service.client_id = ChatIdHelper.toCanonicalClientId(chatId)
  service.start_loc = ticket.place
  service.phone = ticket.phone
  service.name = ticket.name
  if (ticket.comment) service.comment = ticket.comment

  try {
    service.client_completed_services_count = await Container.getServiceHistoryRepository().count({
      clientId: service.client_id,
      status: 'terminated',
      excludeDriverOrigin: true,
    })
  } catch (error) {
    service.client_completed_services_count = 0
    Sentry.captureException(error)
  }

  const dbService = await ServiceRepository.create(service)
  if (!dbService.id) {
    throw new Error('ServiceRepository.create returned no id')
  }
  return dbService.id
}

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
 * How the new service links back to a conversation depends on which entry
 * point produced this call:
 * - TurnDispatcher's unconditional INSIST short-circuit (design D9) always
 *   has a `session` — it is the one running this very turn, already
 *   persisted — so the new service links onto it directly (setService +
 *   REQUESTING_SERVICE) instead of creating a second, parallel one.
 * - WhatsAppClient's session-less service-action step never has a session at
 *   all. Only a `chatBot` line also creates one there, through ChatBot's
 *   existing creation path (`createLinkedSession`, register-before-persist,
 *   same as `findOrCreateSession`) so later agent turns have context; an
 *   `assistant` line gets the service only, same as an operator-created one
 *   with no session (design D13).
 *
 * The new service is announced like any other new service — `functions`
 * writes the `new` RTDB notification and `onNewService` sends
 * `SERVICE_CREATED` — so nothing is sent from here.
 */
export async function rebookExpiredService(
  wpClientId: string,
  chatId: string,
  session: Session | undefined
): Promise<void> {
  const ticket = consumeRebookTicket(wpClientId, chatId)
  if (!ticket) return

  const serviceId = await createServiceFromTicket(wpClientId, chatId, ticket)

  if (session) {
    await session.setService(serviceId)
    await session.setStatus(Session.STATUS_REQUESTING_SERVICE)
    return
  }

  const wpClient = Store.getInstance().wpClients[wpClientId]
  if (!wpClient?.chatBot) return

  const whatsappClient = Store.getInstance().getWhatsAppClient(wpClientId)
  await whatsappClient?.getChatBot()?.createLinkedSession(chatId, serviceId)
}
