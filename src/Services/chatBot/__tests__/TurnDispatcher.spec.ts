jest.mock('../../../Models/Session', () => ({
  __esModule: true,
  default: {
    STATUS_BOOKING: 'BOOKING',
    STATUS_REQUESTING_SERVICE: 'REQUESTING_SERVICE',
    STATUS_SERVICE_IN_PROGRESS: 'SERVICE_IN_PROGRESS',
    STATUS_COMPLETED: 'COMPLETED',
    STATUS_SUPPORT: 'SUPPORT',
  },
}))

const wpClientsFixture: Record<string, unknown> = {}
jest.mock('../../store/Store', () => ({
  Store: {
    getInstance: jest.fn(() => ({ wpClients: wpClientsFixture })),
  },
}))

const runAgentTurnMock = jest.fn().mockResolvedValue(undefined)
jest.mock('../agent/AgentTurn', () => ({
  runAgentTurn: (...args: unknown[]) => runAgentTurnMock(...args),
}))

const runLocationAssistantTurnMock = jest.fn().mockResolvedValue(undefined)
jest.mock('../assistant/LocationAssistantFlow', () => ({
  runLocationAssistantTurn: (...args: unknown[]) => runLocationAssistantTurnMock(...args),
}))

const bookPinMock = jest.fn().mockResolvedValue(null)
const resolvePinPlaceMock = jest.fn().mockResolvedValue(null)
jest.mock('../PinBooking', () => ({
  bookPin: (...args: unknown[]) => bookPinMock(...args),
  resolvePinPlace: (...args: unknown[]) => resolvePinPlaceMock(...args),
}))

const sendGatedMessageMock = jest.fn().mockResolvedValue(undefined)
jest.mock('../TurnSupport', () => ({
  sendGatedMessage: (...args: unknown[]) => sendGatedMessageMock(...args),
}))

const cancelServiceMock = jest.fn().mockResolvedValue(undefined)
// Fix (validator finding L1): insistService now reports whether the requeue
// committed. Defaulting to `true` here keeps these wiring-only tests from
// falling through to the real (unmocked) rebookExpiredService whenever INSIST
// is dispatched with a bound service id.
const insistServiceMock = jest.fn().mockResolvedValue(true)
const handleInTripMessageMock = jest.fn().mockResolvedValue(undefined)
jest.mock('../deterministic/DeterministicHandlers', () => {
  const actual = jest.requireActual('../deterministic/DeterministicHandlers')
  return {
    ...actual,
    cancelService: (...args: unknown[]) => cancelServiceMock(...args),
    insistService: (...args: unknown[]) => insistServiceMock(...args),
    handleInTripMessage: (...args: unknown[]) => handleInTripMessageMock(...args),
  }
})

// Design D9/D13 (task 7.4): the service-action step's CONFIRM_CANCEL branch (inside
// ServiceActionExecutor, reached through TurnDispatcher's classify-first step) resolves
// the catalog message through Messages.getSingleMessage. Stubbed the same way
// DeterministicHandlers.spec.ts stubs it, so these tests assert only on the catalog id
// requested and the `enabled` flag, not on Messages/Store's own resolution logic.
const getSingleMessageMock = jest.fn()
jest.mock('../Messages', () => ({
  getSingleMessage: (...args: unknown[]) => getSingleMessageMock(...args),
}))

import { dispatchTurn } from '../TurnDispatcher'
import { WpMessage } from '../../../Types/WpMessage'
import { MessageTypes } from '../../whatsapp/constants/MessageTypes'
import Session from '../../../Models/Session'
import { MessagesEnum } from '../MessagesEnum'

type WpClientFixture = { chatBot: boolean; assistant: boolean; agentInTrip: boolean }

function setWpClient(id: string, config: WpClientFixture | undefined): void {
  Object.keys(wpClientsFixture).forEach((key) => delete wpClientsFixture[key])
  if (config) {
    wpClientsFixture[id] = { id, ...config }
  }
}

function buildSession(
  status: string,
  wpClientId = 'wp-1',
  serviceId: string | null = 'svc-1',
  comment: string | null = null
) {
  const session: any = {
    id: 'session-1',
    status,
    wp_client_id: wpClientId,
    chat_id: 'chat-1',
    service_id: serviceId,
    state: { comment, pending_candidates: [] },
    // Only handleBookingPin's pin-plus-text branch (task 5.3) calls this.
    setPlace: jest.fn().mockResolvedValue(undefined),
    // Task 10.1: handleBookingPin stores the pin-time note here before the
    // agent runs — mirrors the real Session.setState's merge-by-spread.
    setState: jest.fn(async (patch: Record<string, unknown>) => {
      session.state = { ...session.state, ...patch }
    }),
  }
  return session as unknown as import('../../../Models/Session').default
}

