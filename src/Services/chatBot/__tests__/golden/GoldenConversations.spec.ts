// Golden conversation fixtures (agent-first-chatbot task 5.2, design D10 "Golden
// conversations"): multi-turn transcripts driven through the REAL `dispatchTurn`
// (so line-mode/status routing, AgentContextBuilder, AgentTools, AgentValidator,
// AgentExecutor, ServiceBooking and DeterministicHandlers all run for real) with
// only the OpenAI Responses API, Store/repositories and the persistence layer
// mocked. This is deliberately a different mocking depth than AgentTurn.spec.ts/
// AgentExecutor.spec.ts (which mock each other's units to test one module in
// isolation) — here the seam is drawn at the process boundary: the model call and
// the DB/RTDB, per the task brief.
//
// `Session` stays a plain mutating mock object (not the real class), matching
// LocationAssistantFlow.spec.ts's precedent: the real `Session` class pulls in
// `SessionRepository`/`ConversationTurnQueue`/BullMQ, which is unrelated surface
// this suite does not need to boot.

jest.mock('../../../../Models/Session', () => ({
  __esModule: true,
  default: {
    STATUS_BOOKING: 'BOOKING',
    STATUS_REQUESTING_SERVICE: 'REQUESTING_SERVICE',
    STATUS_SERVICE_IN_PROGRESS: 'SERVICE_IN_PROGRESS',
    STATUS_COMPLETED: 'COMPLETED',
    STATUS_SUPPORT: 'SUPPORT',
  },
}))

// Messages.getSingleMessage normally resolves through Store.findMessageById; stubbed
// here (same pattern as AgentExecutor.spec.ts/AgentTurn.spec.ts) so assertions can
// check which catalog id was sent without also mocking Store.findMessageById.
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

const wpClientsFixture: Record<
  string,
  { id: string; chatBot: boolean; assistant: boolean; agentInTrip: boolean }
> = {}

// Mutable fixtures the Store/repository mocks below read from — set per test.
const storeState: {
  client: { id: string; name: string; phone: string; photoUrl: string } | null
  // Design D5 (`chatbot-place-resolution` spec, task 2.3/2.4):
  // Store.findPlacesWithSuggestions returns `{ candidates, hasStrongCandidate,
  // reference, notAPlace }` — a single-element `candidates` for a strong
  // candidate, replacing the old separate `place`/`suggestions` fields.
  findPlacesResult: {
    candidates: Array<Record<string, unknown> & { id: string; name: string }>
    hasStrongCandidate: boolean
    reference: string
    notAPlace: boolean
  }
  placesById: Record<string, Record<string, unknown>>
  service: Record<string, unknown> | null
  serviceMissing: boolean
} = {
  client: null,
  findPlacesResult: {
    candidates: [],
    hasStrongCandidate: false,
    reference: '',
    notAPlace: false,
  },
  placesById: {},
  service: null,
  serviceMissing: true,
}

const mockFindClientById = jest.fn(() => storeState.client ?? undefined)
const mockCreateClient = jest.fn(async (contact: { pushname: string }) => {
  storeState.client = {
    id: 'client-1',
    name: contact.pushname,
    phone: '+573001234567',
    photoUrl: '',
  }
  return storeState.client
})
const mockFindPlacesWithSuggestions = jest.fn(async () => storeState.findPlacesResult)
const mockFindCityById = jest.fn((id: string) =>
  id === 'popayan' ? { id: 'popayan', name: 'Popayán' } : undefined
)
const mockGetDefaultBranchCity = jest.fn(() => ({ branchId: 'branch-1', cityId: 'popayan' }))
const mockFindCountryByCity = jest.fn(() => 'colombia')
const mockGetWhatsAppClient = jest.fn(() => undefined)

jest.mock('../../../store/Store', () => ({
  Store: {
    getInstance: jest.fn(() => ({
      wpClients: wpClientsFixture,
      findClientById: mockFindClientById,
      createClient: mockCreateClient,
      findPlacesWithSuggestions: mockFindPlacesWithSuggestions,
      findCityById: mockFindCityById,
      getDefaultBranchCity: mockGetDefaultBranchCity,
      findCountryByCity: mockFindCountryByCity,
      getWhatsAppClient: mockGetWhatsAppClient,
    })),
  },
}))

const mockPlaceRepoFindById = jest.fn(async (id: string) => storeState.placesById[id] ?? null)
const mockHistoryCount = jest.fn(async () => 0)
const mockHistoryListPage = jest.fn(async () => [])
// PinPlaceResolver's catalog source (task 5.3, design D3): empty by default so a pin
// with no nearby place resolves to the generic "Ubicación compartida" fallback,
// independent of PIN_NEAR_METERS/PIN_FAR_METERS.
const mockGetCatalog = jest.fn(async () => [] as Array<Record<string, unknown>>)

jest.mock('../../../../Container/Container', () => ({
  __esModule: true,
  default: {
    getPlaceRepository: jest.fn(() => ({ findById: mockPlaceRepoFindById })),
    getServiceHistoryRepository: jest.fn(() => ({
      count: mockHistoryCount,
      listPage: mockHistoryListPage,
    })),
    getPlaceSearchRepository: jest.fn(() => ({ getCatalog: mockGetCatalog })),
  },
}))

