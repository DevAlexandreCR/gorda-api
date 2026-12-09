jest.mock('../../Models/Place', () => ({
  findByPk: jest.fn(),
}))

import SequelizePlace from '../../Models/Place'
import PlaceRepository from '../PlaceRepository'

// ---------------------------------------------------------------------------
// Test helpers
// ---------------------------------------------------------------------------

function makePlaceModel(overrides: Record<string, any> = {}) {
  const plain = {
    id: 'p1',
    name: 'Campanario Centro Comercial',
    lat: 2.4,
    lng: -76.6,
    cityId: 'popayan',
    ...overrides,
  }
  return { get: (_opts: any) => plain }
}

function makeRepository() {
  return new PlaceRepository({} as any)
}

afterEach(() => {
  jest.clearAllMocks()
})

// ---------------------------------------------------------------------------
// findById() — Requirement: Place names are delivered without stray whitespace
// ---------------------------------------------------------------------------

describe('PlaceRepository.findById()', () => {
  it('strips a leading space off the catalog name, keeping the other fields unchanged', async () => {
    const model = makePlaceModel({
      id: 'p1',
      name: ' Campanario Centro Comercial',
      lat: 2.4,
      lng: -76.6,
    })
    ;(SequelizePlace.findByPk as jest.Mock).mockResolvedValue(model)

    const repository = makeRepository()
    const place = await repository.findById('p1')

    expect(place?.name).toBe('Campanario Centro Comercial')
    expect(place?.id).toBe('p1')
    expect(place?.lat).toBe(2.4)
    expect(place?.lng).toBe(-76.6)
  })

  it('collapses repeated inner whitespace in the catalog name', async () => {
    const model = makePlaceModel({ name: '  Vereda   De Torres ' })
    ;(SequelizePlace.findByPk as jest.Mock).mockResolvedValue(model)

    const repository = makeRepository()
    const place = await repository.findById('p1')

    expect(place?.name).toBe('Vereda De Torres')
  })

  it('returns null when the place does not exist', async () => {
    ;(SequelizePlace.findByPk as jest.Mock).mockResolvedValue(null)

    const repository = makeRepository()
    const place = await repository.findById('missing')

    expect(place).toBeNull()
  })
})