function textMessage(msg = 'hola'): WpMessage {
  return {
    created_at: 1000,
    id: 'wamid-1',
    type: MessageTypes.TEXT,
    msg,
    processed: false,
    location: null,
    interactiveReply: null,
    interactive: null,
    fromMe: false,
  }
}

function locationMessage(): WpMessage {
  return {
    ...textMessage(''),
    type: MessageTypes.LOCATION,
    location: { name: 'Home', lat: 4.6, lng: -74.08 },
  }
}

function buttonMessage(id: 'CANCEL' | 'INSIST' | 'KEEP'): WpMessage {
  return {
    ...textMessage(''),
    type: MessageTypes.INTERACTIVE,
    interactiveReply: { type: 'button_reply', button_reply: { id, title: id } },
  }
}

// CANCEL/INSIST/KEEP buttons and cancel-shaped text are no longer part of this generic
// per-kind matrix: design D9's service-action step now short-circuits them before any
// flow is chosen, in every status and on every bot-enabled line — see the dedicated
// "service actions short-circuit" describe block below, which covers that behavior
// across statuses and line kinds directly instead of folding it into every other test.
const messageKinds: Array<[string, () => WpMessage]> = [
  ['text', () => textMessage()],
  ['location', () => locationMessage()],
]

beforeEach(() => {
  jest.clearAllMocks()
  getSingleMessageMock.mockReturnValue({
    id: MessagesEnum.CONFIRM_CANCEL,
    name: MessagesEnum.CONFIRM_CANCEL,
    description: '',
    message: '¿Seguro que deseas cancelar?',
    enabled: true,
    interactive: null,
  })
})

describe('dispatchTurn: SUPPORT/COMPLETED are always a no-op', () => {
  it.each<[string, string]>([
    ['SUPPORT', Session.STATUS_SUPPORT],
    ['COMPLETED', Session.STATUS_COMPLETED],
  ])('%s status: no flow runs regardless of line mode', async (_label, status) => {
    setWpClient('wp-1', { chatBot: true, assistant: true, agentInTrip: true })
    const session = buildSession(status)

    await dispatchTurn(session, textMessage())

    expect(runAgentTurnMock).not.toHaveBeenCalled()
    expect(runLocationAssistantTurnMock).not.toHaveBeenCalled()
    expect(cancelServiceMock).not.toHaveBeenCalled()
    expect(insistServiceMock).not.toHaveBeenCalled()
    expect(handleInTripMessageMock).not.toHaveBeenCalled()
  })
})

describe('dispatchTurn: assistant line', () => {
  it.each<['BOOKING' | 'REQUESTING_SERVICE' | 'SERVICE_IN_PROGRESS']>([
    ['BOOKING'],
    ['REQUESTING_SERVICE'],
    ['SERVICE_IN_PROGRESS'],
  ])(
    '%s status: every message kind runs the location assistant flow, never the agent',
    async (status) => {
      setWpClient('wp-1', { chatBot: false, assistant: true, agentInTrip: false })

      for (const [, build] of messageKinds) {
        jest.clearAllMocks()
        const session = buildSession(status)
        const message = build()

        await dispatchTurn(session, message)

        expect(runLocationAssistantTurnMock).toHaveBeenCalledTimes(1)
        expect(runLocationAssistantTurnMock).toHaveBeenCalledWith(session, message)
        expect(runAgentTurnMock).not.toHaveBeenCalled()
        expect(cancelServiceMock).not.toHaveBeenCalled()
        expect(insistServiceMock).not.toHaveBeenCalled()
        expect(handleInTripMessageMock).not.toHaveBeenCalled()
      }
    }
  )
})

