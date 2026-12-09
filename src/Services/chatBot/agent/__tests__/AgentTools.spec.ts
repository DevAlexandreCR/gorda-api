const mockFindPlacesWithSuggestions = jest.fn()

jest.mock('../../../store/Store', () => ({
  Store: {
    getInstance: jest.fn(() => ({
      findPlacesWithSuggestions: mockFindPlacesWithSuggestions,
    })),
  },
}))

import {
  executeSearchPlace,
  searchPlaceTool,
  toolsForTurn,
  ToolCallLedger,
  SEARCH_PLACE_MAX_CANDIDATES,
} from '../AgentTools'
import Session from '../../../../Models/Session'

function buildMockSession(): { setState: jest.Mock } {
  return { setState: jest.fn().mockResolvedValue(undefined) }
}

describe('toolsForTurn', () => {
  it('returns no tools when the merged turn carries a GPS location', () => {
    expect(toolsForTurn('BOOKING', true)).toEqual([])
  })

  it('offers search_place when the merged turn has no location and the session is BOOKING', () => {
    expect(toolsForTurn('BOOKING', false)).toEqual([searchPlaceTool])
  })

  // chatbot-agent-conversation spec, "Bounded place-search tool calling": "The tool
  // SHALL be offered only while the session is in BOOKING" / design D6 ("After
  // booking the agent cannot book") / scenario "Not offered once a service exists".
  it('returns no tools once a service exists (session in REQUESTING_SERVICE), even with no location', () => {
    expect(toolsForTurn('REQUESTING_SERVICE', false)).toEqual([])
  })

  it('returns no tools while a service is in progress (session in SERVICE_IN_PROGRESS)', () => {
    expect(toolsForTurn('SERVICE_IN_PROGRESS', false)).toEqual([])
  })
})

