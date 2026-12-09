jest.mock('../../../../Models/Session', () => ({
  __esModule: true,
  default: { STATUS_COMPLETED: 'COMPLETED', STATUS_SUPPORT: 'SUPPORT' },
}))

// Messages.getSingleMessage normally resolves through Store.findMessageById;
// stubbed here (same pattern as DeterministicHandlers.spec.ts) so these tests assert
// only on which catalog id was requested, not on Messages/Store's own resolution.
jest.mock('../../Messages', () => ({
  getSingleMessage: jest.fn((id: string) => ({
    id,
    name: id,
    description: '',
    message: id,
    enabled: true,
    interactive: null,
  })),
}))

const mockFindById = jest.fn()
jest.mock('../../../../Container/Container', () => ({
  __esModule: true,
  default: { getPlaceRepository: jest.fn(() => ({ findById: mockFindById })) },
}))

const mockFindCityById = jest.fn()
const mockFindClientById = jest.fn()
const mockCreateClient = jest.fn()
jest.mock('../../../store/Store', () => ({
  Store: {
    getInstance: jest.fn(() => ({
      findCityById: mockFindCityById,
      findClientById: mockFindClientById,
      createClient: mockCreateClient,
    })),
  },
}))

const mockBookService = jest.fn()
jest.mock('../../ServiceBooking', () => ({
  bookService: (...args: unknown[]) => mockBookService(...args),
}))

const mockEnsureClient = jest.fn()
jest.mock('../../ClientResolution', () => ({
  ensureClient: (...args: unknown[]) => mockEnsureClient(...args),
}))

const mockCancelService = jest.fn()
const mockInsistService = jest.fn()
jest.mock('../../deterministic/DeterministicHandlers', () => ({
  cancelService: (...args: unknown[]) => mockCancelService(...args),
  insistService: (...args: unknown[]) => mockInsistService(...args),
}))

// Flat singleton mock (ServiceRepository is `export default new X()`, so no
// `__esModule`/`default` wrapper is needed — see DeterministicHandlers.spec.ts).
const mockAppendComment = jest.fn()
jest.mock('../../../../Repositories/ServiceRepository', () => ({
  appendComment: (...args: unknown[]) => mockAppendComment(...args),
}))

import { executeAgentActions, AgentExecutorContext } from '../AgentExecutor'
import { AgentAction } from '../AgentPrompt'
import { WpMessage } from '../../../../Types/WpMessage'
import { MessageTypes } from '../../../whatsapp/constants/MessageTypes'
import { PlaceInterface } from '../../../../Interfaces/PlaceInterface'
import { ClientInterface } from '../../../../Interfaces/ClientInterface'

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

function buildSession(overrides: Record<string, unknown> = {}) {
  const session: any = {
    id: 'session-1',
    chat_id: '573001234567@c.us',
    service_id: 'svc-1',
    place: null as PlaceInterface | null,
    state: { comment: null, pending_candidates: [], pending_pin: null, awaiting: null },
    chat: { getContact: jest.fn().mockResolvedValue({ pushname: '', number: '573', id: 'c1' }) },
    setStatus: jest.fn().mockResolvedValue(undefined),
    ...overrides,
  }
  // Mirrors the real Session.setPlace/setState (Models/Session.ts), which mutate
  // `this.place`/`this.state` directly: AgentExecutor's automatic-booking check
  // (design D1) reads `session.place`/`session.state.comment` after the action loop,
  // so a test double must reflect a set_place/set_comment action the same way.
  if (!('setPlace' in overrides)) {
    session.setPlace = jest.fn(async (place: PlaceInterface) => {
      session.place = place
    })
  }
  if (!('setState' in overrides)) {
    session.setState = jest.fn(async (patch: Record<string, unknown>) => {
      session.state = { ...session.state, ...patch }
    })
  }
  return session
}

function buildCtx(overrides: Partial<AgentExecutorContext> = {}): AgentExecutorContext {
  return {
    sendMessage: jest.fn().mockResolvedValue(undefined),
    currentMessage: buildMessage(),
    placeCandidates: [],
    ...overrides,
  }
}