describe('dispatchTurn: chatBot line, BOOKING', () => {
  beforeEach(() => {
    setWpClient('wp-1', { chatBot: true, assistant: false, agentInTrip: false })
  })

  it('text: runs the agent turn directly', async () => {
    const session = buildSession('BOOKING')
    const message = textMessage()

    await dispatchTurn(session, message)

    expect(runAgentTurnMock).toHaveBeenCalledTimes(1)
    expect(runAgentTurnMock).toHaveBeenCalledWith(session, message)
    expect(bookPinMock).not.toHaveBeenCalled()
    expect(resolvePinPlaceMock).not.toHaveBeenCalled()
    expect(runLocationAssistantTurnMock).not.toHaveBeenCalled()
    expect(cancelServiceMock).not.toHaveBeenCalled()
    expect(insistServiceMock).not.toHaveBeenCalled()
  })

  // Design D3 (task 5.3, spec "Pin without a name"): a pin with no other text is
  // booked directly through the shared bookPin (PinBooking), with no model call
  // at all — handleBookingPin never reaches runAgentTurn for this case.
  it('pin with no text: books through bookPin, never calls the agent', async () => {
    const session = buildSession('BOOKING')
    const message = locationMessage()

    await dispatchTurn(session, message)

    expect(bookPinMock).toHaveBeenCalledTimes(1)
    expect(bookPinMock.mock.calls[0][0]).toBe(session)
    expect(bookPinMock.mock.calls[0][1]).toEqual(message.location)
    const sendFn = bookPinMock.mock.calls[0][2] as (m: unknown) => Promise<void>
    await sendFn({ enabled: true } as never)
    expect(sendGatedMessageMock).toHaveBeenCalledWith(session, { enabled: true })
    expect(resolvePinPlaceMock).not.toHaveBeenCalled()
    expect(runAgentTurnMock).not.toHaveBeenCalled()
    expect(runLocationAssistantTurnMock).not.toHaveBeenCalled()
  })

  // Design D3 (task 5.3, spec "Pin plus reference in one message"): a pin with text
  // pre-sets the place via the shared resolvePinPlace (search_place is withheld by
  // toolsForTurn since the turn has a location) and still runs the agent, leaving
  // set_comment to store the reference; D1's automatic booking then books.
  it('pin with text: pre-sets the place via resolvePinPlace, then runs the agent', async () => {
    const place = {
      id: '',
      name: 'Cerca de Catay',
      lat: 4.6,
      lng: -74.08,
      location: null,
      cityId: 'popayan',
    }
    resolvePinPlaceMock.mockResolvedValueOnce(place)
    const session = buildSession('BOOKING')
    const message = { ...locationMessage(), msg: 'frente a la panadería' }

    await dispatchTurn(session, message)

    expect(resolvePinPlaceMock).toHaveBeenCalledTimes(1)
    expect(resolvePinPlaceMock.mock.calls[0][0]).toBe(session)
    expect(resolvePinPlaceMock.mock.calls[0][1]).toEqual(message.location)
    expect(session.setPlace).toHaveBeenCalledWith(place)
    expect(runAgentTurnMock).toHaveBeenCalledTimes(1)
    expect(runAgentTurnMock).toHaveBeenCalledWith(session, message)
    expect(bookPinMock).not.toHaveBeenCalled()
  })

  // Design D3 (task 10.1, spec "Pin plus reference in one message" /
  // "Agent stores no comment"): the backend keeps the customer's own words as
  // session.state.comment before the agent ever runs, so D1's automatic
  // booking books with the reference even when the model's output carries no
  // set_comment. Asserted via mock call order, not just "was called", since
  // the whole point is that the store happens before the agent turn runs.
  it('pin + "frente a la panadería": stores the comment before runAgentTurn is called', async () => {
    const place = {
      id: '',
      name: 'Cerca de Catay',
      lat: 4.6,
      lng: -74.08,
      location: null,
      cityId: 'popayan',
    }
    resolvePinPlaceMock.mockResolvedValueOnce(place)
    const session = buildSession('BOOKING')
    const message = { ...locationMessage(), msg: 'frente a la panadería' }

    await dispatchTurn(session, message)

    expect(session.setState).toHaveBeenCalledWith({ comment: 'frente a la panadería' })
    const setStateOrder = (session.setState as jest.Mock).mock.invocationCallOrder[0]
    const runAgentTurnOrder = runAgentTurnMock.mock.invocationCallOrder[0]
    expect(setStateOrder).toBeLessThan(runAgentTurnOrder)
  })

  // Spec "Greeting with the pin": the pin-time filter also drops greetings and ride
  // requests (not just courtesy/stop/non-place words) since the text merged into a
  // pin turn is usually "hola, un servicio por favor" — but the agent still runs,
  // a filler-only text is not a silent turn.
  it('pin + "Hola buenas noches, un servicio por favor": stores nothing, still runs the agent', async () => {
    const place = {
      id: '',
      name: 'Cerca de Catay',
      lat: 4.6,
      lng: -74.08,
      location: null,
      cityId: 'popayan',
    }
    resolvePinPlaceMock.mockResolvedValueOnce(place)
    const session = buildSession('BOOKING')
    const message = { ...locationMessage(), msg: 'Hola buenas noches, un servicio por favor' }

    await dispatchTurn(session, message)

    expect(session.setState).not.toHaveBeenCalled()
    expect(runAgentTurnMock).toHaveBeenCalledTimes(1)
    expect(runAgentTurnMock).toHaveBeenCalledWith(session, message)
  })

  // Design D3: a session that already holds a comment from an earlier turn (e.g. a
  // note stored before this pin arrived) gets the pin-time note appended with the
  // same " | " separator ServiceRepository.appendComment uses, instead of replaced.
  it('pin + text with an existing comment: appends the note with " | "', async () => {
    const place = {
      id: '',
      name: 'Cerca de Catay',
      lat: 4.6,
      lng: -74.08,
      location: null,
      cityId: 'popayan',
    }
    resolvePinPlaceMock.mockResolvedValueOnce(place)
    const session = buildSession('BOOKING', 'wp-1', 'svc-1', 'pago con transferencia')
    const message = { ...locationMessage(), msg: 'frente a la panadería' }

    await dispatchTurn(session, message)

    expect(session.setState).toHaveBeenCalledWith({
      comment: 'pago con transferencia | frente a la panadería',
    })
  })

  // The coverage check is preserved (spec "GPS location fixes the place without
  // search": "a pin outside the covered city ends the session with the
  // non-covered-area message"): resolvePinPlace already sent NON_COVERED_AREA and
  // completed the session when it returns no place, so neither the place nor the
  // agent ever run, and no comment is stored either.
  it('pin with text outside coverage: no place resolved, the agent never runs, stores nothing', async () => {
    resolvePinPlaceMock.mockResolvedValueOnce(null)
    const session = buildSession('BOOKING')
    const message = { ...locationMessage(), msg: 'frente a la panadería' }

    await dispatchTurn(session, message)

    expect(resolvePinPlaceMock).toHaveBeenCalledTimes(1)
    expect(session.setPlace).not.toHaveBeenCalled()
    expect(session.setState).not.toHaveBeenCalled()
    expect(runAgentTurnMock).not.toHaveBeenCalled()
    expect(bookPinMock).not.toHaveBeenCalled()
  })
})

