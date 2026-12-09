// Session pulls in TurnDispatcher/ConversationTurnQueue and the rest of the
// circular Session <-> SessionRepository graph (same issue documented in
// ServiceBooking.spec.ts); only the shape ensureClient actually touches
// (chat_id, chat.getContact) is needed here.
jest.mock('../../../Models/Session', () => ({
  __esModule: true,
  default: class MockSession {},
}))

const mockFindClientById = jest.fn()
const mockCreateClient = jest.fn()
jest.mock('../../store/Store', () => ({
  Store: {
    getInstance: jest.fn(() => ({
      findClientById: mockFindClientById,
      createClient: mockCreateClient,
    })),
  },
}))

import Session from '../../../Models/Session'
import { ClientInterface } from '../../../Interfaces/ClientInterface'
import { WpContactInterface } from '../../whatsapp/interfaces/WpContactInterface'
import { ensureClient, isPlaceholderClientName } from '../ClientResolution'

function buildSession(contact: WpContactInterface, chatId = '573001234567'): Session {
  return {
    chat_id: chatId,
    chat: {
      getContact: jest.fn().mockResolvedValue(contact),
    },
  } as unknown as Session
}

function buildContact(overrides: Partial<WpContactInterface> = {}): WpContactInterface {
  return {
    pushname: 'Carolina',
    number: '573001234567',
    id: '573001234567@c.us',
    getProfilePicUrl: jest.fn(),
    ...overrides,
  }
}

function buildClient(overrides: Partial<ClientInterface> = {}): ClientInterface {
  return {
    id: '573001234567',
    name: 'Carolina',
    phone: '573001234567',
    photoUrl: '',
    ...overrides,
  }
}

describe('isPlaceholderClientName', () => {
  it('treats the "Usuario" fallback as a placeholder', () => {
    expect(isPlaceholderClientName('Usuario')).toBe(true)
  })

  it('treats an empty or blank name as a placeholder', () => {
    expect(isPlaceholderClientName('')).toBe(true)
    expect(isPlaceholderClientName('   ')).toBe(true)
    expect(isPlaceholderClientName(null)).toBe(true)
    expect(isPlaceholderClientName(undefined)).toBe(true)
  })

  it('treats the "Chat <digits>" fallback as a placeholder', () => {
    expect(isPlaceholderClientName('Chat 573001234567')).toBe(true)
  })

  it('does not treat a real name as a placeholder', () => {
    expect(isPlaceholderClientName('Carolina')).toBe(false)
    expect(isPlaceholderClientName('Chat Pepito')).toBe(false)
  })
})

describe('ensureClient', () => {
  beforeEach(() => {
    mockFindClientById.mockReset()
    mockCreateClient.mockReset()
  })

  it('returns the existing client without creating one', async () => {
    const existing = buildClient()
    mockFindClientById.mockReturnValue(existing)
    const contact = buildContact()
    const session = buildSession(contact)

    const result = await ensureClient(session)

    expect(result).toBe(existing)
    expect(mockFindClientById).toHaveBeenCalledWith(session.chat_id)
    expect(session.chat.getContact).not.toHaveBeenCalled()
    expect(mockCreateClient).not.toHaveBeenCalled()
  })

  it('creates the client from a contact that has a profile name', async () => {
    mockFindClientById.mockReturnValue(undefined)
    const contact = buildContact({ pushname: 'Carolina' })
    const created = buildClient({ name: 'Carolina' })
    mockCreateClient.mockResolvedValue(created)
    const session = buildSession(contact)

    const result = await ensureClient(session)

    expect(session.chat.getContact).toHaveBeenCalled()
    expect(mockCreateClient).toHaveBeenCalledWith(contact)
    expect(result).toBe(created)
  })

  it('creates the client from a contact with no profile name, falling back to "Usuario"', async () => {
    mockFindClientById.mockReturnValue(undefined)
    const contact = buildContact({ pushname: '' })
    const created = buildClient({ name: 'Usuario' })
    mockCreateClient.mockResolvedValue(created)
    const session = buildSession(contact)

    const result = await ensureClient(session)

    expect(mockCreateClient).toHaveBeenCalledWith(contact)
    expect(result.name).toBe('Usuario')
  })
})
