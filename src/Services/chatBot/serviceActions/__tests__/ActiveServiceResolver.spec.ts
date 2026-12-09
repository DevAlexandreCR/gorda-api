const mockFindActiveServiceId = jest.fn()
jest.mock('../../../../Repositories/ServiceRepository', () => ({
  __esModule: true,
  default: { findActiveServiceId: (...args: unknown[]) => mockFindActiveServiceId(...args) },
}))

const mockFindSessionByChatId = jest.fn()
const mockGetChatBot = jest.fn(() => ({ findSessionByChatId: mockFindSessionByChatId }))
const mockGetWhatsAppClient = jest.fn(() => ({ getChatBot: mockGetChatBot }))
jest.mock('../../../store/Store', () => ({
  Store: { getInstance: jest.fn(() => ({ getWhatsAppClient: mockGetWhatsAppClient })) },
}))

import { resolveActiveService } from '../ActiveServiceResolver'

describe('resolveActiveService (design D9, task 7.2)', () => {
  beforeEach(() => {
    jest.clearAllMocks()
    mockGetWhatsAppClient.mockImplementation(() => ({ getChatBot: mockGetChatBot }))
    mockGetChatBot.mockImplementation(() => ({ findSessionByChatId: mockFindSessionByChatId }))
  })

  it('returns the session-bound service id when an active session exists, without touching RTDB', async () => {
    mockFindSessionByChatId.mockReturnValue({ service_id: 'svc-session' })

    const result = await resolveActiveService('wp-1', 'chat-1')

    expect(result).toBe('svc-session')
    expect(mockFindSessionByChatId).toHaveBeenCalledWith('chat-1')
    expect(mockFindActiveServiceId).not.toHaveBeenCalled()
  })

  it("trusts the session's null service_id and does not fall back to RTDB", async () => {
    mockFindSessionByChatId.mockReturnValue({ service_id: null })

    const result = await resolveActiveService('wp-1', 'chat-1')

    expect(result).toBeNull()
    expect(mockFindActiveServiceId).not.toHaveBeenCalled()
  })

  it('falls back to the repository for an operator-created service with no session', async () => {
    mockFindSessionByChatId.mockReturnValue(null)
    mockFindActiveServiceId.mockResolvedValue('svc-operator')

    const result = await resolveActiveService('wp-1', 'chat-1')

    expect(result).toBe('svc-operator')
    expect(mockFindActiveServiceId).toHaveBeenCalledWith('chat-1', 'wp-1')
  })

  it('returns null when the repository finds no active service', async () => {
    mockFindSessionByChatId.mockReturnValue(null)
    mockFindActiveServiceId.mockResolvedValue(null)

    const result = await resolveActiveService('wp-1', 'chat-1')

    expect(result).toBeNull()
  })

  it('falls back to the repository when the line has no registered WhatsApp client', async () => {
    ;(mockGetWhatsAppClient as jest.Mock).mockReturnValue(undefined)
    mockFindActiveServiceId.mockResolvedValue(null)

    const result = await resolveActiveService('wp-1', 'chat-1')

    expect(result).toBeNull()
    expect(mockFindActiveServiceId).toHaveBeenCalledWith('chat-1', 'wp-1')
  })
})
