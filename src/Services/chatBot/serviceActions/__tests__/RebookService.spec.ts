// Mock Session before any module that triggers the circular Session <-> SessionRepository
// dependency, same as ServiceBooking.spec.ts: RebookService only needs the
// STATUS_REQUESTING_SERVICE constant.
jest.mock('../../../../Models/Session', () => ({
  __esModule: true,
  default: { STATUS_REQUESTING_SERVICE: 'requesting_service' },
}))

const mockConsumeRebookTicket = jest.fn()
jest.mock('../RebookTicketStore', () => ({
  consumeRebookTicket: (...args: unknown[]) => mockConsumeRebookTicket(...args),
}))

jest.mock('../../../../Repositories/ServiceRepository', () => ({
  create: jest.fn(),
}))

const mockCountFn = jest.fn()
jest.mock('../../../../Container/Container', () => ({
  __esModule: true,
  default: { getServiceHistoryRepository: jest.fn() },
}))

jest.mock('@sentry/node', () => ({ captureException: jest.fn() }))

const mockCreateLinkedSession = jest.fn()
const mockGetChatBot = jest.fn(() => ({ createLinkedSession: mockCreateLinkedSession }))
const mockGetWhatsAppClient = jest.fn(() => ({ getChatBot: mockGetChatBot }))
const mockWpClients: Record<string, { chatBot?: boolean; assistant?: boolean }> = {}
jest.mock('../../../store/Store', () => ({
  Store: {
    getInstance: jest.fn(() => ({
      getWhatsAppClient: mockGetWhatsAppClient,
      wpClients: mockWpClients,
    })),
  },
}))

import { rebookExpiredService } from '../RebookService'
import ServiceRepository from '../../../../Repositories/ServiceRepository'
import { PlaceInterface } from '../../../../Interfaces/PlaceInterface'

// eslint-disable-next-line @typescript-eslint/no-var-requires
const MockedContainer = require('../../../../Container/Container').default

const place: PlaceInterface = {
  id: 'place-1',
  name: 'Centro',
  lat: 2.44,
  lng: -76.6,
  location: null,
  cityId: 'popayan',
}

function buildTicket() {
  return { place, comment: 'Al lado del banco', name: 'Juan', phone: '573001234567' }
}

function buildMockSession() {
  return {
    setService: jest.fn().mockResolvedValue(undefined),
    setStatus: jest.fn().mockResolvedValue(undefined),
  }
}

// Design D13 ("Re-booking after expiry"), task 7.5. The four spec scenarios
// ("Continue after expiry", "Too late", "Customer had canceled", "Double tap")
// all turn on whether consumeRebookTicket hands back a ticket — RebookTicketStore.spec.ts
// covers that decision directly; these tests cover what rebookExpiredService does once
// it has (or does not have) one.
describe('rebookExpiredService (design D13, task 7.5)', () => {
  beforeEach(() => {
    jest.clearAllMocks()
    mockCountFn.mockResolvedValue(3)
    MockedContainer.getServiceHistoryRepository.mockReturnValue({ count: mockCountFn })
    mockWpClients['wp-1'] = { chatBot: true, assistant: false }
    ;(ServiceRepository.create as jest.Mock).mockImplementation((service) =>
      Promise.resolve({ ...service, id: 'svc-new' })
    )
  })

  // Spec scenario "Too late" / "Customer had canceled": with no live ticket, nothing is
  // created — covers both "the job never ticketed this expiry" and "the ticket aged out".
  it('does nothing when there is no live ticket', async () => {
    mockConsumeRebookTicket.mockReturnValue(null)

    await rebookExpiredService('wp-1', 'chat-1', undefined)

    expect(ServiceRepository.create).not.toHaveBeenCalled()
    expect(mockCreateLinkedSession).not.toHaveBeenCalled()
  })

  // Spec scenario "Continue after expiry", chatBot line, no session (WhatsAppClient's
  // session-less service-action step): creates the service at the same pickup place and
  // links a new session to it through ChatBot's existing creation path.
  it('chatBot line, no session: creates the service and a linked REQUESTING_SERVICE session', async () => {
    mockConsumeRebookTicket.mockReturnValue(buildTicket())

    await rebookExpiredService('wp-1', '573001234567', undefined)

    expect(ServiceRepository.create).toHaveBeenCalledTimes(1)
    const capturedService = (ServiceRepository.create as jest.Mock).mock.calls[0][0]
    expect(capturedService.wp_client_id).toBe('wp-1')
    expect(capturedService.client_id).toBe('573001234567')
    expect(capturedService.start_loc).toBe(place)
    expect(capturedService.comment).toBe('Al lado del banco')
    expect(capturedService.name).toBe('Juan')
    expect(capturedService.phone).toBe('573001234567')

    expect(mockGetWhatsAppClient).toHaveBeenCalledWith('wp-1')
    expect(mockCreateLinkedSession).toHaveBeenCalledWith('573001234567', 'svc-new')
  })

  // assistant line, no session: the service is still created (place, comment, client data
  // intact), but design D13 scopes automatic session creation to chatBot lines only.
  it('assistant line, no session: creates the service but never a session', async () => {
    mockWpClients['wp-1'] = { chatBot: false, assistant: true }
    mockConsumeRebookTicket.mockReturnValue(buildTicket())

    await rebookExpiredService('wp-1', '573001234567', undefined)

    expect(ServiceRepository.create).toHaveBeenCalledTimes(1)
    expect(mockGetWhatsAppClient).not.toHaveBeenCalled()
    expect(mockCreateLinkedSession).not.toHaveBeenCalled()
  })

  // TurnDispatcher's unconditional INSIST short-circuit (design D9) always hands in the
  // session already running this turn — it must be linked directly, not duplicated.
  it('with a session already given, links the new service onto it instead of creating another session', async () => {
    mockConsumeRebookTicket.mockReturnValue(buildTicket())
    const session = buildMockSession()

    await rebookExpiredService('wp-1', '573001234567', session as any)

    expect(ServiceRepository.create).toHaveBeenCalledTimes(1)
    expect(session.setService).toHaveBeenCalledWith('svc-new')
    expect(session.setStatus).toHaveBeenCalledWith('requesting_service')
    expect(mockGetWhatsAppClient).not.toHaveBeenCalled()
    expect(mockCreateLinkedSession).not.toHaveBeenCalled()
  })

  it('omits comment when the ticket carries none', async () => {
    mockConsumeRebookTicket.mockReturnValue({ ...buildTicket(), comment: null })

    await rebookExpiredService('wp-1', '573001234567', undefined)

    const capturedService = (ServiceRepository.create as jest.Mock).mock.calls[0][0]
    expect(capturedService.comment).toBeUndefined()
  })

  it('falls back to a zero completed-services count when the repository count rejects', async () => {
    mockCountFn.mockRejectedValue(new Error('db down'))
    mockConsumeRebookTicket.mockReturnValue(buildTicket())

    await rebookExpiredService('wp-1', '573001234567', undefined)

    const capturedService = (ServiceRepository.create as jest.Mock).mock.calls[0][0]
    expect(capturedService.client_completed_services_count).toBe(0)
  })
})
