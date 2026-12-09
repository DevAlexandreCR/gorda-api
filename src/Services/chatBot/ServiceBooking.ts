import Session from '../../Models/Session'
import Service from '../../Models/Service'
import { Store } from '../store/Store'
import ServiceRepository from '../../Repositories/ServiceRepository'
import Container from '../../Container/Container'
import ChatIdHelper from '../../Helpers/ChatIdHelper'
import * as Sentry from '@sentry/node'
import * as Messages from './Messages'
import { MessagesEnum } from './MessagesEnum'
import { PlaceInterface } from '../../Interfaces/PlaceInterface'
import { ClientInterface } from '../../Interfaces/ClientInterface'
import { ChatBotMessage } from '../../Types/ChatBotMessage'
import { ServiceInterface } from '../../Interfaces/ServiceInterface'
import { invalidateRebookTicket } from './serviceActions/RebookTicketStore'
import { cleanDisplayName } from '../places/PlaceMatcher'

export interface BookServiceParams {
  place: PlaceInterface
  client: ClientInterface
  comment?: string | null
  // The caller's outbound-send path (turn gate + persistence, e.g.
  // ResponseContract.sendMessage/TurnSupport): only used on the setService
  // failure branch, to report ERROR_CREATING_SERVICE exactly as today.
  sendMessage: (message: ChatBotMessage) => Promise<void>
}

export interface CreateServiceParams {
  wpClientId: string
  chatId: string
  place: PlaceInterface
  phone: string
  name: string
  comment?: string | null
  // Invoked immediately before the write (design D3): the only gate point
  // protecting the service-booking write itself. Callers with no turn to
  // validate (fix F3: RebookService's session-less path) pass a no-op.
  assertStillValid: () => Promise<void>
}

/**
 * Shared booking core (fix F3, design D3/D7, task 2.6): computes the client's
 * completed-services count, normalizes the pickup place's city/country,
 * creates the service, gates the write behind `assertStillValid`, and
 * invalidates any live re-book ticket for this line/client (fix F2). Pure data
 * creation — no session or send-path awareness; `bookService` below and
 * `RebookService.rebookExpiredService` each wire the result into their own
 * session/linking logic.
 */
export async function createService(params: CreateServiceParams): Promise<ServiceInterface> {
  const { wpClientId, chatId, place, phone, name, comment = null, assertStillValid } = params

  const service = new Service()
  service.wp_client_id = wpClientId
  service.client_id = ChatIdHelper.toCanonicalClientId(chatId)
  const cityId = place.cityId || 'popayan'
  service.start_loc = {
    ...place,
    // Task 10.3 (design D5 "Display names"): this is the one write path
    // every bot-created service goes through (bookService, RebookService's
    // expiry re-book), so the pickup name is cleaned here even though its
    // other callers (search candidates, PinPlaceResolver) already hand it a
    // clean name.
    name: cleanDisplayName(place.name),
    city: cityId,
    country: Store.getInstance().findCountryByCity(cityId),
  }
  service.phone = phone
  service.name = name
  if (comment) service.comment = comment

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

  // Turn gate (design D3): the only gate point protecting the
  // service-booking write itself.
  await assertStillValid()

  const dbService = await ServiceRepository.create(service)
  // Fix F2: a new service for this line/client supersedes any live re-book
  // ticket left by a prior expiry (design D13) — see RebookTicketStore.invalidateRebookTicket.
  invalidateRebookTicket(wpClientId, service.client_id)
  return dbService
}

/**
 * Shared service-booking flow (design D3/D7, task 2.6): delegates to
 * `createService` above, then moves the session to REQUESTING_SERVICE.
 * Extracted from ResponseContract.createService so the legacy strategies
 * (until task 3.4 deletes them), the agent executor (task 2.7) and the
 * location assistant (task 3.3) share one implementation.
 */
export async function bookService(session: Session, params: BookServiceParams): Promise<string> {
  const { place, client, comment = null, sendMessage } = params

  const dbService = await createService({
    wpClientId: session.wp_client_id,
    chatId: session.chat_id,
    place,
    phone: client.phone,
    name: client.name,
    comment,
    assertStillValid: () => session.assertTurnStillValid(),
  })

  session.service_id = dbService.id
  if (session.service_id) {
    await session
      .setService(session.service_id)
      .then(async () => {
        await session.setStatus(Session.STATUS_REQUESTING_SERVICE)
      })
      .catch(async (e: Error) => {
        console.error('error creating service', session.chat_id, e.message, e.stack)
        await sendMessage(Messages.getSingleMessage(MessagesEnum.ERROR_CREATING_SERVICE))
        await session.setStatus(Session.STATUS_BOOKING)
      })
  }

  return Promise.resolve(dbService.id as string)
}
