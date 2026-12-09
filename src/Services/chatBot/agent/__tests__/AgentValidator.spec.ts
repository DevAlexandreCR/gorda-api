import { validateAgentActions, AgentValidationFacts } from '../AgentValidator'
import { AgentAction } from '../AgentPrompt'
import { NONE_OF_THE_ABOVE_ROW_ID } from '../CandidateListMessage'

function baseFacts(overrides: Partial<AgentValidationFacts> = {}): AgentValidationFacts {
  return {
    toolPlaceIds: [],
    pendingCandidateIds: [],
    clientExists: false,
    clientNameIsPlaceholder: false,
    placeConfirmed: false,
    serviceExists: false,
    sessionStatus: 'BOOKING',
    activeServiceStatus: null,
    ...overrides,
  }
}

describe('validateAgentActions', () => {
  describe('set_place', () => {
    it('accepts a placeId returned by search_place this turn', () => {
      const action: AgentAction = { type: 'set_place', placeId: 'p1' }
      const result = validateAgentActions([action], baseFacts({ toolPlaceIds: ['p1'] }))

      expect(result).toEqual({ accepted: [action], rejected: [] })
    })

    it('accepts a placeId stored as a pending candidate from a previous turn', () => {
      const action: AgentAction = { type: 'set_place', placeId: 'p2' }
      const result = validateAgentActions([action], baseFacts({ pendingCandidateIds: ['p2'] }))

      expect(result).toEqual({ accepted: [action], rejected: [] })
    })

    it('rejects a placeId neither offered this turn nor pending', () => {
      const action: AgentAction = { type: 'set_place', placeId: 'abc123' }
      const result = validateAgentActions([action], baseFacts())

      expect(result.accepted).toEqual([])
      expect(result.rejected).toEqual([
        {
          action: 'set_place("abc123")',
          reason: expect.stringContaining('abc123'),
        },
      ])
    })

    // CandidateListMessage's escape row: its id must never be a valid placeId, since it
    // is never a member of toolPlaceIds or pendingCandidateIds — asserted explicitly
    // rather than assumed, since a customer tapping "Ninguno de estos" still promotes
    // to a synthesized list_reply (resolveInteractiveOption) whose id reaches this
    // validator like any other pick.
    it('rejects none_of_the_above as a placeId even when it happens to be offered/pending', () => {
      const action: AgentAction = { type: 'set_place', placeId: NONE_OF_THE_ABOVE_ROW_ID }
      const result = validateAgentActions(
        [action],
        baseFacts({ toolPlaceIds: [], pendingCandidateIds: [] })
      )

      expect(result.accepted).toEqual([])
      expect(result.rejected).toEqual([
        {
          action: `set_place("${NONE_OF_THE_ABOVE_ROW_ID}")`,
          reason: expect.stringContaining(NONE_OF_THE_ABOVE_ROW_ID),
        },
      ])
    })

    // chatbot-agent-conversation spec, "Action vocabulary and deterministic
    // validation", scenario "Second creation rejected" / design D6.
    it('rejects set_place once a service already exists, even with a valid placeId', () => {
      const action: AgentAction = { type: 'set_place', placeId: 'p1' }
      const result = validateAgentActions(
        [action],
        baseFacts({
          toolPlaceIds: ['p1'],
          serviceExists: true,
          sessionStatus: 'REQUESTING_SERVICE',
        })
      )

      expect(result.accepted).toEqual([])
      expect(result.rejected).toEqual([{ action: 'set_place("p1")', reason: expect.any(String) }])
    })
  })

  describe('set_client_name', () => {
    it('accepts when no client exists for the chat', () => {
      const action: AgentAction = { type: 'set_client_name', name: 'Ana' }
      const result = validateAgentActions([action], baseFacts({ clientExists: false }))

      expect(result).toEqual({ accepted: [action], rejected: [] })
    })

    it('rejects when a client already exists for the chat with a real name', () => {
      const action: AgentAction = { type: 'set_client_name', name: 'Ana' }
      const result = validateAgentActions(
        [action],
        baseFacts({ clientExists: true, clientNameIsPlaceholder: false })
      )

      expect(result.accepted).toEqual([])
      expect(result.rejected).toEqual([
        { action: 'set_client_name("Ana")', reason: expect.any(String) },
      ])
    })

    it('accepts when the client exists but the stored name is the placeholder (Name replaces the placeholder)', () => {
      const action: AgentAction = { type: 'set_client_name', name: 'Carolina' }
      const result = validateAgentActions(
        [action],
        baseFacts({ clientExists: true, clientNameIsPlaceholder: true })
      )

      expect(result).toEqual({ accepted: [action], rejected: [] })
    })

    it('rejects a second set_client_name once an earlier one in the same list replaced the placeholder', () => {
      const actions: AgentAction[] = [
        { type: 'set_client_name', name: 'Carolina' },
        { type: 'set_client_name', name: 'Otro Nombre' },
      ]
      const result = validateAgentActions(
        actions,
        baseFacts({ clientExists: true, clientNameIsPlaceholder: true })
      )

      expect(result.accepted).toEqual([actions[0]])
      expect(result.rejected).toEqual([
        { action: 'set_client_name("Otro Nombre")', reason: expect.any(String) },
      ])
    })
  })

  describe('create_service', () => {
    it('accepts when the client exists and the place is confirmed', () => {
      const action: AgentAction = { type: 'create_service' }
      const result = validateAgentActions(
        [action],
        baseFacts({ clientExists: true, placeConfirmed: true })
      )

      expect(result).toEqual({ accepted: [action], rejected: [] })
    })

    it('rejects when there is no client and no confirmed place', () => {
      const action: AgentAction = { type: 'create_service' }
      const result = validateAgentActions([action], baseFacts())

      expect(result.accepted).toEqual([])
      expect(result.rejected).toEqual([{ action: 'create_service', reason: expect.any(String) }])
    })

    // chatbot-agent-conversation spec, "Action vocabulary and deterministic
    // validation", scenario "Second creation rejected" / design D6 ("After
    // booking the agent cannot book").
    it('rejects create_service while the session is REQUESTING_SERVICE (a service already exists), even with a client and a confirmed place', () => {
      const action: AgentAction = { type: 'create_service' }
      const result = validateAgentActions(
        [action],
        baseFacts({
          clientExists: true,
          placeConfirmed: true,
          serviceExists: true,
          sessionStatus: 'REQUESTING_SERVICE',
        })
      )

      expect(result.accepted).toEqual([])
      expect(result.rejected).toEqual([{ action: 'create_service', reason: expect.any(String) }])
    })
  })

  describe('cancel_service', () => {
    it('accepts when an active service exists and the session is REQUESTING_SERVICE', () => {
      const action: AgentAction = { type: 'cancel_service' }
      const result = validateAgentActions(
        [action],
        baseFacts({
          sessionStatus: 'REQUESTING_SERVICE',
          activeServiceStatus: 'REQUESTING_SERVICE',
        })
      )

      expect(result).toEqual({ accepted: [action], rejected: [] })
    })

    it('accepts when an active service exists and the session is SERVICE_IN_PROGRESS', () => {
      const action: AgentAction = { type: 'cancel_service' }
      const result = validateAgentActions(
        [action],
        baseFacts({
          sessionStatus: 'SERVICE_IN_PROGRESS',
          activeServiceStatus: 'SERVICE_IN_PROGRESS',
        })
      )

      expect(result).toEqual({ accepted: [action], rejected: [] })
    })

    it('rejects when there is no active service', () => {
      const action: AgentAction = { type: 'cancel_service' }
      const result = validateAgentActions(
        [action],
        baseFacts({ sessionStatus: 'REQUESTING_SERVICE', activeServiceStatus: null })
      )

      expect(result.accepted).toEqual([])
      expect(result.rejected).toEqual([{ action: 'cancel_service', reason: expect.any(String) }])
    })

    it('rejects when the session is BOOKING even if an active service somehow exists', () => {
      const action: AgentAction = { type: 'cancel_service' }
      const result = validateAgentActions(
        [action],
        baseFacts({ sessionStatus: 'BOOKING', activeServiceStatus: 'REQUESTING_SERVICE' })
      )

      expect(result.accepted).toEqual([])
      expect(result.rejected).toEqual([{ action: 'cancel_service', reason: expect.any(String) }])
    })
  })

  describe('insist_service', () => {
    it('accepts when an active service exists and the session is REQUESTING_SERVICE', () => {
      const action: AgentAction = { type: 'insist_service' }
      const result = validateAgentActions(
        [action],
        baseFacts({
          sessionStatus: 'REQUESTING_SERVICE',
          activeServiceStatus: 'REQUESTING_SERVICE',
        })
      )

      expect(result).toEqual({ accepted: [action], rejected: [] })
    })

    it('rejects when the session is SERVICE_IN_PROGRESS (only REQUESTING_SERVICE is allowed)', () => {
      const action: AgentAction = { type: 'insist_service' }
      const result = validateAgentActions(
        [action],
        baseFacts({
          sessionStatus: 'SERVICE_IN_PROGRESS',
          activeServiceStatus: 'SERVICE_IN_PROGRESS',
        })
      )

      expect(result.accepted).toEqual([])
      expect(result.rejected).toEqual([{ action: 'insist_service', reason: expect.any(String) }])
    })
  })

  // chatbot-agent-conversation spec, "Late notes reach the driver" / design D6.
  describe('add_service_note', () => {
    it('accepts when an active service exists and the session is REQUESTING_SERVICE', () => {
      const action: AgentAction = { type: 'add_service_note', text: 'es la casa verde' }
      const result = validateAgentActions(
        [action],
        baseFacts({
          sessionStatus: 'REQUESTING_SERVICE',
          activeServiceStatus: 'REQUESTING_SERVICE',
        })
      )

      expect(result).toEqual({ accepted: [action], rejected: [] })
    })

    it('accepts when an active service exists and the session is SERVICE_IN_PROGRESS', () => {
      const action: AgentAction = { type: 'add_service_note', text: 'es la casa verde' }
      const result = validateAgentActions(
        [action],
        baseFacts({
          sessionStatus: 'SERVICE_IN_PROGRESS',
          activeServiceStatus: 'SERVICE_IN_PROGRESS',
        })
      )

      expect(result).toEqual({ accepted: [action], rejected: [] })
    })

    it('rejects when there is no active service', () => {
      const action: AgentAction = { type: 'add_service_note', text: 'es la casa verde' }
      const result = validateAgentActions(
        [action],
        baseFacts({ sessionStatus: 'BOOKING', activeServiceStatus: null })
      )

      expect(result.accepted).toEqual([])
      expect(result.rejected).toEqual([
        { action: 'add_service_note("es la casa verde")', reason: expect.any(String) },
      ])
    })
  })

  describe('set_comment and escalate_support', () => {
    it('are valid while the session is in BOOKING with no service yet', () => {
      const actions: AgentAction[] = [
        { type: 'set_comment', text: 'casa verde puerta blanca' },
        { type: 'escalate_support' },
      ]
      const result = validateAgentActions(actions, baseFacts())

      expect(result).toEqual({ accepted: actions, rejected: [] })
    })

    // design D6: set_comment, unlike escalate_support, requires the session to
    // still be in BOOKING (chatbot-agent-conversation spec, "Action vocabulary
    // and deterministic validation": "set_place, set_comment and create_service
    // require the session to be in BOOKING with no service created yet").
    it('rejects set_comment once a service already exists, but still allows escalate_support', () => {
      const actions: AgentAction[] = [
        { type: 'set_comment', text: 'casa verde puerta blanca' },
        { type: 'escalate_support' },
      ]
      const result = validateAgentActions(
        actions,
        baseFacts({ serviceExists: true, sessionStatus: 'REQUESTING_SERVICE' })
      )

      expect(result.accepted).toEqual([{ type: 'escalate_support' }])
      expect(result.rejected).toEqual([
        {
          action: 'set_comment("casa verde puerta blanca")',
          reason: expect.any(String),
        },
      ])
    })
  })

  it('passes an all-valid action list through unchanged and in order', () => {
    const actions: AgentAction[] = [
      { type: 'set_client_name', name: 'Ana' },
      { type: 'set_comment', text: 'casa verde puerta blanca' },
      { type: 'escalate_support' },
    ]
    const result = validateAgentActions(actions, baseFacts())

    expect(result).toEqual({ accepted: actions, rejected: [] })
  })

  it('lets create_service see a client and place set earlier in the same action list (in-order dependency)', () => {
    const actions: AgentAction[] = [
      { type: 'set_client_name', name: 'Ana' },
      { type: 'set_place', placeId: 'p1' },
      { type: 'create_service' },
    ]
    const result = validateAgentActions(
      actions,
      baseFacts({ clientExists: false, placeConfirmed: false, toolPlaceIds: ['p1'] })
    )

    expect(result).toEqual({ accepted: actions, rejected: [] })
  })
})