describe('dispatchTurn: chatBot line, REQUESTING_SERVICE', () => {
  beforeEach(() => {
    setWpClient('wp-1', { chatBot: true, assistant: false, agentInTrip: false })
  })

  it('CANCEL button: cancels deterministically, never calls the agent', async () => {
    const session = buildSession('REQUESTING_SERVICE')
    const message = buttonMessage('CANCEL')

    await dispatchTurn(session, message)

    expect(cancelServiceMock).toHaveBeenCalledTimes(1)
    expect(cancelServiceMock).toHaveBeenCalledWith(session.service_id, session)
    expect(runAgentTurnMock).not.toHaveBeenCalled()
    expect(insistServiceMock).not.toHaveBeenCalled()
  })

  it('INSIST button: re-queues deterministically via sendGatedMessage, never calls the agent', async () => {
    const session = buildSession('REQUESTING_SERVICE')
    const message = buttonMessage('INSIST')

    await dispatchTurn(session, message)

    expect(insistServiceMock).toHaveBeenCalledTimes(1)
    expect(insistServiceMock.mock.calls[0][0]).toBe(session.service_id)
    expect(insistServiceMock.mock.calls[0][1]).toBe(session)
    const sendFn = insistServiceMock.mock.calls[0][2] as (m: unknown) => Promise<void>
    await sendFn({ enabled: true } as never)
    expect(sendGatedMessageMock).toHaveBeenCalledWith(session, { enabled: true })
    expect(runAgentTurnMock).not.toHaveBeenCalled()
    expect(cancelServiceMock).not.toHaveBeenCalled()
  })

  // Design D9 supersedes the old behavior here: a clear cancel text now short-circuits
  // the same way the CANCEL button does, before the agent is ever considered — see the
  // "service actions short-circuit" describe block below for the full coverage.
  it('real question while waiting: goes to the agent', async () => {
    const session = buildSession('REQUESTING_SERVICE')
    const message = textMessage('¿cuánto se demora?')

    await dispatchTurn(session, message)

    expect(runAgentTurnMock).toHaveBeenCalledTimes(1)
    expect(runAgentTurnMock).toHaveBeenCalledWith(session, message)
    expect(cancelServiceMock).not.toHaveBeenCalled()
    expect(insistServiceMock).not.toHaveBeenCalled()
  })

  it.each(['dale', 'gracias', 'ok me avisas'])(
    'courtesy while waiting ("%s"): no reply and no model call (design D7)',
    async (body) => {
      const session = buildSession('REQUESTING_SERVICE')
      const message = textMessage(body)

      await dispatchTurn(session, message)

      expect(runAgentTurnMock).not.toHaveBeenCalled()
      expect(cancelServiceMock).not.toHaveBeenCalled()
      expect(insistServiceMock).not.toHaveBeenCalled()
    }
  )

  it('location-only turn: no reply and no model call (design D7)', async () => {
    const session = buildSession('REQUESTING_SERVICE')
    const message = locationMessage()

    await dispatchTurn(session, message)

    expect(runAgentTurnMock).not.toHaveBeenCalled()
    expect(cancelServiceMock).not.toHaveBeenCalled()
    expect(insistServiceMock).not.toHaveBeenCalled()
  })
})