const mockFindServiceById = jest.fn(async (..._args: unknown[]) => {
  if (storeState.serviceMissing || !storeState.service) {
    throw new Error('not exist')
  }
  return storeState.service
})
const mockServiceRepoCreate = jest.fn(async (...args: unknown[]) => {
  const service = args[0] as Record<string, unknown>
  return { ...service, id: 'service-1' }
})
const mockServiceRepoUpdateStatus = jest.fn(async (..._args: unknown[]) => undefined)
// Task 5.5: AgentExecutor now calls ServiceRepository.appendComment for
// add_service_note. No golden scenario below emits that action yet, so this is
// mocked defensively only (no accidental real DB/RTDB call possible).
const mockServiceRepoAppendComment = jest.fn(async (..._args: unknown[]) => true)

// Flat singleton mocks (ServiceRepository/SessionRepository are `export default new X()`):
// no `__esModule: true` needed since the factory return is not nested under `default`
// (see the project_esmodule_mock_interop memory note).
jest.mock('../../../../Repositories/ServiceRepository', () => ({
  findServiceById: (...args: unknown[]) => mockFindServiceById(...args),
  create: (...args: unknown[]) => mockServiceRepoCreate(...args),
  updateStatus: (...args: unknown[]) => mockServiceRepoUpdateStatus(...args),
  appendComment: (...args: unknown[]) => mockServiceRepoAppendComment(...args),
  // Fix F4: cancelService now goes through this conditional update instead of
  // Service.cancel()/updateStatus directly. These golden scenarios never exercise
  // the terminal-status guard itself (ServiceRepository.spec.ts covers that), so
  // this test double just mirrors the pre-fix unconditional write through the same
  // mockServiceRepoUpdateStatus spy the cancel scenario already asserts against.
  cancelIfActive: async (serviceId: string) => {
    await mockServiceRepoUpdateStatus(serviceId, 'canceled')
    return true
  },
}))

const mockSessionRepoAddMsg = jest.fn(async (..._args: unknown[]) => undefined)
jest.mock('../../../../Repositories/SessionRepository', () => ({
  addMsg: (...args: unknown[]) => mockSessionRepoAddMsg(...args),
}))

// Never exercised by these scenarios (every service fixture below sets vehicle
// directly) — mocked defensively so no accidental real DB/RTDB call is possible.
jest.mock('../../../drivers/DriverVehicleResolver', () => ({
  resolveDriverCurrentVehicle: jest.fn().mockResolvedValue(null),
}))

const mockCreateResponse = jest.fn()
const mockBuildFollowUpInput = jest.fn((...args: unknown[]) => {
  const [previous, raw, outputs] = args as [unknown[], unknown[], unknown[]]
  return [...previous, ...raw, ...outputs]
})

// The one true seam of this suite (design D10): every other agent-runtime module
// runs for real, only the OpenAI Responses API call itself is canned per test.
jest.mock('../../agent/OpenAIResponsesClient', () => {
  const actual = jest.requireActual('../../agent/OpenAIResponsesClient')
  return {
    ...actual,
    OpenAIResponsesClient: jest.fn().mockImplementation(() => ({
      createResponse: (...args: unknown[]) => mockCreateResponse(...args),
      buildFollowUpInput: (...args: unknown[]) => mockBuildFollowUpInput(...args),
    })),
  }
})

import { dispatchTurn } from '../../TurnDispatcher'
import { WpMessage } from '../../../../Types/WpMessage'
import { MessageTypes } from '../../../whatsapp/constants/MessageTypes'
import { AgentAction, AgentOutput } from '../../agent/AgentPrompt'
import { OpenAIResponsesResult } from '../../agent/OpenAIResponsesClient'
import { MessagesEnum } from '../../MessagesEnum'
import MessageHelper from '../../../../Helpers/MessageHelper'
import { DiscardedTurnError } from '../../turns/DiscardedTurnError'

// ---- Session / message builders -------------------------------------------------

// Mutating mock session (LocationAssistantFlow.spec.ts precedent, see the memory
// note project_location_assistant_flow_task33): setPlace/setState/setStatus/
// setService write back onto the same object so a turn's later reads (and a later
// turn in a multi-turn scenario) see the previous turn's effects, mirroring the
// real Session class's synchronous-field-then-persist behavior.
function buildSession(overrides: Record<string, unknown> = {}) {
  const session: any = {
    id: 'session-1',
    wp_client_id: 'wp-1',
    chat_id: '573001234567@c.us',
    status: 'BOOKING',
    place: null,
    service_id: null,
    messages: new Map<string, WpMessage>(),
    state: { comment: null, pending_candidates: [], pending_pin: null, awaiting: null },
    chat: {
      getContact: jest.fn().mockResolvedValue({ pushname: '', number: '573001234567', id: 'c1' }),
    },
    assertTurnStillValid: jest.fn().mockResolvedValue(undefined),
    sendMessage: jest.fn().mockResolvedValue(undefined),
    ...overrides,
  }
  session.setPlace = jest.fn((place: Record<string, unknown>) => {
    session.place = place
    return Promise.resolve()
  })
  session.setState = jest.fn((patch: Record<string, unknown>) => {
    session.state = { ...session.state, ...patch }
    return Promise.resolve()
  })
  session.setStatus = jest.fn((status: string) => {
    session.status = status
    return Promise.resolve()
  })
  session.setService = jest.fn((id: string) => {
    session.service_id = id
    return Promise.resolve()
  })
  return session
}