describe('executeSearchPlace', () => {
  afterEach(() => {
    jest.clearAllMocks()
  })

  it('maps candidates through, passing through hasStrongCandidate', async () => {
    mockFindPlacesWithSuggestions.mockResolvedValue({
      candidates: [
        {
          id: 'p1',
          name: 'Centro Comercial Unicentro',
          score: 1,
          lat: 1,
          lng: 1,
          cityId: 'popayan',
        },
      ],
      hasStrongCandidate: true,
      reference: '',
      notAPlace: false,
    })

    const session = buildMockSession()
    const ledger = new ToolCallLedger()

    const result = await executeSearchPlace(session as unknown as Session, 'unicentro', ledger)

    expect(result).toEqual({
      candidates: [{ id: 'p1', name: 'Centro Comercial Unicentro', score: 1 }],
      hasStrongCandidate: true,
      reference: '',
      notAPlace: false,
    })
  })

  it("carries the reference left over from the customer's text alongside the strong candidate", async () => {
    // chatbot-agent-conversation spec, "Bounded place-search tool calling",
    // scenario "Reference comes with the place".
    mockFindPlacesWithSuggestions.mockResolvedValue({
      candidates: [{ id: 'p-catay', name: 'Catay', score: 1, lat: 1, lng: 1, cityId: 'popayan' }],
      hasStrongCandidate: true,
      reference: 'edificio natura',
      notAPlace: false,
    })

    const session = buildMockSession()
    const ledger = new ToolCallLedger()

    const result = await executeSearchPlace(
      session as unknown as Session,
      'Catay edificio natura',
      ledger
    )

    expect(result).toEqual({
      candidates: [{ id: 'p-catay', name: 'Catay', score: 1 }],
      hasStrongCandidate: true,
      reference: 'edificio natura',
      notAPlace: false,
    })
  })

  it('passes through an empty candidate list and notAPlace', async () => {
    mockFindPlacesWithSuggestions.mockResolvedValue({
      candidates: [],
      hasStrongCandidate: false,
      reference: '',
      notAPlace: true,
    })

    const session = buildMockSession()
    const ledger = new ToolCallLedger()

    const result = await executeSearchPlace(session as unknown as Session, 'servicio', ledger)

    expect(result).toEqual({
      candidates: [],
      hasStrongCandidate: false,
      reference: '',
      notAPlace: true,
    })
    expect(session.setState).toHaveBeenCalledWith({ pending_candidates: [] })
  })

  it('bounds candidates to 5', async () => {
    mockFindPlacesWithSuggestions.mockResolvedValue({
      candidates: [
        { id: 'p1', name: 'Place One', lat: 1, lng: 1, cityId: 'popayan' },
        { id: 's1', name: 'Suggestion One', lat: 1, lng: 1, cityId: 'popayan' },
        { id: 's2', name: 'Suggestion Two', lat: 1, lng: 1, cityId: 'popayan' },
        { id: 's3', name: 'Suggestion Three', lat: 1, lng: 1, cityId: 'popayan' },
        { id: 's4', name: 'Suggestion Four', lat: 1, lng: 1, cityId: 'popayan' },
        { id: 's5', name: 'Suggestion Five', lat: 1, lng: 1, cityId: 'popayan' },
      ],
      hasStrongCandidate: false,
      reference: '',
      notAPlace: false,
    })

    const session = buildMockSession()
    const ledger = new ToolCallLedger()

    const result = await executeSearchPlace(session as unknown as Session, 'estacion', ledger)

    expect(result.candidates).toHaveLength(SEARCH_PLACE_MAX_CANDIDATES)
    expect(result.candidates.map((c) => c.id)).toEqual(['p1', 's1', 's2', 's3', 's4'])
    expect(result.hasStrongCandidate).toBe(false)
  })

  it('persists the offered candidates into session.state.pending_candidates via setState', async () => {
    mockFindPlacesWithSuggestions.mockResolvedValue({
      candidates: [
        { id: 's1', name: 'Estación de Policía Centro', lat: 1, lng: 1, cityId: 'popayan' },
        { id: 's2', name: 'Estación del Tren', lat: 1, lng: 1, cityId: 'popayan' },
      ],
      hasStrongCandidate: false,
      reference: '',
      notAPlace: false,
    })

    const session = buildMockSession()
    const ledger = new ToolCallLedger()

    await executeSearchPlace(session as unknown as Session, 'estación', ledger)

    expect(session.setState).toHaveBeenCalledTimes(1)
    expect(session.setState).toHaveBeenCalledWith({
      pending_candidates: [
        { id: 's1', name: 'Estación de Policía Centro' },
        { id: 's2', name: 'Estación del Tren' },
      ],
    })
  })

  it('accumulates candidate ids across two search_place calls within the same turn', async () => {
    const session = buildMockSession()
    const ledger = new ToolCallLedger()

    mockFindPlacesWithSuggestions.mockResolvedValueOnce({
      candidates: [{ id: 's1', name: 'Suggestion One', lat: 1, lng: 1, cityId: 'popayan' }],
      hasStrongCandidate: false,
      reference: '',
      notAPlace: false,
    })
    await executeSearchPlace(session as unknown as Session, 'first query', ledger)

    mockFindPlacesWithSuggestions.mockResolvedValueOnce({
      candidates: [{ id: 's2', name: 'Suggestion Two', lat: 1, lng: 1, cityId: 'popayan' }],
      hasStrongCandidate: false,
      reference: '',
      notAPlace: false,
    })
    await executeSearchPlace(session as unknown as Session, 'second query', ledger)

    expect(ledger.ids.sort()).toEqual(['s1', 's2'])
    expect(session.setState).toHaveBeenLastCalledWith({
      pending_candidates: expect.arrayContaining([
        { id: 's1', name: 'Suggestion One' },
        { id: 's2', name: 'Suggestion Two' },
      ]),
    })
    expect((session.setState as jest.Mock).mock.calls[1][0].pending_candidates).toHaveLength(2)
  })
})

describe('ToolCallLedger', () => {
  it('reports whether an id was offered and exposes the accumulated candidates', () => {
    const ledger = new ToolCallLedger()
    ledger.record([{ id: 'a', name: 'A' }])
    ledger.record([{ id: 'b', name: 'B' }])

    expect(ledger.has('a')).toBe(true)
    expect(ledger.has('c')).toBe(false)
    expect(ledger.candidates).toEqual([
      { id: 'a', name: 'A' },
      { id: 'b', name: 'B' },
    ])
  })
})
