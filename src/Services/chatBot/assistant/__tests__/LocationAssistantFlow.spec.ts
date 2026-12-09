import fs from 'fs'
import path from 'path'

jest.mock('../../../../Models/Session', () => ({
  __esModule: true,
  default: {
    STATUS_BOOKING: 'BOOKING',
    STATUS_REQUESTING_SERVICE: 'REQUESTING_SERVICE',
    STATUS_SERVICE_IN_PROGRESS: 'SERVICE_IN_PROGRESS',
    STATUS_COMPLETED: 'COMPLETED',
  },
}))

// Messages.getSingleMessage/requestingService normally resolve through
// Store.findMessageById; stubbed here (same pattern as
// AgentExecutor.spec.ts/DeterministicHandlers.spec.ts) so these tests assert
// only on which catalog id (or place name) was requested.
jest.mock('../../Messages', () => ({
  getSingleMessage: jest.fn((id: string) => ({
    id,
    name: id,
    description: '',
    message: id,
    enabled: true,
    interactive: null,
  })),
  requestingService: jest.fn((placeName: string) => ({
    id: 'REQUESTING_SERVICE',
    name: 'REQUESTING_SERVICE',
    description: '',
    message: `requesting:${placeName}`,
    enabled: true,
    interactive: null,
  })),
}))

const mockFindClientById = jest.fn()
const mockCreateClient = jest.fn()
const mockFindCityById = jest.fn()
jest.mock('../../../store/Store', () => ({
  Store: {
    getInstance: jest.fn(() => ({
      findClientById: mockFindClientById,
      createClient: mockCreateClient,
      findCityById: mockFindCityById,
    })),
  },
}))

const mockResolvePin = jest.fn()
jest.mock('../../../places/PinPlaceResolver', () => ({
  __esModule: true,
  default: { resolve: (...args: unknown[]) => mockResolvePin(...args) },
}))

const mockBookService = jest.fn()
jest.mock('../../ServiceBooking', () => ({
  bookService: (...args: unknown[]) => mockBookService(...args),
}))

const mockSendGatedMessage = jest.fn()
jest.mock('../../TurnSupport', () => ({
  sendGatedMessage: (...args: unknown[]) => mockSendGatedMessage(...args),
}))

const mockHandleRequestingServiceMessage = jest.fn()
const mockHandleInTripMessage = jest.fn()
jest.mock('../../deterministic/DeterministicHandlers', () => {
  const actual = jest.requireActual('../../deterministic/DeterministicHandlers')
  return {
    ...actual,
    handleRequestingServiceMessage: (...args: unknown[]) =>
      mockHandleRequestingServiceMessage(...args),
    handleInTripMessage: (...args: unknown[]) => mockHandleInTripMessage(...args),
  }
})

import { runLocationAssistantTurn } from '../LocationAssistantFlow'
import { WpMessage } from '../../../../Types/WpMessage'
import { MessageTypes } from '../../../whatsapp/constants/MessageTypes'
import { PlaceInterface } from '../../../../Interfaces/PlaceInterface'
import { ClientInterface } from '../../../../Interfaces/ClientInterface'
import { SessionState } from '../../../../Types/SessionState'

function buildMessage(overrides: Partial<WpMessage> = {}): WpMessage {
  return {
    created_at: 0,
    id: 'msg-1',
    type: MessageTypes.TEXT,
    msg: '',
    processed: false,
    location: null,
    interactiveReply: null,
    interactive: null,
    fromMe: false,
    ...overrides,
  }
}

function locationMessage(overrides: Partial<WpMessage> = {}): WpMessage {
  return buildMessage({
    type: MessageTypes.LOCATION,
    location: { name: '', lat: 2.44, lng: -76.6 },
    ...overrides,
  })
}

// setPlace/setState/setStatus mutate the fixture in place, mirroring the real
// Session class (which updates the field synchronously before persisting) —
// LocationAssistantFlow relies on reading session.place/session.status right
// back within the same turn (e.g. bookService moving the status to
// REQUESTING_SERVICE, then immediately checking it to decide whether to send
// the requesting-service prompt).
function buildSession(overrides: Record<string, unknown> = {}) {
  const session: any = {
    id: 'session-1',
    chat_id: '573001234567@c.us',
    status: 'BOOKING',
    place: null as PlaceInterface | null,
    state: {
      comment: null,
      pending_candidates: [],
    } as SessionState,
    chat: {
      getContact: jest.fn().mockResolvedValue({ pushname: '', number: '573', id: 'c1' }),
    },
    ...overrides,
  }
  session.setPlace = jest.fn((place: PlaceInterface) => {
    session.place = place
    return Promise.resolve()
  })
  session.setState = jest.fn((patch: Partial<SessionState>) => {
    session.state = { ...session.state, ...patch }
    return Promise.resolve()
  })
  session.setStatus = jest.fn((status: string) => {
    session.status = status
    return Promise.resolve()
  })
  return session
}

