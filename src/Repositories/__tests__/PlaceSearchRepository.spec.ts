import PlaceSearchRepository from '../PlaceSearchRepository'

// ---------------------------------------------------------------------------
// Test helpers
// ---------------------------------------------------------------------------

/**
 * PlaceSearchRepository (design D5, task 2.3) issues exactly one kind of
 * query now: the whole-catalog load. Matching itself is delegated to the
 * pure `PlaceMatcher` module (covered by its own spec); these tests exercise
 * the repository's own responsibilities — caching, the 5-minute TTL,
 * explicit invalidation, and city scoping.
 */
function row(
  id: string,
  name: string,
  cityId = 'popayan',
  lat = 0,
  lng = 0
): { id: string; name: string; lat: number; lng: number; cityId: string } {
  return { id, name, lat, lng, cityId }
}

function makeRepository(rows: ReturnType<typeof row>[]) {
  const query = jest.fn().mockResolvedValue(rows)
  const repository = new PlaceSearchRepository({ query } as any)
  return { repository, query }
}

afterEach(() => {
  jest.restoreAllMocks()
})

// ---------------------------------------------------------------------------
// Catalog cache / TTL / invalidation
// ---------------------------------------------------------------------------

describe('PlaceSearchRepository - catalog cache', () => {
  afterEach(() => {
    jest.restoreAllMocks()
  })

  it('loads the catalog with a single query for id, name, lat, lng, city_id', async () => {
    const { repository, query } = makeRepository([row('p1', 'Catay')])

    await repository.searchWithSuggestions('catay')

    expect(query).toHaveBeenCalledTimes(1)
    const [sql] = query.mock.calls[0]
    expect(sql).toContain('id, name, lat, lng, city_id AS "cityId"')
    expect(sql).toContain('FROM "places"')
  })

  it('reuses the cached catalog within the 5-minute TTL', async () => {
    const { repository, query } = makeRepository([row('p1', 'Catay')])
    const now = jest.spyOn(Date, 'now')

    now.mockReturnValue(0)
    await repository.searchWithSuggestions('catay')

    now.mockReturnValue(5 * 60 * 1000 - 1)
    await repository.searchWithSuggestions('catay')

    expect(query).toHaveBeenCalledTimes(1)
  })

  it('reloads the catalog once the 5-minute TTL elapses', async () => {
    const { repository, query } = makeRepository([row('p1', 'Catay')])
    const now = jest.spyOn(Date, 'now')

    now.mockReturnValue(0)
    await repository.searchWithSuggestions('catay')

    now.mockReturnValue(5 * 60 * 1000)
    await repository.searchWithSuggestions('catay')

    expect(query).toHaveBeenCalledTimes(2)
  })

  it('invalidate() forces a reload on the next search even inside the TTL', async () => {
    const { repository, query } = makeRepository([row('p1', 'Catay')])

    await repository.searchWithSuggestions('catay')
    repository.invalidate()
    await repository.searchWithSuggestions('catay')

    expect(query).toHaveBeenCalledTimes(2)
  })

  it('a place stored after invalidation becomes searchable without waiting out the TTL', async () => {
    const query = jest.fn()
    query.mockResolvedValueOnce([row('p1', 'Catay')])
    const repository = new PlaceSearchRepository({ query } as any)

    const before = await repository.searchWithSuggestions('nueva plaza')
    expect(before.candidates).toEqual([])

    query.mockResolvedValueOnce([row('p1', 'Catay'), row('p2', 'Nueva Plaza')])
    repository.invalidate()

    const after = await repository.searchWithSuggestions('nueva plaza')
    expect(after.hasStrongCandidate).toBe(true)
    expect(after.candidates.map((c) => c.id)).toEqual(['p2'])
  })

  it('a place deleted after invalidation stops being offered', async () => {
    const query = jest.fn()
    query.mockResolvedValueOnce([row('p1', 'Catay'), row('p2', 'Nueva Plaza')])
    const repository = new PlaceSearchRepository({ query } as any)

    const before = await repository.searchWithSuggestions('nueva plaza')
    expect(before.candidates.map((c) => c.id)).toEqual(['p2'])

    query.mockResolvedValueOnce([row('p1', 'Catay')])
    repository.invalidate()

    const after = await repository.searchWithSuggestions('nueva plaza')
    expect(after.candidates).toEqual([])
  })

  it('concurrent searches during a cold cache only trigger one catalog load', async () => {
    const { repository, query } = makeRepository([row('p1', 'Catay')])

    await Promise.all([
      repository.searchWithSuggestions('catay'),
      repository.searchWithSuggestions('catay'),
      repository.searchWithSuggestions('catay'),
    ])

    expect(query).toHaveBeenCalledTimes(1)
  })
})

// ---------------------------------------------------------------------------
// City scoping (equivalent to the old per-strategy `WHERE city_id = :cityId`)
// ---------------------------------------------------------------------------