describe('dispatchTurn: chatBot line, SERVICE_IN_PROGRESS', () => {
  it.each(messageKinds)(
    '%s with agentInTrip off: deterministic cancel-only handler, never the agent',
    async (_label, build) => {
      setWpClient('wp-1', { chatBot: true, assistant: false, agentInTrip: false })
      const session = buildSession('SERVICE_IN_PROGRESS')
      const message = build()

      await dispatchTurn(session, message)

      expect(handleInTripMessageMock).toHaveBeenCalledTimes(1)
      expect(handleInTripMessageMock).toHaveBeenCalledWith(session, message)
      expect(runAgentTurnMock).not.toHaveBeenCalled()
    }
  )

  it.each(messageKinds.filter(([label]) => label !== 'location'))(
    '%s with agentInTrip on: runs the agent turn, never the deterministic handler',
    async (_label, build) => {
      setWpClient('wp-1', { chatBot: true, assistant: false, agentInTrip: true })
      const session = buildSession('SERVICE_IN_PROGRESS')
      const message = build()

      await dispatchTurn(session, message)

      expect(runAgentTurnMock).toHaveBeenCalledTimes(1)
      expect(runAgentTurnMock).toHaveBeenCalledWith(session, message)
      expect(handleInTripMessageMock).not.toHaveBeenCalled()
    }
  )

  // Design D7 is status-agnostic ("while a service exists"): the silence check also
  // applies in SERVICE_IN_PROGRESS when agentInTrip is enabled, since that is the only
  // case where this status would otherwise reach the agent.
  it('real question during a trip (agentInTrip on): runs the agent turn', async () => {
    setWpClient('wp-1', { chatBot: true, assistant: false, agentInTrip: true })
    const session = buildSession('SERVICE_IN_PROGRESS')
    const message = textMessage('¿ya va a llegar?')

    await dispatchTurn(session, message)

    expect(runAgentTurnMock).toHaveBeenCalledTimes(1)
    expect(runAgentTurnMock).toHaveBeenCalledWith(session, message)
    expect(handleInTripMessageMock).not.toHaveBeenCalled()
  })

  it.each(['dale', 'gracias', 'ok me avisas'])(
    'courtesy during a trip ("%s", agentInTrip on): no reply and no model call (design D7)',
    async (body) => {
      setWpClient('wp-1', { chatBot: true, assistant: false, agentInTrip: true })
      const session = buildSession('SERVICE_IN_PROGRESS')
      const message = textMessage(body)

      await dispatchTurn(session, message)

      expect(runAgentTurnMock).not.toHaveBeenCalled()
      expect(handleInTripMessageMock).not.toHaveBeenCalled()
    }
  )

  it('location-only turn during a trip (agentInTrip on): no reply and no model call (design D7)', async () => {
    setWpClient('wp-1', { chatBot: true, assistant: false, agentInTrip: true })
    const session = buildSession('SERVICE_IN_PROGRESS')
    const message = locationMessage()

    await dispatchTurn(session, message)

    expect(runAgentTurnMock).not.toHaveBeenCalled()
    expect(handleInTripMessageMock).not.toHaveBeenCalled()
  })
})

describe('dispatchTurn: neither flag set (or unknown line) is a no-op', () => {
  it.each<[string, WpClientFixture | undefined]>([
    ['both flags off', { chatBot: false, assistant: false, agentInTrip: false }],
    ['no wpClient entry at all', undefined],
  ])('%s: no flow runs for any status/message kind', async (_label, config) => {
    setWpClient('wp-1', config)

    for (const status of ['BOOKING', 'REQUESTING_SERVICE', 'SERVICE_IN_PROGRESS']) {
      for (const [, build] of messageKinds) {
        jest.clearAllMocks()
        const session = buildSession(status)

        await dispatchTurn(session, build())

        expect(runAgentTurnMock).not.toHaveBeenCalled()
        expect(runLocationAssistantTurnMock).not.toHaveBeenCalled()
        expect(cancelServiceMock).not.toHaveBeenCalled()
        expect(insistServiceMock).not.toHaveBeenCalled()
        expect(handleInTripMessageMock).not.toHaveBeenCalled()
      }
    }
  })
})