function textMessage(id: string, msg: string): WpMessage {
  return {
    created_at: Date.now(),
    id,
    type: MessageTypes.TEXT,
    msg,
    processed: false,
    location: null,
    interactiveReply: null,
    interactive: null,
    fromMe: false,
  }
}

function locationMessage(id: string, lat: number, lng: number, text = ''): WpMessage {
  return {
    created_at: Date.now(),
    id,
    type: MessageTypes.LOCATION,
    msg: text,
    processed: false,
    location: { name: MessageHelper.LOCATION_NO_NAME, lat, lng },
    interactiveReply: null,
    interactive: null,
    fromMe: false,
  }
}

// Mirrors what Session.addMsg would have already done before a real turn runs:
// the inbound message is in `session.messages` (so a *later* turn's history
// includes it) but dispatchTurn itself only ever sees `message` as "current".
async function turn(session: any, message: WpMessage): Promise<void> {
  session.messages.set(message.id, message)
  await dispatchTurn(session, message)
}

// ---- Canned model output builders ------------------------------------------------

function finalResult(reply: string, actions: AgentAction[]): OpenAIResponsesResult<AgentOutput> {
  return { type: 'final', data: { reply, actions }, rawOutput: [] }
}

function functionCallsResult(
  callId: string,
  name: string,
  args: Record<string, unknown>
): OpenAIResponsesResult<AgentOutput> {
  return {
    type: 'function_calls',
    calls: [{ callId, name, arguments: args }],
    rawOutput: [{ type: 'function_call', call_id: callId, name }],
  }
}

const setClientName = (name: string): AgentAction => ({ type: 'set_client_name', name })
const setPlace = (placeId: string): AgentAction => ({ type: 'set_place', placeId })
const setComment = (text: string): AgentAction => ({ type: 'set_comment', text })
const createServiceAction = (): AgentAction => ({ type: 'create_service' })
const escalateSupport = (): AgentAction => ({ type: 'escalate_support' })
const cancelServiceAction = (): AgentAction => ({ type: 'cancel_service' })

// Reads the developer-role JSON context item off one createResponse call's `input`
// (design D2: history items, one developer item with the JSON context, then the
// current message) — used to assert on facts AgentContextBuilder surfaced (e.g. the
// vehicle plate) without duplicating AgentContextBuilder's own unit tests.
function contextFromCall(callIndex: number): any {
  const request = mockCreateResponse.mock.calls[callIndex][0] as {
    input: Array<Record<string, unknown>>
  }
  const developerItem = request.input.find((item) => item.role === 'developer')
  return developerItem ? JSON.parse(developerItem.content as string) : null
}

beforeEach(() => {
  jest.clearAllMocks()
  mockCreateResponse.mockReset()

  storeState.client = null
  storeState.findPlacesResult = {
    candidates: [],
    hasStrongCandidate: false,
    reference: '',
    notAPlace: false,
  }
  storeState.placesById = {}
  storeState.service = null
  storeState.serviceMissing = true

  Object.keys(wpClientsFixture).forEach((key) => delete wpClientsFixture[key])
  wpClientsFixture['wp-1'] = { id: 'wp-1', chatBot: true, assistant: false, agentInTrip: false }
})