describe('PlaceSearchRepository - city filtering', () => {
  it('only matches places within the requested city', async () => {
    const { repository } = makeRepository([
      row('p1', 'Catay', 'popayan'),
      row('p2', 'Catay', 'cali'),
    ])

    const result = await repository.searchWithSuggestions('catay', { cityId: 'cali' })

    expect(result.hasStrongCandidate).toBe(true)
    expect(result.candidates).toEqual([expect.objectContaining({ id: 'p2', cityId: 'cali' })])
  })

  it('matches across every city when none is requested', async () => {
    const { repository } = makeRepository([
      row('p1', 'Catay', 'popayan'),
      row('p2', 'Terminal', 'cali'),
    ])

    const result = await repository.searchWithSuggestions('catay terminal')

    // Unscoped search sees the whole catalog: both cities' places are named
    // in the text, so neither dominates (PlaceMatcher's "Two places named"
    // rule) and both come back as candidates.
    expect(result.hasStrongCandidate).toBe(false)
    expect(result.candidates.map((c) => c.id).sort()).toEqual(['p1', 'p2'])
  })
})

// ---------------------------------------------------------------------------
// getCatalog() — exposed for task 3.2's PinPlaceResolver
// ---------------------------------------------------------------------------

describe('PlaceSearchRepository.getCatalog()', () => {
  it('exposes the cached catalog with id, name, lat, lng and cityId', async () => {
    const { repository } = makeRepository([row('p1', 'Catay', 'popayan', 2.4, -76.6)])

    const catalog = await repository.getCatalog()

    expect(catalog).toEqual([{ id: 'p1', name: 'Catay', lat: 2.4, lng: -76.6, cityId: 'popayan' }])
  })

  it('filters by cityId when given', async () => {
    const { repository } = makeRepository([
      row('p1', 'Catay', 'popayan'),
      row('p2', 'Centro', 'cali'),
    ])

    const catalog = await repository.getCatalog('cali')

    expect(catalog.map((entry) => entry.id)).toEqual(['p2'])
  })
})

// ---------------------------------------------------------------------------
// Display names (task 10.3, spec "Place names are delivered without stray
// whitespace"): the catalog is cleaned once on load, not rewritten in the
// database.
// ---------------------------------------------------------------------------

describe('PlaceSearchRepository - display names', () => {
  it('returns a catalog name with a leading space cleaned for a strong candidate', async () => {
    const { repository } = makeRepository([row('p1', ' Campanario Centro Comercial')])

    const result = await repository.searchWithSuggestions('campanario centro comercial')

    expect(result.hasStrongCandidate).toBe(true)
    expect(result.candidates[0].name).toBe('Campanario Centro Comercial')
  })

  it('offers a catalog name with a trailing space cleaned in the non-strong candidate list', async () => {
    // "Placita Campesina Terminal " is the design doc's own example of a
    // stray-spaced catalog name that used to reach a candidate list as is.
    const { repository } = makeRepository([
      row('p1', 'Placita Campesina Terminal '),
      row('p2', 'Terminal De Transportes'),
    ])

    const result = await repository.searchWithSuggestions('terminal')

    expect(result.hasStrongCandidate).toBe(false)
    const placita = result.candidates.find((c) => c.id === 'p1')
    expect(placita?.name).toBe('Placita Campesina Terminal')
  })
})

// ---------------------------------------------------------------------------
// `place_search_verdict` log (design D5: keeps the event name, gains `rule`,
// `candidateCount` and `notAPlace`)
// ---------------------------------------------------------------------------

describe('PlaceSearchRepository - place_search_verdict log', () => {
  it('logs rule, candidateCount and notAPlace alongside hasStrongCandidate', async () => {
    const { repository } = makeRepository([row('p1', 'Catay')])
    const logSpy = jest.spyOn(console, 'log').mockImplementation(() => {})

    await repository.searchWithSuggestions('catay')

    expect(logSpy).toHaveBeenCalledTimes(1)
    const logged = JSON.parse(logSpy.mock.calls[0][0])
    expect(logged.event).toBe('place_search_verdict')
    expect(logged.rule).toBe('phrase')
    expect(logged.candidateCount).toBe(1)
    expect(logged.notAPlace).toBe(false)
    expect(logged.hasStrongCandidate).toBe(true)
  })

  it('logs notAPlace for non-place text', async () => {
    const { repository } = makeRepository([row('p1', 'Catay')])
    const logSpy = jest.spyOn(console, 'log').mockImplementation(() => {})

    const result = await repository.searchWithSuggestions('hola')

    const logged = JSON.parse(logSpy.mock.calls[0][0])
    expect(result.notAPlace).toBe(true)
    expect(logged.notAPlace).toBe(true)
    expect(logged.hasStrongCandidate).toBe(false)
    expect(logged.candidateCount).toBe(0)
    expect(logged.rule).toBeNull()
  })
})
