// Fix F2: end-to-end regression for the "book then cancel another, then INSIST"
// case — a live re-book ticket left by CancelPendingServicesJob must not survive
// the customer creating (and later canceling) a *different* service on the same
// line, since the spec ("Customer had canceled") only allows re-creating the
// customer's last service on the line. This file exercises the real
// RebookTicketStore module together with the real ServiceBooking.bookService and
// RebookService.rebookExpiredService, so the invalidation wired into bookService
// (ServiceBooking.ts) is proven against the actual consumer (rebookExpiredService),
// not just against the store in isolation.
jest.mock('../../../../Models/Session', () => {
  const SessionStatuses = {
    BOOKING: 'booking',
    REQUESTING_SERVICE: 'requesting_service',
  }
  class MockSession {
    static STATUS_BOOKING = SessionStatuses.BOOKING
    static STATUS_REQUESTING_SERVICE = SessionStatuses.REQUESTING_SERVICE
  }
  return { __esModule: true, default: MockSession }
})

jest.mock('../../../../Repositories/ServiceRepository', () => ({
  create: jest.fn(),
}))

const mockWpClients: Record<string, { chatBot?: boolean; assistant?: boolean }> = {}
const mockGetWhatsAppClient = jest.fn()
jest.mock('../../../store/Store', () => ({
  Store: {
    getInstance: jest.fn(() => ({
      findCountryByCity: jest.fn().mockReturnValue('colombia'),
      getWhatsAppClient: mockGetWhatsAppClient,
      wpClients: mockWpClients,
    })),
  },
}))

jest.mock('@sentry/node', () => ({ captureException: jest.fn() }))

const mockCountFn = jest.fn()
jest.mock('../../../../Container/Container', () => ({
  __esModule: true,
  default: { getServiceHistoryRepository: jest.fn() },
}))

import { bookService } from '../../ServiceBooking'
import { rebookExpiredService } from '../RebookService'
import { recordRebookTicket } from '../RebookTicketStore'
import ServiceRepository from '../../../../Repositories/ServiceRepository'
import { PlaceInterface } from '../../../../Interfaces/PlaceInterface'
import { ClientInterface } from '../../../../Interfaces/ClientInterface'

// eslint-disable-next-line @typescript-eslint/no-var-requires
const MockedContainer = require('../../../../Container/Container').default

const originalPlace: PlaceInterface = {
  id: 'place-original',
  name: 'Lugar original',
  lat: 2.44,
  lng: -76.6,
  location: null,
  cityId: 'popayan',
}

const newPlace: PlaceInterface = {
  id: 'place-new',
  name: 'Otro lugar',
  lat: 2.45,
  lng: -76.61,
  location: null,
  cityId: 'popayan',
}

const client: ClientInterface = {
  id: '573001234567',
  name: 'Test User',
  phone: '+573001234567',
  photoUrl: '',
}

function buildMockSession() {
  return {
    chat_id: '573001234567@c.us',
    wp_client_id: 'wp-client-1',
    service_id: null as string | null,
    setService: jest.fn().mockResolvedValue(undefined),
    setStatus: jest.fn().mockResolvedValue(undefined),
    assertTurnStillValid: jest.fn().mockResolvedValue(undefined),
  }
}

describe('Re-book ticket invalidation on a new booking (fix F2)', () => {
  const sendMessage = jest.fn().mockResolvedValue(undefined)

  beforeEach(() => {
    jest.clearAllMocks()
    mockCountFn.mockResolvedValue(0)
    MockedContainer.getServiceHistoryRepository.mockReturnValue({ count: mockCountFn })
    mockWpClients['wp-client-1'] = { chatBot: true, assistant: false }
    let nextId = 0
    ;(ServiceRepository.create as jest.Mock).mockImplementation((service) =>
      Promise.resolve({ ...service, id: `svc-${++nextId}` })
    )
  })

  it('books then cancels another service, then INSIST: the expired service is not re-created', async () => {
    // CancelPendingServicesJob expired the customer's earlier service and left a ticket.
    recordRebookTicket('wp-client-1', '573001234567', {
      place: originalPlace,
      comment: 'Casa azul',
      name: 'Test User',
      phone: '+573001234567',
    })

    // The customer books a new, unrelated service (any booking path shares bookService).
    const session = buildMockSession()
    await bookService(session as any, { place: newPlace, client, sendMessage })

    expect(ServiceRepository.create).toHaveBeenCalledTimes(1)

    // That new service later gets canceled by the customer (modeled here as simply
    // having no active service left — exactly resolveActiveService's view once
    // CANCEL has run); the customer then taps INSIST.
    await rebookExpiredService('wp-client-1', '573001234567', session as any, sendMessage)

    // The stale ticket for the first, unrelated expired service must not have
    // survived the new booking, so INSIST creates nothing.
    expect(ServiceRepository.create).toHaveBeenCalledTimes(1)
  })

  it('without an intervening booking, INSIST still re-creates the expired service (control case)', async () => {
    recordRebookTicket('wp-client-1', '573001234567', {
      place: originalPlace,
      comment: 'Casa azul',
      name: 'Test User',
      phone: '+573001234567',
    })

    const sendMessage = jest.fn().mockResolvedValue(undefined)
    await rebookExpiredService('wp-client-1', '573001234567', undefined, sendMessage)

    expect(ServiceRepository.create).toHaveBeenCalledTimes(1)
    const capturedService = (ServiceRepository.create as jest.Mock).mock.calls[0][0]
    expect(capturedService.start_loc).toEqual({
      ...originalPlace,
      city: 'popayan',
      country: 'colombia',
    })
  })
})