const PORTERIA_SUR: PlaceInterface = {
  id: '',
  name: 'Portería Sur',
  lat: 2.44,
  lng: -76.6,
  location: null,
  cityId: 'popayan',
}

describe('LocationAssistantFlow', () => {
  beforeEach(() => {
    jest.clearAllMocks()
    mockFindCityById.mockReturnValue({ id: 'popayan', name: 'Popayán' })
    mockResolvePin.mockResolvedValue(PORTERIA_SUR)
  })

  it('never imports the agent module (no model calls on this flow)', () => {
    const source = fs.readFileSync(path.join(__dirname, '../LocationAssistantFlow.ts'), 'utf8')
    expect(source).not.toMatch(/chatBot\/agent/)
    expect(source).not.toMatch(/OpenAIResponsesClient/)
  })

  describe('Client resolution without AI', () => {
    it('creates the client from the profile name, without asking anything (spec: "Profile name available")', async () => {
      mockFindClientById.mockReturnValue(undefined)
      const client: ClientInterface = { id: 'c1', name: 'Carlos', phone: '+573', photoUrl: '' }
      mockCreateClient.mockResolvedValue(client)
      const session = buildSession({
        chat: {
          getContact: jest.fn().mockResolvedValue({ pushname: 'Carlos', number: '573', id: 'c1' }),
        },
      })

      await runLocationAssistantTurn(session as any, locationMessage())

      expect(mockCreateClient).toHaveBeenCalledTimes(1)
      expect(mockCreateClient.mock.calls[0][0].pushname).toBe('Carlos')
      expect(mockBookService).toHaveBeenCalledWith(session, expect.objectContaining({ client }))
      // No ask-for-name (or any other) message is sent before booking.
      expect(mockSendGatedMessage).not.toHaveBeenCalledWith(
        session,
        expect.objectContaining({ id: 'ASK_FOR_NAME' })
      )
    })

    it('creates the client with the placeholder name and continues without sending the ask-for-name message (spec: "No profile name")', async () => {
      mockFindClientById.mockReturnValue(undefined)
      const client: ClientInterface = { id: 'c1', name: 'Usuario', phone: '+573', photoUrl: '' }
      mockCreateClient.mockResolvedValue(client)
      const session = buildSession()

      await runLocationAssistantTurn(session as any, locationMessage())

      expect(mockCreateClient).toHaveBeenCalledTimes(1)
      expect(mockCreateClient.mock.calls[0][0].pushname).toBe('')
      expect(mockBookService).toHaveBeenCalledWith(session, expect.objectContaining({ client }))
      expect(mockSendGatedMessage).not.toHaveBeenCalledWith(
        session,
        expect.objectContaining({ id: 'ASK_FOR_NAME' })
      )
    })

    it('does not create a client again when one already exists for the chat', async () => {
      const client: ClientInterface = { id: 'c1', name: 'Ana', phone: '+573', photoUrl: '' }
      mockFindClientById.mockReturnValue(client)
      const session = buildSession()

      await runLocationAssistantTurn(session as any, locationMessage())

      expect(mockCreateClient).not.toHaveBeenCalled()
      expect(mockBookService).toHaveBeenCalledWith(session, expect.objectContaining({ client }))
    })
  })

  describe('Place from the pin alone', () => {
    it('books the pin coordinates named by PinPlaceResolver, without asking for a name or a reference', async () => {
      mockFindClientById.mockReturnValue({ id: 'c1', name: 'Ana', phone: '+573', photoUrl: '' })
      const resolved: PlaceInterface = {
        id: '',
        name: 'Cerca de Catay',
        lat: 2.44,
        lng: -76.6,
        location: null,
        cityId: 'popayan',
      }
      mockResolvePin.mockResolvedValue(resolved)
      const session = buildSession()

      await runLocationAssistantTurn(session as any, locationMessage())

      expect(mockResolvePin).toHaveBeenCalledWith({ name: '', lat: 2.44, lng: -76.6 }, 'popayan')
      expect(session.setPlace).toHaveBeenCalledWith(resolved)
      expect(mockBookService).toHaveBeenCalledWith(
        session,
        expect.objectContaining({ place: resolved })
      )
      expect(mockSendGatedMessage).not.toHaveBeenCalledWith(
        session,
        expect.objectContaining({ id: 'ASK_FOR_LOCATION_NAME' })
      )
      expect(mockSendGatedMessage).not.toHaveBeenCalledWith(
        session,
        expect.objectContaining({ id: 'NO_LOCATION_NAME_FOUND' })
      )
    })

    it('ignores a non-covered pin: sends NON_COVERED_AREA, completes the session and never resolves a place', async () => {
      mockFindCityById.mockReturnValue(undefined)
      const session = buildSession()

      await runLocationAssistantTurn(session as any, locationMessage())

      expect(mockResolvePin).not.toHaveBeenCalled()
      expect(mockCreateClient).not.toHaveBeenCalled()
      expect(mockBookService).not.toHaveBeenCalled()
      expect(mockSendGatedMessage).toHaveBeenCalledWith(
        session,
        expect.objectContaining({ id: 'NON_COVERED_AREA' })
      )
      expect(session.setStatus).toHaveBeenCalledWith('COMPLETED')
    })
  })

  describe('Service created as soon as the pin resolves', () => {
    it('books the service and sends the requesting-service prompt once bookService moves the session to REQUESTING_SERVICE', async () => {
      const client: ClientInterface = { id: 'c1', name: 'Ana', phone: '+573', photoUrl: '' }
      mockFindClientById.mockReturnValue(client)
      mockBookService.mockImplementation(async (session) => {
        await session.setStatus('REQUESTING_SERVICE')
        return 'service-1'
      })
      const session = buildSession()

      await runLocationAssistantTurn(session as any, locationMessage())

      expect(mockBookService).toHaveBeenCalledTimes(1)
      const [passedSession, params] = mockBookService.mock.calls[0]
      expect(passedSession).toBe(session)
      expect(params.place).toEqual(PORTERIA_SUR)
      expect(params.client).toEqual(client)
      expect(session.status).toBe('REQUESTING_SERVICE')
      expect(mockSendGatedMessage).toHaveBeenCalledWith(
        session,
        expect.objectContaining({ message: 'requesting:Portería Sur' })
      )
    })

    it('does not send the requesting-service prompt when bookService leaves the session in BOOKING (creation failed)', async () => {
      mockFindClientById.mockReturnValue({ id: 'c1', name: 'Ana', phone: '+573', photoUrl: '' })
      mockBookService.mockResolvedValue('')
      const session = buildSession()

      await runLocationAssistantTurn(session as any, locationMessage())

      expect(session.status).toBe('BOOKING')
      expect(mockSendGatedMessage).not.toHaveBeenCalledWith(
        session,
        expect.objectContaining({ id: 'REQUESTING_SERVICE' })
      )
    })

    it('still creates the service when the requesting-service prompt is disabled (spec: "Prompt disabled")', async () => {
      // sendGatedMessage itself no-ops on a disabled message (TurnSupport); this
      // flow does not need to special-case it, so the prompt send call still
      // happens — only the real sendGatedMessage would swallow it. Here we
      // assert the booking call itself is unaffected by the prompt's switch.
      mockFindClientById.mockReturnValue({ id: 'c1', name: 'Ana', phone: '+573', photoUrl: '' })
      mockBookService.mockImplementation(async (session) => {
        await session.setStatus('REQUESTING_SERVICE')
        return 'service-1'
      })
      const session = buildSession()

      await runLocationAssistantTurn(session as any, locationMessage())

      expect(mockBookService).toHaveBeenCalledTimes(1)
      expect(session.status).toBe('REQUESTING_SERVICE')
    })
  })

  describe('BOOKING: defensive no-op', () => {
    it('does nothing for a bare text message before any location has arrived', async () => {
      const session = buildSession()

      await runLocationAssistantTurn(session as any, buildMessage({ msg: 'hola' }))

      expect(mockResolvePin).not.toHaveBeenCalled()
      expect(mockCreateClient).not.toHaveBeenCalled()
      expect(mockBookService).not.toHaveBeenCalled()
      expect(mockSendGatedMessage).not.toHaveBeenCalled()
      expect(session.setState).not.toHaveBeenCalled()
      expect(session.setStatus).not.toHaveBeenCalled()
    })
  })

  describe('post-creation delegation', () => {
    it('delegates REQUESTING_SERVICE turns to handleRequestingServiceMessage (a second pin while a service is active never rebooks)', async () => {
      const session = buildSession({ status: 'REQUESTING_SERVICE' })
      const message = locationMessage()

      await runLocationAssistantTurn(session as any, message)

      expect(mockHandleRequestingServiceMessage).toHaveBeenCalledTimes(1)
      expect(mockHandleRequestingServiceMessage.mock.calls[0][0]).toBe(session)
      expect(mockHandleRequestingServiceMessage.mock.calls[0][1]).toBe(message)
      expect(mockResolvePin).not.toHaveBeenCalled()
      expect(mockBookService).not.toHaveBeenCalled()
    })

    it('delegates SERVICE_IN_PROGRESS turns to handleInTripMessage', async () => {
      const session = buildSession({ status: 'SERVICE_IN_PROGRESS' })
      const message = buildMessage({ msg: 'cancelar' })

      await runLocationAssistantTurn(session as any, message)

      expect(mockHandleInTripMessage).toHaveBeenCalledWith(session, message)
    })
  })
})