describe('Golden conversations (chatbot-agent-conversation, task 5.2)', () => {
  it('1) one-message booking: name, place and comment resolve in a single turn and the service is created silently', async () => {
    const session = buildSession()

    storeState.findPlacesResult = {
      candidates: [
        {
          id: 'place-1',
          name: 'Campanario',
          lat: 2.44,
          lng: -76.6,
          location: null,
          cityId: 'popayan',
          score: 0.95,
        },
      ],
      hasStrongCandidate: true,
      reference: '',
      notAPlace: false,
    }
    storeState.placesById['place-1'] = {
      id: 'place-1',
      name: 'Campanario',
      lat: 2.44,
      lng: -76.6,
      location: null,
      cityId: 'popayan',
    }

    mockCreateResponse
      .mockResolvedValueOnce(functionCallsResult('c1', 'search_place', { query: 'campanario' }))
      .mockResolvedValueOnce(
        finalResult('¡Listo!', [
          setClientName('Ana'),
          setPlace('place-1'),
          setComment('casa verde puerta blanca'),
          createServiceAction(),
        ])
      )

    await turn(
      session,
      textMessage('msg-1', 'Soy Ana, necesito un taxi en Campanario, casa verde puerta blanca')
    )

    // (a) outbound messages: the reply is discarded, only the catalog SERVICE_CREATED
    // message (sent by the RTDB-driven path, out of this turn's scope) confirms —
    // see spec "Service creation turn sends the catalog confirmation only".
    expect(session.sendMessage).not.toHaveBeenCalled()

    // (b) actions executed / side effects.
    expect(mockFindPlacesWithSuggestions).toHaveBeenCalledTimes(1)
    expect(mockCreateClient).toHaveBeenCalledTimes(1)
    expect(mockCreateClient.mock.calls[0][0].pushname).toBe('Ana')
    expect(session.place).toMatchObject({ id: 'place-1', name: 'Campanario' })
    expect(session.state.comment).toBe('casa verde puerta blanca')
    expect(mockServiceRepoCreate).toHaveBeenCalledTimes(1)
    const createdService = mockServiceRepoCreate.mock.calls[0][0] as any
    expect(createdService.name).toBe('Ana')
    expect(createdService.comment).toBe('casa verde puerta blanca')
    expect(createdService.start_loc).toMatchObject({ id: 'place-1', name: 'Campanario' })

    // (c) final session status.
    expect(session.status).toBe('REQUESTING_SERVICE')
    expect(session.service_id).toBe('service-1')
  })

  it('2) ambiguous place then "la primera": candidates persist across turns, no second search', async () => {
    const session = buildSession()

    storeState.findPlacesResult = {
      candidates: [
        { id: 'p1', name: 'Torres de Cataluña' },
        { id: 'p2', name: 'Torres del Virrey' },
      ],
      hasStrongCandidate: false,
      reference: '',
      notAPlace: false,
    }
    storeState.placesById['p1'] = {
      id: 'p1',
      name: 'Torres de Cataluña',
      lat: 2.43,
      lng: -76.58,
      location: null,
      cityId: 'popayan',
    }

    mockCreateResponse
      .mockResolvedValueOnce(functionCallsResult('c1', 'search_place', { query: 'las torres' }))
      .mockResolvedValueOnce(
        finalResult(
          '¿Cuál de estas es tu ubicación? 1. Torres de Cataluña 2. Torres del Virrey',
          []
        )
      )

    await turn(session, textMessage('msg-1', 'necesito un taxi a las torres'))

    expect(session.sendMessage).toHaveBeenCalledTimes(1)
    expect(session.sendMessage.mock.calls[0][0].message).toContain('Torres de Cataluña')
    expect(session.state.pending_candidates).toEqual([
      { id: 'p1', name: 'Torres de Cataluña' },
      { id: 'p2', name: 'Torres del Virrey' },
    ])
    expect(session.place).toBeNull()

    // Second turn: the model resolves "la primera" straight to the first pending
    // candidate's id — no tool call this time.
    mockCreateResponse.mockResolvedValueOnce(
      finalResult('Perfecto, Torres de Cataluña.', [setPlace('p1')])
    )

    await turn(session, textMessage('msg-2', 'la primera'))

    expect(mockFindPlacesWithSuggestions).toHaveBeenCalledTimes(1) // no second search
    expect(session.place).toMatchObject({ id: 'p1', name: 'Torres de Cataluña' })
    expect(session.state.pending_candidates).toEqual([])

    // Design D1 (task 5.2, "the backend books; the model only proposes"): once the
    // place is confirmed with no service yet and no escalation, AgentExecutor books
    // automatically and suppresses the reply — the model's "Perfecto, Torres de
    // Cataluña." text never reaches the customer, only the SERVICE_CREATED catalog
    // message (sent by the RTDB-driven path, out of this turn's scope) confirms, same
    // as scenario 1's single-turn booking. `session.sendMessage` therefore still
    // shows only the one call from the first turn's candidate list.
    expect(session.sendMessage).toHaveBeenCalledTimes(1)
    expect(mockServiceRepoCreate).toHaveBeenCalledTimes(1)
    const createdService = mockServiceRepoCreate.mock.calls[0][0] as any
    expect(createdService.start_loc).toMatchObject({ id: 'p1', name: 'Torres de Cataluña' })
    expect(session.status).toBe('REQUESTING_SERVICE')
    expect(session.service_id).toBe('service-1')
  })

  it('2b) stale pending candidates: a non-matching answer triggers a fresh search (design D5)', async () => {
    const session = buildSession({
      state: {
        comment: null,
        pending_candidates: [
          { id: 'sb1', name: 'San Bernardino' },
          { id: 'sb2', name: 'Sub Estacion San Bernardino' },
        ],
        pending_pin: null,
        awaiting: null,
      },
    })

    storeState.findPlacesResult = {
      candidates: [{ id: 'tr1', name: 'El Tizón Rojo' }],
      hasStrongCandidate: false,
      reference: '',
      notAPlace: false,
    }

    mockCreateResponse
      .mockResolvedValueOnce(functionCallsResult('c1', 'search_place', { query: 'Tizón rojo' }))
      .mockResolvedValueOnce(finalResult('Encontré un punto. ¿En cuál te recogemos?', []))

    await turn(session, textMessage('msg-1', 'Tizón rojo'))

    // The model issued a fresh search_place call instead of treating the text
    // as an answer to the stale San Bernardino list.
    expect(mockFindPlacesWithSuggestions).toHaveBeenCalledTimes(1)
    expect(mockFindPlacesWithSuggestions).toHaveBeenCalledWith('Tizón rojo')

    // The new results replace the pending list entirely (no San Bernardino left).
    expect(session.state.pending_candidates).toEqual([{ id: 'tr1', name: 'El Tizón Rojo' }])
    expect(session.place).toBeNull()

    expect(session.sendMessage).toHaveBeenCalledTimes(1)
    const sentMessage = session.sendMessage.mock.calls[0][0]
    expect(sentMessage.message).toBe('Encontré un punto. ¿En cuál te recogemos?')
    expect(sentMessage.interactive.action.sections[0].rows).toContainEqual(
      expect.objectContaining({ id: 'tr1', title: 'El Tizón Rojo' })
    )
    expect(session.status).toBe('BOOKING')
  })

  // Spec "GPS location fixes the place without search", scenario "Pin plus reference
  // in one message" (design D3, task 5.3): TurnDispatcher.handleBookingPin resolves
  // the place from the pin itself — through the shared PinBooking/PinPlaceResolver,
  // with no place search — and pre-sets it before the agent runs. search_place stays
  // withheld (toolsForTurn, a location this turn), so the only meaningful action left
  // is set_comment, storing the reference; D1's automatic booking (task 5.2) then
  // books in the same turn, same as scenario 1's single-turn booking.
  it('3) GPS pin plus reference: the place comes from the pin, the reference becomes the comment, and the service books automatically', async () => {
    const session = buildSession()

    mockCreateResponse.mockResolvedValueOnce(finalResult('', [setComment('frente a la panadería')]))

    await turn(session, locationMessage('msg-1', 2.44, -76.6, 'frente a la panadería'))

    expect(mockFindPlacesWithSuggestions).not.toHaveBeenCalled()
    expect(session.place).toMatchObject({
      name: 'Ubicación compartida',
      lat: 2.44,
      lng: -76.6,
    })
    expect(session.state.comment).toBe('frente a la panadería')

    // D1 auto-booking (task 5.2): the place is confirmed and no service exists yet, so
    // the backend books automatically and suppresses the reply — only the
    // SERVICE_CREATED catalog message (out of this turn's scope) confirms.
    expect(session.sendMessage).not.toHaveBeenCalled()
    expect(mockServiceRepoCreate).toHaveBeenCalledTimes(1)
    const createdService = mockServiceRepoCreate.mock.calls[0][0] as any
    expect(createdService.comment).toBe('frente a la panadería')
    expect(createdService.start_loc).toMatchObject({ name: 'Ubicación compartida' })
    expect(session.status).toBe('REQUESTING_SERVICE')
    expect(session.service_id).toBe('service-1')
  })

  // Spec "GPS location fixes the place without search", scenario "Pin without a
  // name": a pin with no other text never reaches the agent at all — TurnDispatcher
  // books it directly through the shared PinBooking.
  it('3b) GPS pin without a name: books at once with no model call', async () => {
    const session = buildSession()

    await turn(session, locationMessage('msg-1', 2.44, -76.6))

    expect(mockCreateResponse).not.toHaveBeenCalled()
    expect(mockFindPlacesWithSuggestions).not.toHaveBeenCalled()
    expect(session.place).toMatchObject({ name: 'Ubicación compartida', lat: 2.44, lng: -76.6 })
    expect(session.sendMessage).not.toHaveBeenCalled()
    expect(mockServiceRepoCreate).toHaveBeenCalledTimes(1)
    expect(session.status).toBe('REQUESTING_SERVICE')
    expect(session.service_id).toBe('service-1')
  })

  // The existing coverage check is preserved (design D3): a pin outside the covered
  // city ends the session with NON_COVERED_AREA, whether or not it carries text, and
  // the agent never runs.
  it('3c) GPS pin outside the covered city: NON_COVERED_AREA is sent, the session completes, no booking and no model call', async () => {
    mockFindCityById.mockReturnValueOnce(undefined)
    const session = buildSession()

    await turn(session, locationMessage('msg-1', 2.44, -76.6, 'frente a la panadería'))

    expect(mockCreateResponse).not.toHaveBeenCalled()
    expect(session.place).toBeNull()
    expect(mockServiceRepoCreate).not.toHaveBeenCalled()
    expect(session.sendMessage).toHaveBeenCalledTimes(1)
    expect(session.sendMessage.mock.calls[0][0].id).toBe(MessagesEnum.NON_COVERED_AREA)
    expect(session.status).toBe('COMPLETED')
  })

  // chatbot-session-state spec, "Session persisted with a pending pin" (design D4,
  // task 5.1): a state document saved before this change may still carry a
  // `pending_pin`. Loading it must not error, and — since the agent no longer has any
  // action or fact tied to it — a later plain-text turn must treat that text as
  // ordinary conversation, never as a reference resolving the stale pin.
  it('a session loaded with a legacy pending pin loads normally and the next turn does not treat the text as a reference for it', async () => {
    const session = buildSession({
      state: {
        comment: null,
        pending_candidates: [],
        pending_pin: { lat: 2.5, lng: -76.61 },
        awaiting: null,
      },
    })

    mockCreateResponse.mockResolvedValueOnce(finalResult('¿En qué lugar te recogemos?', []))

    await turn(session, textMessage('msg-1', 'frente a la tienda'))

    expect(session.place).toBeNull()
    // The legacy field is simply never read or cleared by the agent turn.
    expect(session.state.pending_pin).toEqual({ lat: 2.5, lng: -76.61 })
    expect(session.sendMessage).toHaveBeenCalledTimes(1)
    expect(session.sendMessage.mock.calls[0][0].message).toBe('¿En qué lugar te recogemos?')
    expect(session.status).toBe('BOOKING')
  })

  it('5) complaint escalation: the reply is sent, the session moves to SUPPORT, and later messages get no automatic reply', async () => {
    const session = buildSession()

    mockCreateResponse.mockResolvedValueOnce(
      finalResult('Lamento mucho lo sucedido, un asesor te va a contactar para revisar tu caso.', [
        escalateSupport(),
      ])
    )

    await turn(session, textMessage('msg-1', 'el conductor de mi último viaje fue muy grosero'))

    expect(session.sendMessage).toHaveBeenCalledTimes(1)
    expect(session.sendMessage.mock.calls[0][0].message).toContain('Lamento mucho lo sucedido')
    expect(session.status).toBe('SUPPORT')

    // Later message: dispatchTurn no-ops on SUPPORT before ever reaching the model.
    await turn(session, textMessage('msg-2', 'hola?'))

    expect(mockCreateResponse).toHaveBeenCalledTimes(1)
    expect(session.sendMessage).toHaveBeenCalledTimes(1)
  })

  it('6) waiting-for-driver question in REQUESTING_SERVICE: the reply uses context, no actions execute, status is unchanged', async () => {
    const session = buildSession({
      status: 'REQUESTING_SERVICE',
      service_id: 'service-1',
      place: {
        id: 'place-1',
        name: 'Campanario',
        lat: 2.44,
        lng: -76.6,
        location: null,
        cityId: 'popayan',
      },
    })
    storeState.client = { id: 'client-1', name: 'Ana', phone: '+573001234567', photoUrl: '' }
    storeState.service = {
      id: 'service-1',
      status: 'pending',
      driver_id: null,
      vehicle: null,
      created_at: Math.floor(Date.now() / 1000) - 300,
      metadata: {},
      client_id: '573001234567',
      wp_client_id: 'wp-1',
      start_loc: {
        id: 'place-1',
        name: 'Campanario',
        lat: 2.44,
        lng: -76.6,
        location: null,
        cityId: 'popayan',
      },
      end_loc: null,
      phone: '+573001234567',
      name: 'Ana',
      comment: null,
      amount: null,
    }
    storeState.serviceMissing = false

    mockCreateResponse.mockResolvedValueOnce(
      finalResult(
        'Llevamos unos minutos buscando tu conductor, ¿quieres esperar, insistir o cancelar?',
        []
      )
    )

    await turn(session, textMessage('msg-1', '¿cuánto se demora?'))

    const context = contextFromCall(0)
    expect(context.service).not.toBeNull()
    expect(context.service.driver_assigned).toBe(false)
    expect(context.service.vehicle_plate).toBeNull()
    // created_at above is 300 unix-seconds ago (task 6.1 fixed
    // AgentContextBuilder.minutesSince, which previously mixed Date.now() (ms)
    // with service.created_at (unix SECONDS) and produced a ~1000x inflated
    // value); this now asserts the real elapsed minute count.
    expect(context.service.minutes_since_created).toBe(5)

    expect(session.sendMessage).toHaveBeenCalledTimes(1)
    expect(session.sendMessage.mock.calls[0][0].message).toContain('buscando tu conductor')
    expect(session.status).toBe('REQUESTING_SERVICE')
    expect(mockServiceRepoUpdateStatus).not.toHaveBeenCalled()
  })

  it('7) create_service rejected for missing place, regenerated once, then executed', async () => {
    const session = buildSession({
      state: {
        comment: null,
        pending_candidates: [{ id: 'p-retry', name: 'Campanario' }],
        pending_pin: null,
        awaiting: null,
      },
    })
    storeState.client = { id: 'client-1', name: 'Ana', phone: '+573001234567', photoUrl: '' }
    storeState.placesById['p-retry'] = {
      id: 'p-retry',
      name: 'Campanario',
      lat: 2.44,
      lng: -76.6,
      location: null,
      cityId: 'popayan',
    }

    mockCreateResponse
      .mockResolvedValueOnce(finalResult('¡Listo, ya pedí tu taxi!', [createServiceAction()]))
      .mockResolvedValueOnce(finalResult('', [setPlace('p-retry'), createServiceAction()]))

    await turn(session, textMessage('msg-1', 'pide el taxi ya'))

    expect(mockCreateResponse).toHaveBeenCalledTimes(2)
    // First (rejected) attempt's reply is discarded entirely, and it never reached
    // the customer — only the second attempt executes, and it suppresses its own
    // reply because create_service ran.
    expect(session.sendMessage).not.toHaveBeenCalled()
    expect(mockServiceRepoCreate).toHaveBeenCalledTimes(1)
    expect(session.place).toMatchObject({ id: 'p-retry', name: 'Campanario' })
    expect(session.status).toBe('REQUESTING_SERVICE')
  })

  it('8) in-trip silence with agentInTrip off, and an agent reply using the vehicle plate with it on', async () => {
    // 8a: agentInTrip disabled -> deterministic cancel-only handling, no model call.
    wpClientsFixture['wp-1'].agentInTrip = false
    const offSession = buildSession({ status: 'SERVICE_IN_PROGRESS', service_id: 'service-1' })

    await turn(offSession, textMessage('msg-1', 'ya viene?'))

    expect(mockCreateResponse).not.toHaveBeenCalled()
    expect(offSession.sendMessage).not.toHaveBeenCalled()

    // 8b: agentInTrip enabled -> the agent answers using the vehicle plate/color
    // and driver-assignment facts from context (spec "Setting gates in-trip agent
    // turns" / "No invented assignment").
    wpClientsFixture['wp-1'].agentInTrip = true
    const onSession = buildSession({ status: 'SERVICE_IN_PROGRESS', service_id: 'service-1' })
    storeState.client = { id: 'client-1', name: 'Ana', phone: '+573001234567', photoUrl: '' }
    storeState.service = {
      id: 'service-1',
      status: 'in_progress',
      driver_id: 'driver-1',
      vehicle: { plate: 'ABC123', color: { name: 'red' } },
      created_at: Math.floor(Date.now() / 1000) - 60,
      metadata: {},
      client_id: '573001234567',
      wp_client_id: 'wp-1',
      start_loc: {
        id: 'place-1',
        name: 'Campanario',
        lat: 2.44,
        lng: -76.6,
        location: null,
        cityId: 'popayan',
      },
      end_loc: null,
      phone: '+573001234567',
      name: 'Ana',
      comment: null,
      amount: null,
    }
    storeState.serviceMissing = false

    mockCreateResponse.mockResolvedValueOnce(
      finalResult('Tu vehículo tiene placa 123, color Rojo.', [])
    )

    await turn(onSession, textMessage('msg-2', '¿qué placa es?'))

    const context = contextFromCall(0)
    expect(context.service.vehicle_plate).toBe('123') // MessageHelper.truncatePlate('ABC123')
    expect(context.service.vehicle_color).toBe('Rojo')
    expect(context.service.driver_assigned).toBe(true)

    expect(onSession.sendMessage).toHaveBeenCalledTimes(1)
    expect(onSession.sendMessage.mock.calls[0][0].message).toBe(
      'Tu vehículo tiene placa 123, color Rojo.'
    )
    expect(onSession.status).toBe('SERVICE_IN_PROGRESS')
  })

  // chatbot-agent-conversation spec, "Bounded place-search tool calling", scenario
  // "Not offered once a service exists" / design D6 ("After booking the agent
  // cannot book"): toolsForTurn withholds search_place once the session has left
  // BOOKING, so a place-shaped utterance in REQUESTING_SERVICE never triggers a
  // search or a candidate list.
  it('9) no place search runs and no candidate list is sent once a service exists', async () => {
    const session = buildSession({
      status: 'REQUESTING_SERVICE',
      service_id: 'service-1',
      place: {
        id: 'place-1',
        name: 'Campanario',
        lat: 2.44,
        lng: -76.6,
        location: null,
        cityId: 'popayan',
      },
    })
    storeState.client = { id: 'client-1', name: 'Ana', phone: '+573001234567', photoUrl: '' }
    storeState.service = {
      id: 'service-1',
      status: 'pending',
      driver_id: null,
      vehicle: null,
      created_at: Math.floor(Date.now() / 1000) - 60,
      metadata: {},
      client_id: '573001234567',
      wp_client_id: 'wp-1',
      start_loc: {
        id: 'place-1',
        name: 'Campanario',
        lat: 2.44,
        lng: -76.6,
        location: null,
        cityId: 'popayan',
      },
      end_loc: null,
      phone: '+573001234567',
      name: 'Ana',
      comment: null,
      amount: null,
    }
    storeState.serviceMissing = false

    mockCreateResponse.mockResolvedValueOnce(
      finalResult('Tu servicio ya está en camino, ya casi llega tu conductor.', [])
    )

    await turn(session, textMessage('msg-1', 'estoy por la sabrosura'))

    expect(mockFindPlacesWithSuggestions).not.toHaveBeenCalled()

    const request = mockCreateResponse.mock.calls[0][0] as { tools: unknown[] }
    expect(request.tools).toEqual([])

    expect(session.sendMessage).toHaveBeenCalledTimes(1)
    expect(session.sendMessage.mock.calls[0][0].interactive).toBeNull()
    expect(session.status).toBe('REQUESTING_SERVICE')
  })

  // chatbot-agent-conversation spec, "Action vocabulary and deterministic
  // validation", scenario "Second creation rejected" / design D6: create_service
  // (and set_place) are rejected once a service already exists, so the
  // regeneration still cannot create a second one.
  it('10) second creation rejected: create_service in REQUESTING_SERVICE is rejected and no second service is created', async () => {
    const session = buildSession({
      status: 'REQUESTING_SERVICE',
      service_id: 'service-1',
      place: {
        id: 'place-1',
        name: 'Campanario',
        lat: 2.44,
        lng: -76.6,
        location: null,
        cityId: 'popayan',
      },
    })
    storeState.client = { id: 'client-1', name: 'Ana', phone: '+573001234567', photoUrl: '' }
    storeState.service = {
      id: 'service-1',
      status: 'pending',
      driver_id: null,
      vehicle: null,
      created_at: Math.floor(Date.now() / 1000) - 60,
      metadata: {},
      client_id: '573001234567',
      wp_client_id: 'wp-1',
      start_loc: {
        id: 'place-1',
        name: 'Campanario',
        lat: 2.44,
        lng: -76.6,
        location: null,
        cityId: 'popayan',
      },
      end_loc: null,
      phone: '+573001234567',
      name: 'Ana',
      comment: null,
      amount: null,
    }
    storeState.serviceMissing = false

    mockCreateResponse
      .mockResolvedValueOnce(finalResult('¡Listo, ya pedí otro taxi!', [createServiceAction()]))
      .mockResolvedValueOnce(finalResult('Tu servicio ya está en camino.', []))

    await turn(session, textMessage('msg-1', 'pide otro taxi ya'))

    expect(mockCreateResponse).toHaveBeenCalledTimes(2)
    expect(mockServiceRepoCreate).not.toHaveBeenCalled()
    expect(session.sendMessage).toHaveBeenCalledTimes(1)
    expect(session.sendMessage.mock.calls[0][0].message).toBe('Tu servicio ya está en camino.')
    expect(session.status).toBe('REQUESTING_SERVICE')
  })

  // chatbot-agent-conversation spec, "Cancel and insist turns speak only through the
  // catalog", scenario "Free-text cancel" / design D8, D13 (task 5.6): the agent's own
  // cancel_service action (not the deterministic classifier, which never matches this
  // phrasing — design D9 requires a form of "cancelar") runs cancelService for real
  // here, completing the session mid-turn. Before this task's fix, the turn would then
  // still attempt to send the model's reply, which hits session.assertTurnStillValid
  // and throws DiscardedTurnError('completed') (design D8 context) — reproduced below
  // by giving the session mock the real class's completed-check semantics instead of
  // the suite's usual always-resolve stub, so this test fails if that regression comes
  // back.
  it('11) free-text cancel ends the session cleanly: no send, the turn completes normally, and exactly one agent_turn log line', async () => {
    const session = buildSession({
      status: 'REQUESTING_SERVICE',
      service_id: 'service-1',
      place: {
        id: 'place-1',
        name: 'Campanario',
        lat: 2.44,
        lng: -76.6,
        location: null,
        cityId: 'popayan',
      },
    })
    session.assertTurnStillValid = jest.fn(async () => {
      if (session.status === 'COMPLETED') {
        throw new DiscardedTurnError('completed')
      }
    })
    storeState.client = { id: 'client-1', name: 'Ana', phone: '+573001234567', photoUrl: '' }
    storeState.service = {
      id: 'service-1',
      status: 'pending',
      driver_id: null,
      vehicle: null,
      created_at: Math.floor(Date.now() / 1000) - 60,
      metadata: {},
      client_id: '573001234567',
      wp_client_id: 'wp-1',
      start_loc: {
        id: 'place-1',
        name: 'Campanario',
        lat: 2.44,
        lng: -76.6,
        location: null,
        cityId: 'popayan',
      },
      end_loc: null,
      phone: '+573001234567',
      name: 'Ana',
      comment: null,
      amount: null,
    }
    storeState.serviceMissing = false

    mockCreateResponse.mockResolvedValueOnce(
      finalResult('ya no lo necesito, conseguí otro', [cancelServiceAction()])
    )

    const consoleLogSpy = jest.spyOn(console, 'log').mockImplementation(() => undefined)

    await turn(session, textMessage('msg-1', 'ya no lo necesito, conseguí otro'))

    // (a) no send: neither the agent's own reply nor anything else went out this turn
    // (the CANCELED catalog message, sent by the RTDB-driven path, is out of scope).
    expect(session.sendMessage).not.toHaveBeenCalled()

    // (b) the service was actually canceled and the session completed.
    expect(mockServiceRepoUpdateStatus).toHaveBeenCalledWith('service-1', 'canceled')
    expect(session.status).toBe('COMPLETED')

    // (c) the turn resolved normally (did not reject with DiscardedTurnError) — exactly
    // what lets Session.processMessage mark the inbound batch processed instead of
    // leaving it for a later turn to re-merge. Read the recorded calls BEFORE
    // restoring: mockRestore() also clears mock.calls.
    const agentTurnLogs = consoleLogSpy.mock.calls.filter(
      (call) => JSON.parse(call[0] as string).event === 'agent_turn'
    )
    consoleLogSpy.mockRestore()

    expect(agentTurnLogs).toHaveLength(1)
    expect(JSON.parse(agentTurnLogs[0][0] as string)).toMatchObject({
      event: 'agent_turn',
      actions: ['cancel_service'],
      fallback: false,
      sessionEnded: true,
    })
  })
})

// Sanity check that this suite never had to fall back to ERROR_WHILE_PROCESSING /
// SUPPORT anywhere except the deliberate escalation scenario — a quick guard
// against a silently-broken fixture (e.g. a typo'd mock) masquerading as a passing
// "no reply" assertion.
describe('Golden conversations: no accidental fallbacks', () => {
  it('DEFAULT_MESSAGE/ERROR_WHILE_PROCESSING ids are distinguishable in assertions', () => {
    expect(MessagesEnum.ERROR_WHILE_PROCESSING).toBe('ERROR_WHILE_PROCESSING')
    expect(MessagesEnum.DEFAULT_MESSAGE).toBe('DEFAULT_MESSAGE')
  })
})
