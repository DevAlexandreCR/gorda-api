// Mock Session before any module that triggers the circular Session <-> SessionRepository
// dependency, same as ServiceBooking.spec.ts: RebookService only needs the
// STATUS_REQUESTING_SERVICE / STATUS_BOOKING constants.
jest.mock('../../../../Models/Session', () => ({
  __esModule: true,
  default: { STATUS_REQUESTING_SERVICE: 'requesting_service', STATUS_BOOKING: 'booking' },
}))

const mockConsumeRebookTicket = jest.fn()
const mockInvalidateRebookTicket = jest.fn()
jest.mock('../RebookTicketStore', () => ({
  consumeRebookTicket: (...args: unknown[]) => mockConsumeRebookTicket(...args),
  invalidateRebookTicket: (...args: unknown[]) => mockInvalidateRebookTicket(...args),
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
      findCountryByCity: jest.fn().mockReturnValue('colombia'),
    })),
  },
}))

jest.mock('../../Messages', () => ({
  getSingleMessage: jest.fn(),
}))

import { rebookExpiredService } from '../RebookService'
import ServiceRepository from '../../../../Repositories/ServiceRepository'
import { PlaceInterface } from '../../../../Interfaces/PlaceInterface'
import * as Messages from '../../Messages'

// eslint-disable-next-line @typescript-eslint/no-var-requires
const MockedContainer = require('../../../../Container/Container').default
const mockSendMessage = jest.fn().mockResolvedValue(undefined)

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
    assertTurnStillValid: jest.fn().mockResolvedValue(undefined),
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
    mockSendMessage.mockClear()
    ;(ServiceRepository.create as jest.Mock).mockImplementation((service) =>
      Promise.resolve({ ...service, id: 'svc-new' })
    )
    ;(Messages.getSingleMessage as jest.Mock).mockReturnValue({
      id: 'ERROR_CREATING_SERVICE',
      name: 'ERROR_CREATING_SERVICE',
      message: 'No pudimos crear tu servicio',
      enabled: true,
      description: '',
      interactive: null,
    })
  })

  // Spec scenario "Too late" / "Customer had canceled": with no live ticket, nothing is
  // created — covers both "the job never ticketed this expiry" and "the ticket aged out".
  // Fix F7: also reports `handled: false` back, so ServiceActionExecutor's INSIST branch
  // can let the caller treat the tap as an ordinary inbound message instead of swallowing it.
  it('does nothing when there is no live ticket, and reports handled: false (fix F7)', async () => {
    mockConsumeRebookTicket.mockReturnValue(null)

    const handled = await rebookExpiredService('wp-1', 'chat-1', undefined, mockSendMessage)

    expect(ServiceRepository.create).not.toHaveBeenCalled()
    expect(mockCreateLinkedSession).not.toHaveBeenCalled()
    expect(handled).toBe(false)
  })

  // Spec scenario "Continue after expiry", chatBot line, no session (WhatsAppClient's
  // session-less service-action step): creates the service at the same pickup place and
  // links a new session to it through ChatBot's existing creation path. Fix F7: reports
  // `handled: true` back once a ticket was found and consumed.
  it('chatBot line, no session: creates the service and a linked REQUESTING_SERVICE session', async () => {
    mockConsumeRebookTicket.mockReturnValue(buildTicket())

    const handled = await rebookExpiredService('wp-1', '573001234567', undefined, mockSendMessage)

    expect(handled).toBe(true)
    expect(ServiceRepository.create).toHaveBeenCalledTimes(1)
    const capturedService = (ServiceRepository.create as jest.Mock).mock.calls[0][0]
    expect(capturedService.wp_client_id).toBe('wp-1')
    expect(capturedService.client_id).toBe('573001234567')
    // Fix F3: start_loc is now normalized with city/country, same as bookService.
    expect(capturedService.start_loc).toEqual({ ...place, city: 'popayan', country: 'colombia' })
    expect(capturedService.comment).toBe('Al lado del banco')
    expect(capturedService.name).toBe('Juan')
    expect(capturedService.phone).toBe('573001234567')

    expect(mockGetWhatsAppClient).toHaveBeenCalledWith('wp-1')
    expect(mockCreateLinkedSession).toHaveBeenCalledWith('573001234567', 'svc-new')
    expect(mockSendMessage).not.toHaveBeenCalled()
  })

  // assistant line, no session: the service is still created (place, comment, client data
  // intact), but design D13 scopes automatic session creation to chatBot lines only.
  it('assistant line, no session: creates the service but never a session', async () => {
    mockWpClients['wp-1'] = { chatBot: false, assistant: true }
    mockConsumeRebookTicket.mockReturnValue(buildTicket())

    await rebookExpiredService('wp-1', '573001234567', undefined, mockSendMessage)

    expect(ServiceRepository.create).toHaveBeenCalledTimes(1)
    expect(mockGetWhatsAppClient).not.toHaveBeenCalled()
    expect(mockCreateLinkedSession).not.toHaveBeenCalled()
  })

  // TurnDispatcher's unconditional INSIST call (design D9) always hands in the
  // session already running this turn — it must be linked directly, not duplicated.
  // Fix F7: reports handled: true, so TurnDispatcher's turn short-circuits (spec
  // "Continue after expiry" reached through a session instead of session-less).
  it('with a session already given, links the new service onto it instead of creating another session', async () => {
    mockConsumeRebookTicket.mockReturnValue(buildTicket())
    const session = buildMockSession()

    const handled = await rebookExpiredService(
      'wp-1',
      '573001234567',
      session as any,
      mockSendMessage
    )

    expect(handled).toBe(true)
    expect(ServiceRepository.create).toHaveBeenCalledTimes(1)
    expect(session.assertTurnStillValid).toHaveBeenCalledTimes(1)
    expect(session.setService).toHaveBeenCalledWith('svc-new')
    expect(session.setStatus).toHaveBeenCalledWith('requesting_service')
    expect(mockGetWhatsAppClient).not.toHaveBeenCalled()
    expect(mockCreateLinkedSession).not.toHaveBeenCalled()
    expect(mockSendMessage).not.toHaveBeenCalled()
  })

  it('omits comment when the ticket carries none', async () => {
    mockConsumeRebookTicket.mockReturnValue({ ...buildTicket(), comment: null })

    await rebookExpiredService('wp-1', '573001234567', undefined, mockSendMessage)

    const capturedService = (ServiceRepository.create as jest.Mock).mock.calls[0][0]
    expect(capturedService.comment).toBeUndefined()
  })

  it('falls back to a zero completed-services count when the repository count rejects', async () => {
    mockCountFn.mockRejectedValue(new Error('db down'))
    mockConsumeRebookTicket.mockReturnValue(buildTicket())

    await rebookExpiredService('wp-1', '573001234567', undefined, mockSendMessage)

    const capturedService = (ServiceRepository.create as jest.Mock).mock.calls[0][0]
    expect(capturedService.client_completed_services_count).toBe(0)
  })

  // Fix F2 (invalidation side effect, proven through the real ServiceBooking.createService
  // this path now shares): the created service still invalidates any live ticket for this
  // line/client — exercised against the mocked RebookTicketStore, not the real one.
  it('invalidates any live re-book ticket for this line/client as part of creating the service', async () => {
    mockConsumeRebookTicket.mockReturnValue(buildTicket())

    await rebookExpiredService('wp-1', '573001234567', undefined, mockSendMessage)

    expect(mockInvalidateRebookTicket).toHaveBeenCalledWith('wp-1', '573001234567')
  })

  // Fix F3: on a session, a setService failure now reports ERROR_CREATING_SERVICE (gated
  // on enabled) through the caller-provided sendMessage, same convention as bookService,
  // and reverts the session to BOOKING instead of leaving it silently stuck.
  describe('failure reporting (fix F3)', () => {
    it('with a session, a setService failure sends ERROR_CREATING_SERVICE (enabled) and reverts to BOOKING', async () => {
      mockConsumeRebookTicket.mockReturnValue(buildTicket())
      const session = buildMockSession()
      session.setService = jest.fn().mockRejectedValue(new Error('rtdb write failed'))

      await rebookExpiredService('wp-1', '573001234567', session as any, mockSendMessage)

      expect(mockSendMessage).toHaveBeenCalledTimes(1)
      expect(session.setStatus).toHaveBeenCalledWith('booking')
    })

    it('with a session, a setService failure sends nothing when ERROR_CREATING_SERVICE is disabled', async () => {
      ;(Messages.getSingleMessage as jest.Mock).mockReturnValue({
        id: 'ERROR_CREATING_SERVICE',
        name: 'ERROR_CREATING_SERVICE',
        message: 'No pudimos crear tu servicio',
        enabled: false,
        description: '',
        interactive: null,
      })
      mockConsumeRebookTicket.mockReturnValue(buildTicket())
      const session = buildMockSession()
      session.setService = jest.fn().mockRejectedValue(new Error('rtdb write failed'))

      await rebookExpiredService('wp-1', '573001234567', session as any, mockSendMessage)

      expect(mockSendMessage).not.toHaveBeenCalled()
      expect(session.setStatus).toHaveBeenCalledWith('booking')
    })

    it('session-less, a createLinkedSession failure sends ERROR_CREATING_SERVICE (enabled)', async () => {
      mockConsumeRebookTicket.mockReturnValue(buildTicket())
      mockCreateLinkedSession.mockRejectedValue(new Error('session create failed'))

      await rebookExpiredService('wp-1', '573001234567', undefined, mockSendMessage)

      expect(mockSendMessage).toHaveBeenCalledTimes(1)
    })
  })
})