describe('AgentExecutor.executeAgentActions', () => {
  beforeEach(() => {
    jest.clearAllMocks()
  })

  it('set_client_name: fetches the WhatsApp contact, normalizes the name, and creates the client', async () => {
    const session = buildSession()
    const ctx = buildCtx()

    const result = await executeAgentActions(
      session as any,
      [{ type: 'set_client_name', name: 'ana maría' }] as AgentAction[],
      ctx
    )

    expect(session.chat.getContact).toHaveBeenCalledTimes(1)
    expect(mockCreateClient).toHaveBeenCalledTimes(1)
    const contact = mockCreateClient.mock.calls[0][0]
    expect(contact.pushname).toBe('Ana María')
    expect(result).toEqual({ executed: ['set_client_name'], suppressReply: false })
  })

  it('set_place: loads the place by id, sets it on the session, and clears pending_candidates', async () => {
    const session = buildSession()
    const ctx = buildCtx()
    const place: PlaceInterface = {
      id: 'p1',
      name: 'Campanario',
      lat: 2.4,
      lng: -76.6,
      location: null,
      cityId: 'popayan',
    }
    mockFindById.mockResolvedValue(place)

    const result = await executeAgentActions(
      session as any,
      [{ type: 'set_place', placeId: 'p1' }] as AgentAction[],
      ctx
    )

    expect(mockFindById).toHaveBeenCalledWith('p1')
    expect(session.setPlace).toHaveBeenCalledWith(place)
    expect(session.setState).toHaveBeenCalledWith({ pending_candidates: [] })
    expect(result.executed).toEqual(['set_place'])
  })

  it('set_place: skips defensively (no throw), and is NOT reported in executed, when the repository returns nothing for a validated id', async () => {
    const consoleErrorSpy = jest.spyOn(console, 'error').mockImplementation(() => undefined)
    const session = buildSession()
    const ctx = buildCtx({ placeCandidates: [{ id: 'p1', name: 'Campanario' }] })
    mockFindById.mockResolvedValue(null)

    const result = await executeAgentActions(
      session as any,
      [
        { type: 'set_place', placeId: 'p1' },
        { type: 'set_comment', text: 'still runs' },
      ] as AgentAction[],
      ctx
    )

    expect(session.setPlace).not.toHaveBeenCalled()
    expect(result.executed).toEqual(['set_comment'])
    expect(consoleErrorSpy).toHaveBeenCalledWith(
      'AgentExecutor: set_place id not found in repository',
      session.id,
      'p1',
      { fallbackName: 'Campanario' }
    )
    consoleErrorSpy.mockRestore()
  })

  // Task 5.1 (design D3/D4): `set_place_from_location` and its coverage-check halt
  // were removed from the executor entirely — GPS pin handling moves out of the agent
  // turn (task 5.3 pre-sets the place at the dispatcher instead). A location on
  // `ctx.currentMessage` is no longer special-cased by any action here.
  it('a location on the current message gets no special treatment: only the matching action runs', async () => {
    const session = buildSession()
    const ctx = buildCtx({
      currentMessage: buildMessage({ location: { name: 'pin', lat: 2.44, lng: -76.6 } }),
    })

    const result = await executeAgentActions(
      session as any,
      [{ type: 'set_comment', text: 'still runs' }] as AgentAction[],
      ctx
    )

    expect(session.setPlace).not.toHaveBeenCalled()
    expect(result).toEqual({ executed: ['set_comment'], suppressReply: false })
  })

  it('set_comment: stores the comment on session.state', async () => {
    const session = buildSession()
    const ctx = buildCtx()

    await executeAgentActions(
      session as any,
      [{ type: 'set_comment', text: 'casa verde puerta blanca' }] as AgentAction[],
      ctx
    )

    expect(session.setState).toHaveBeenCalledWith({ comment: 'casa verde puerta blanca' })
  })

  // design D1 ("The backend books; the model only proposes", task 5.2): create_service
  // is a no-op hint by itself — the automatic-booking check below (autoBookIfReady) is
  // the only write path, so it runs identically whether or not create_service is in
  // the turn's accepted actions.
  describe('automatic booking (design D1, task 5.2)', () => {
    const place: PlaceInterface = {
      id: 'p1',
      name: 'Campanario',
      lat: 2.4,
      lng: -76.6,
      location: null,
      cityId: 'popayan',
    }
    const client: ClientInterface = { id: 'c1', name: 'Ana', phone: '+573', photoUrl: '' }

    // Task 10.1, spec "Agent stores no comment": session.state.comment is already
    // 'casa verde' (as TurnDispatcher.handleBookingPin now stores it before the agent
    // runs, design D3); the turn's actions carry no set_comment at all, and bookService
    // still receives the backend-stored text.
    it('create_service: books through ensureClient once the place is confirmed and no service exists yet, and suppresses the reply', async () => {
      const session = buildSession({
        place,
        service_id: null,
        state: { comment: 'casa verde', pending_candidates: [], pending_pin: null, awaiting: null },
      })
      mockEnsureClient.mockResolvedValue(client)
      const ctx = buildCtx()

      const result = await executeAgentActions(
        session as any,
        [{ type: 'create_service' }] as AgentAction[],
        ctx
      )

      expect(mockEnsureClient).toHaveBeenCalledWith(session)
      expect(mockBookService).toHaveBeenCalledWith(session, {
        place,
        client,
        comment: 'casa verde',
        sendMessage: ctx.sendMessage,
      })
      expect(result).toEqual({
        executed: ['create_service'],
        suppressReply: true,
        autoBooked: true,
      })
    })

    // Task 10.1, spec "Agent rewrites the comment": session.state.comment already
    // holds a backend-stored pin-time note; set_comment in this turn's actions
    // replaces it (plain object-spread merge, same as any other setState patch), and
    // bookService receives the model's text, not the earlier one.
    it('set_comment replaces a comment already stored on the session before booking', async () => {
      const session = buildSession({
        place,
        service_id: null,
        state: {
          comment: 'frente a la panadería',
          pending_candidates: [],
          pending_pin: null,
          awaiting: null,
        },
      })
      mockEnsureClient.mockResolvedValue(client)
      const ctx = buildCtx()

      const result = await executeAgentActions(
        session as any,
        [
          { type: 'set_comment', text: 'casa azul de rejas blancas' },
          { type: 'create_service' },
        ] as AgentAction[],
        ctx
      )

      expect(session.setState).toHaveBeenCalledWith({ comment: 'casa azul de rejas blancas' })
      expect(mockBookService).toHaveBeenCalledWith(session, {
        place,
        client,
        comment: 'casa azul de rejas blancas',
        sendMessage: ctx.sendMessage,
      })
      expect(result.autoBooked).toBe(true)
    })

    it('create_service: is a no-op by itself — no booking without a confirmed place', async () => {
      const session = buildSession({ place: null, service_id: null })
      const ctx = buildCtx()

      const result = await executeAgentActions(
        session as any,
        [{ type: 'create_service' }] as AgentAction[],
        ctx
      )

      expect(mockEnsureClient).not.toHaveBeenCalled()
      expect(mockBookService).not.toHaveBeenCalled()
      expect(result).toEqual({ executed: ['create_service'], suppressReply: false })
    })

    // Scenario: "Place set without create_service" (spec "Service creation turn sends
    // the catalog confirmation only") — the model sets the place and replies without
    // create_service; the backend books anyway.
    it('books after set_place alone, with no create_service action in the turn', async () => {
      const session = buildSession({
        place: null,
        service_id: null,
        state: { comment: null, pending_candidates: [], pending_pin: null, awaiting: null },
      })
      mockFindById.mockResolvedValue(place)
      mockEnsureClient.mockResolvedValue(client)
      const ctx = buildCtx()

      const result = await executeAgentActions(
        session as any,
        [{ type: 'set_place', placeId: 'p1' }] as AgentAction[],
        ctx
      )

      expect(session.setPlace).toHaveBeenCalledWith(place)
      expect(mockBookService).toHaveBeenCalledWith(session, {
        place,
        client,
        comment: null,
        sendMessage: ctx.sendMessage,
      })
      expect(result).toEqual({
        executed: ['set_place'],
        suppressReply: true,
        autoBooked: true,
      })
    })

    // Scenario: "Unknown customer books without a name" — no client row exists yet
    // for this chat; ensureClient (not Store.findClientById directly) is the only
    // client-resolution path the booking step uses, so a brand-new customer is
    // never asked for a name before booking.
    it('books for a customer with no client row yet, through ensureClient alone', async () => {
      const session = buildSession({
        place: null,
        service_id: null,
        state: { comment: null, pending_candidates: [], pending_pin: null, awaiting: null },
      })
      mockFindById.mockResolvedValue(place)
      mockFindClientById.mockReturnValue(undefined)
      mockEnsureClient.mockResolvedValue(client)
      const ctx = buildCtx()

      const result = await executeAgentActions(
        session as any,
        [{ type: 'set_place', placeId: 'p1' }] as AgentAction[],
        ctx
      )

      expect(mockEnsureClient).toHaveBeenCalledWith(session)
      expect(mockFindClientById).not.toHaveBeenCalled()
      expect(mockCreateClient).not.toHaveBeenCalled()
      expect(mockBookService).toHaveBeenCalledWith(
        session,
        expect.objectContaining({ place, client })
      )
      expect(result.autoBooked).toBe(true)
      expect(result.suppressReply).toBe(true)
    })

    it('does not book twice when the model also emits create_service alongside set_place in the same turn', async () => {
      const session = buildSession({
        place: null,
        service_id: null,
        state: { comment: null, pending_candidates: [], pending_pin: null, awaiting: null },
      })
      mockFindById.mockResolvedValue(place)
      mockEnsureClient.mockResolvedValue(client)
      const ctx = buildCtx()

      const result = await executeAgentActions(
        session as any,
        [{ type: 'set_place', placeId: 'p1' }, { type: 'create_service' }] as AgentAction[],
        ctx
      )

      expect(mockBookService).toHaveBeenCalledTimes(1)
      expect(result.executed).toEqual(['set_place', 'create_service'])
      expect(result.autoBooked).toBe(true)
    })

    it('does not book when a service already exists for this session', async () => {
      const session = buildSession({ place, service_id: 'svc-existing' })
      const ctx = buildCtx()

      const result = await executeAgentActions(
        session as any,
        [{ type: 'create_service' }] as AgentAction[],
        ctx
      )

      expect(mockEnsureClient).not.toHaveBeenCalled()
      expect(mockBookService).not.toHaveBeenCalled()
      expect(result).toEqual({ executed: ['create_service'], suppressReply: false })
    })

    // Scenario: no booking when the output escalates to support — even though the
    // place was already confirmed and no service exists yet, escalate_support must
    // block the automatic-booking check (spec "Support escalation and failure
    // fallback": the agent's own reply is sent instead, so booking here would be a
    // second, conflicting response for the same turn).
    it('does not book when the output escalates to support, even with a confirmed place and no existing service', async () => {
      const session = buildSession({ place, service_id: null })
      const ctx = buildCtx()

      const result = await executeAgentActions(
        session as any,
        [{ type: 'escalate_support' }] as AgentAction[],
        ctx
      )

      expect(session.setStatus).toHaveBeenCalledWith('SUPPORT')
      expect(mockEnsureClient).not.toHaveBeenCalled()
      expect(mockBookService).not.toHaveBeenCalled()
      expect(result).toEqual({
        executed: ['escalate_support'],
        suppressReply: false,
        escalated: true,
      })
    })
  })

  // chatbot-agent-conversation spec, "Late notes reach the driver" / design D6.
  describe('add_service_note', () => {
    it('Reference after booking: delegates to ServiceRepository.appendComment and reports it executed', async () => {
      const session = buildSession({ service_id: 'svc-1' })
      const ctx = buildCtx()
      mockAppendComment.mockResolvedValue(true)

      const result = await executeAgentActions(
        session as any,
        [{ type: 'add_service_note', text: 'es la casa verde de dos pisos' }] as AgentAction[],
        ctx
      )

      expect(mockAppendComment).toHaveBeenCalledWith('svc-1', 'es la casa verde de dos pisos')
      expect(result).toEqual({ executed: ['add_service_note'], suppressReply: false })
    })

    it('Note limit reached: is NOT reported executed when appendComment reports the bound was hit', async () => {
      const session = buildSession({ service_id: 'svc-1' })
      const ctx = buildCtx()
      mockAppendComment.mockResolvedValue(false)

      const result = await executeAgentActions(
        session as any,
        [{ type: 'add_service_note', text: 'una referencia más' }] as AgentAction[],
        ctx
      )

      expect(mockAppendComment).toHaveBeenCalledWith('svc-1', 'una referencia más')
      expect(result).toEqual({ executed: [], suppressReply: false })
    })
  })

  // Design D8 (task 5.6): cancel_service/insist_service speak only through the
  // catalog (CANCELED/INSISTING, design D13), so the executor must suppress the
  // model's own reply for both, and report sessionEnded only for cancel_service —
  // the signal AgentTurn uses to skip the reply send entirely instead of hitting
  // the retired DiscardedTurnError('completed') bug (design D8 context).
  it('cancel_service: delegates to DeterministicHandlers.cancelService, suppresses the reply and reports sessionEnded when it commits', async () => {
    mockCancelService.mockResolvedValue(true)
    const session = buildSession()
    const ctx = buildCtx()

    const result = await executeAgentActions(
      session as any,
      [{ type: 'cancel_service' }] as AgentAction[],
      ctx
    )

    expect(mockCancelService).toHaveBeenCalledWith(session.service_id, session)
    expect(result).toEqual({
      executed: ['cancel_service'],
      suppressReply: true,
      sessionEnded: true,
    })
  })

  // Fix (validator finding L2): cancelService now reports whether cancelIfActive
  // actually committed (e.g. the service already reached a terminal status by the
  // time this turn ran). sessionEnded must not be reported when it didn't — the
  // session was never actually completed, so AgentTurn must not skip the reply
  // send on its account.
  it('cancel_service: still suppresses the reply, but does not report sessionEnded when cancelService does not commit', async () => {
    mockCancelService.mockResolvedValue(false)
    const session = buildSession()
    const ctx = buildCtx()

    const result = await executeAgentActions(
      session as any,
      [{ type: 'cancel_service' }] as AgentAction[],
      ctx
    )

    expect(mockCancelService).toHaveBeenCalledWith(session.service_id, session)
    expect(result).toEqual({
      executed: ['cancel_service'],
      suppressReply: true,
    })
  })

  it('insist_service: delegates to DeterministicHandlers.insistService with the turn sendMessage and suppresses the reply', async () => {
    const session = buildSession()
    const ctx = buildCtx()

    const result = await executeAgentActions(
      session as any,
      [{ type: 'insist_service' }] as AgentAction[],
      ctx
    )

    expect(mockInsistService).toHaveBeenCalledWith(session.service_id, session, ctx.sendMessage)
    expect(result).toEqual({ executed: ['insist_service'], suppressReply: true })
  })

  it('escalate_support: moves the session to SUPPORT and reports escalated', async () => {
    const session = buildSession()
    const ctx = buildCtx()

    const result = await executeAgentActions(
      session as any,
      [{ type: 'escalate_support' }] as AgentAction[],
      ctx
    )

    expect(session.setStatus).toHaveBeenCalledWith('SUPPORT')
    expect(result).toEqual({
      executed: ['escalate_support'],
      suppressReply: false,
      escalated: true,
    })
  })

  it('applies multiple actions in order, auto-booking once every action has run', async () => {
    const session = buildSession({ service_id: null })
    const ctx = buildCtx()
    mockFindById.mockResolvedValue({
      id: 'p1',
      name: 'Campanario',
      lat: 2.4,
      lng: -76.6,
      location: null,
      cityId: 'popayan',
    })
    mockEnsureClient.mockResolvedValue({ id: 'c1', name: 'Ana', phone: '+573', photoUrl: '' })

    const result = await executeAgentActions(
      session as any,
      [
        { type: 'set_client_name', name: 'Ana' },
        { type: 'set_place', placeId: 'p1' },
        { type: 'set_comment', text: 'puerta blanca' },
        { type: 'create_service' },
      ] as AgentAction[],
      ctx
    )

    expect(result.executed).toEqual([
      'set_client_name',
      'set_place',
      'set_comment',
      'create_service',
    ])
    expect(result.suppressReply).toBe(true)
    expect(result.autoBooked).toBe(true)
    expect(mockBookService).toHaveBeenCalledTimes(1)
    expect(mockBookService).toHaveBeenCalledWith(
      session,
      expect.objectContaining({ comment: 'puerta blanca' })
    )
  })
})