// Design D9 ("Service actions are a pre-dispatch step") / spec chatbot-service-actions
// ("Clear cancel requests cancel the service", "Ambiguous cancel text asks before
// canceling") and chatbot-session-state ("Dispatch by line mode"): once a chat session
// exists, TurnDispatcher itself classifies the merged turn before choosing any flow, in
// every status and on every bot-enabled line. This block is the single place that
// exercises that short-circuit end to end; the other describe blocks above only cover
// plain text/location turns reaching their respective flows.
describe('dispatchTurn: service actions short-circuit before any flow is chosen (design D9)', () => {
  it.each<['BOOKING' | 'REQUESTING_SERVICE' | 'SERVICE_IN_PROGRESS']>([
    ['BOOKING'],
    ['REQUESTING_SERVICE'],
    ['SERVICE_IN_PROGRESS'],
  ])(
    '%s, chatBot line: CANCEL button cancels deterministically, never the agent',
    async (status) => {
      setWpClient('wp-1', { chatBot: true, assistant: false, agentInTrip: true })
      const session = buildSession(status)

      await dispatchTurn(session, buttonMessage('CANCEL'))

      expect(cancelServiceMock).toHaveBeenCalledTimes(1)
      expect(cancelServiceMock).toHaveBeenCalledWith(session.service_id, session)
      expect(runAgentTurnMock).not.toHaveBeenCalled()
      expect(handleInTripMessageMock).not.toHaveBeenCalled()
      expect(insistServiceMock).not.toHaveBeenCalled()
    }
  )

  it.each<['BOOKING' | 'REQUESTING_SERVICE' | 'SERVICE_IN_PROGRESS']>([
    ['BOOKING'],
    ['REQUESTING_SERVICE'],
    ['SERVICE_IN_PROGRESS'],
  ])(
    '%s, chatBot line: INSIST button re-queues via sendGatedMessage, never the agent',
    async (status) => {
      setWpClient('wp-1', { chatBot: true, assistant: false, agentInTrip: true })
      const session = buildSession(status)

      await dispatchTurn(session, buttonMessage('INSIST'))

      expect(insistServiceMock).toHaveBeenCalledTimes(1)
      expect(insistServiceMock.mock.calls[0][0]).toBe(session.service_id)
      expect(insistServiceMock.mock.calls[0][1]).toBe(session)
      const sendFn = insistServiceMock.mock.calls[0][2] as (m: unknown) => Promise<void>
      await sendFn({ enabled: true } as never)
      expect(sendGatedMessageMock).toHaveBeenCalledWith(session, { enabled: true })
      expect(runAgentTurnMock).not.toHaveBeenCalled()
      expect(cancelServiceMock).not.toHaveBeenCalled()
    }
  )

  it('KEEP button: a pure no-op, nothing canceled, nothing sent, never the agent', async () => {
    setWpClient('wp-1', { chatBot: true, assistant: false, agentInTrip: false })
    const session = buildSession('REQUESTING_SERVICE')

    await dispatchTurn(session, buttonMessage('KEEP'))

    expect(cancelServiceMock).not.toHaveBeenCalled()
    expect(insistServiceMock).not.toHaveBeenCalled()
    expect(sendGatedMessageMock).not.toHaveBeenCalled()
    expect(runAgentTurnMock).not.toHaveBeenCalled()
  })

  it('assistant line: CANCEL button cancels deterministically, never the location flow', async () => {
    setWpClient('wp-1', { chatBot: false, assistant: true, agentInTrip: false })
    const session = buildSession('REQUESTING_SERVICE')

    await dispatchTurn(session, buttonMessage('CANCEL'))

    expect(cancelServiceMock).toHaveBeenCalledTimes(1)
    expect(cancelServiceMock).toHaveBeenCalledWith(session.service_id, session)
    expect(runLocationAssistantTurnMock).not.toHaveBeenCalled()
  })

  // Spec chatbot-assistant-location-flow "Post-creation handling": "After creation, an
  // `assistant` line SHALL handle cancel and insist through `chatbot-service-actions`."
  // classifyServiceAction/executeServiceAction are line-agnostic, so this is the same
  // D9 short-circuit as the chatBot-line text-cancel tests above, exercised here on an
  // `assistant` line to cover the spec's own scenarios directly (task 8.2).
  it('assistant line, text ("cancelar"): cancels deterministically, never the location flow (spec: "Cancel while searching")', async () => {
    setWpClient('wp-1', { chatBot: false, assistant: true, agentInTrip: false })
    const session = buildSession('REQUESTING_SERVICE')

    await dispatchTurn(session, textMessage('cancelar'))

    expect(cancelServiceMock).toHaveBeenCalledTimes(1)
    expect(cancelServiceMock).toHaveBeenCalledWith(session.service_id, session)
    expect(runLocationAssistantTurnMock).not.toHaveBeenCalled()
  })

  it('assistant line, conjugated text ("cancele por favor"): cancels deterministically (spec: "Conjugated cancel")', async () => {
    setWpClient('wp-1', { chatBot: false, assistant: true, agentInTrip: false })
    const session = buildSession('REQUESTING_SERVICE')

    await dispatchTurn(session, textMessage('cancele por favor'))

    expect(cancelServiceMock).toHaveBeenCalledTimes(1)
    expect(cancelServiceMock).toHaveBeenCalledWith(session.service_id, session)
    expect(runLocationAssistantTurnMock).not.toHaveBeenCalled()
  })

  // Spec "Driver already assigned": a clear cancel text cancels the service "both while
  // a driver is being searched and after one is assigned" — REQUESTING_SERVICE and
  // SERVICE_IN_PROGRESS alike.
  it.each<['REQUESTING_SERVICE' | 'SERVICE_IN_PROGRESS']>([
    ['REQUESTING_SERVICE'],
    ['SERVICE_IN_PROGRESS'],
  ])('%s: a clear cancel text cancels deterministically, never the agent', async (status) => {
    setWpClient('wp-1', { chatBot: true, assistant: false, agentInTrip: true })
    const session = buildSession(status)

    await dispatchTurn(session, textMessage('Cancélame el servicio'))

    expect(cancelServiceMock).toHaveBeenCalledTimes(1)
    expect(cancelServiceMock).toHaveBeenCalledWith(session.service_id, session)
    expect(runAgentTurnMock).not.toHaveBeenCalled()
  })

  // Supersedes the pre-D9 behavior (free text "cancelar" used to reach the agent's own
  // cancel_service action): a clear cancel text now short-circuits the same way the
  // CANCEL button does.
  it('clear cancel text ("quiero cancelar por favor") cancels deterministically instead of reaching the agent', async () => {
    setWpClient('wp-1', { chatBot: true, assistant: false, agentInTrip: false })
    const session = buildSession('REQUESTING_SERVICE')

    await dispatchTurn(session, textMessage('quiero cancelar por favor'))

    expect(cancelServiceMock).toHaveBeenCalledTimes(1)
    expect(cancelServiceMock).toHaveBeenCalledWith(session.service_id, session)
    expect(runAgentTurnMock).not.toHaveBeenCalled()
  })

  it('ambiguous cancel text (question): sends CONFIRM_CANCEL and does not cancel', async () => {
    setWpClient('wp-1', { chatBot: true, assistant: false, agentInTrip: false })
    const session = buildSession('REQUESTING_SERVICE')

    await dispatchTurn(session, textMessage('¿Se puede cancelar todavía?'))

    expect(cancelServiceMock).not.toHaveBeenCalled()
    expect(runAgentTurnMock).not.toHaveBeenCalled()
    expect(sendGatedMessageMock).toHaveBeenCalledWith(
      session,
      expect.objectContaining({ id: MessagesEnum.CONFIRM_CANCEL })
    )
  })

  it('ambiguous cancel text (negation): sends CONFIRM_CANCEL and does not cancel', async () => {
    setWpClient('wp-1', { chatBot: true, assistant: false, agentInTrip: false })
    const session = buildSession('REQUESTING_SERVICE')

    await dispatchTurn(session, textMessage('no cancele por favor'))

    expect(cancelServiceMock).not.toHaveBeenCalled()
    expect(sendGatedMessageMock).toHaveBeenCalledWith(
      session,
      expect.objectContaining({ id: MessagesEnum.CONFIRM_CANCEL })
    )
  })

  // Spec scenario "Split message in an active session": the conversation-turn queue
  // already merges "no" and "cancela" (sent as two messages within the debounce window)
  // into one text before TurnDispatcher ever sees it (design D4/D9) — this is exactly
  // that merged turn.
  it('Split message in an active session: a merged "no cancela" turn is ambiguous, not a clear cancel', async () => {
    setWpClient('wp-1', { chatBot: true, assistant: false, agentInTrip: false })
    const session = buildSession('REQUESTING_SERVICE')

    await dispatchTurn(session, textMessage('no cancela'))

    expect(cancelServiceMock).not.toHaveBeenCalled()
    expect(sendGatedMessageMock).toHaveBeenCalledWith(
      session,
      expect.objectContaining({ id: MessagesEnum.CONFIRM_CANCEL })
    )
  })

  it('customer confirms: tapping the confirmation prompt CANCEL button cancels', async () => {
    setWpClient('wp-1', { chatBot: true, assistant: false, agentInTrip: false })
    const session = buildSession('REQUESTING_SERVICE')

    await dispatchTurn(session, buttonMessage('CANCEL'))

    expect(cancelServiceMock).toHaveBeenCalledWith(session.service_id, session)
  })

  it('CONFIRM_CANCEL disabled: nothing is sent and the service stays active', async () => {
    getSingleMessageMock.mockReturnValue({
      id: MessagesEnum.CONFIRM_CANCEL,
      name: MessagesEnum.CONFIRM_CANCEL,
      description: '',
      message: '',
      enabled: false,
      interactive: null,
    })
    setWpClient('wp-1', { chatBot: true, assistant: false, agentInTrip: false })
    const session = buildSession('REQUESTING_SERVICE')

    await dispatchTurn(session, textMessage('¿se puede cancelar?'))

    expect(cancelServiceMock).not.toHaveBeenCalled()
    expect(sendGatedMessageMock).not.toHaveBeenCalled()
  })

  // Design D9 is explicit: service actions run "in every status", ahead of even the
  // SUPPORT/COMPLETED no-op.
  it.each<[string, string]>([
    ['SUPPORT', Session.STATUS_SUPPORT],
    ['COMPLETED', Session.STATUS_COMPLETED],
  ])('%s status: a clear cancel text still cancels deterministically', async (_label, status) => {
    setWpClient('wp-1', { chatBot: true, assistant: false, agentInTrip: false })
    const session = buildSession(status)

    await dispatchTurn(session, textMessage('cancelar'))

    expect(cancelServiceMock).toHaveBeenCalledWith(session.service_id, session)
  })

  // Spec "Line without a bot mode": with neither flag enabled, no message is even
  // classified, so cancel-shaped text has no effect at this layer.
  it('a line with neither chatBot nor assistant enabled: no service action runs', async () => {
    setWpClient('wp-1', { chatBot: false, assistant: false, agentInTrip: false })
    const session = buildSession('REQUESTING_SERVICE')

    await dispatchTurn(session, textMessage('cancelar'))

    expect(cancelServiceMock).not.toHaveBeenCalled()
    expect(sendGatedMessageMock).not.toHaveBeenCalled()
  })

  // Orchestrator follow-up fix: a classified CANCEL/CONFIRM_CANCEL/KEEP with no service
  // bound to the session must not be silently swallowed — it falls through to the
  // normal flow instead (spec "No active service" is about there being nothing to act
  // on, not about dropping the message). BOOKING never has a bound service yet, so
  // "cancela" there reaches the agent, which can interpret "cancela, mejor otro día" on
  // its own terms.
  it('BOOKING, no bound service: "cancela" is not short-circuited and reaches the agent instead', async () => {
    setWpClient('wp-1', { chatBot: true, assistant: false, agentInTrip: false })
    const session = buildSession('BOOKING', 'wp-1', null)

    await dispatchTurn(session, textMessage('cancela'))

    expect(cancelServiceMock).not.toHaveBeenCalled()
    expect(sendGatedMessageMock).not.toHaveBeenCalled()
    expect(runAgentTurnMock).toHaveBeenCalledTimes(1)
    expect(runAgentTurnMock).toHaveBeenCalledWith(session, textMessage('cancela'))
  })

  // Same follow-up: an ambiguous cancel text with no bound service must not ask "do you
  // want to cancel?" either — it also falls through to the agent.
  it('REQUESTING_SERVICE, no bound service: ambiguous cancel text is not short-circuited, no CONFIRM_CANCEL sent', async () => {
    setWpClient('wp-1', { chatBot: true, assistant: false, agentInTrip: false })
    const session = buildSession('REQUESTING_SERVICE', 'wp-1', null)

    await dispatchTurn(session, textMessage('¿se puede cancelar?'))

    expect(sendGatedMessageMock).not.toHaveBeenCalled()
    expect(cancelServiceMock).not.toHaveBeenCalled()
    expect(runAgentTurnMock).toHaveBeenCalledTimes(1)
  })

  // KEEP only ever arrives as a reply to a CONFIRM_CANCEL prompt we sent for an active
  // service, but the same "no bound service → fall through" rule still applies to it.
  it('REQUESTING_SERVICE, no bound service: KEEP button is not short-circuited, reaches the agent', async () => {
    setWpClient('wp-1', { chatBot: true, assistant: false, agentInTrip: false })
    const session = buildSession('REQUESTING_SERVICE', 'wp-1', null)

    await dispatchTurn(session, buttonMessage('KEEP'))

    expect(sendGatedMessageMock).not.toHaveBeenCalled()
    expect(runAgentTurnMock).toHaveBeenCalledTimes(1)
  })

  // Fix F7 (spec "Too late"): INSIST always calls executeServiceAction (task 7.5's
  // re-book-ticket seam), but with no bound service and no live re-book ticket (this
  // file never mocks RebookTicketStore, so the real in-memory map has nothing recorded
  // for this chat), rebookExpiredService reports handled: false and the turn now falls
  // through to the agent instead of dead-ending, exactly like the other no-bound-service
  // fallthroughs above.
  it('REQUESTING_SERVICE, no bound service, no live re-book ticket: INSIST button is not short-circuited, reaches the agent (spec "Too late")', async () => {
    setWpClient('wp-1', { chatBot: true, assistant: false, agentInTrip: false })
    const session = buildSession('REQUESTING_SERVICE', 'wp-1', null)

    await dispatchTurn(session, buttonMessage('INSIST'))

    expect(insistServiceMock).not.toHaveBeenCalled()
    expect(runAgentTurnMock).toHaveBeenCalledTimes(1)
    expect(runAgentTurnMock).toHaveBeenCalledWith(session, buttonMessage('INSIST'))
  })
})
