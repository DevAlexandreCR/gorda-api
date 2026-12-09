jest.mock('../../../../config', () => ({
  PIN_NEAR_METERS: 200,
  PIN_FAR_METERS: 2000,
}))

const mockGetCatalog = jest.fn()
jest.mock('../../../Container/Container', () => ({
  __esModule: true,
  default: { getPlaceSearchRepository: jest.fn(() => ({ getCatalog: mockGetCatalog })) },
}))

import PinPlaceResolver from '../PinPlaceResolver'
import { WpLocation } from '../../../Types/WpLocation'

// Catay at (2.4350, -76.6050) — offsets below (`northOf`) place test pins at
// exactly the distances named in the spec's scenarios.
const CATAY = { id: 'p-catay', name: 'Catay', lat: 2.435, lng: -76.605, cityId: 'popayan' }

function pin(overrides: Partial<WpLocation> = {}): WpLocation {
  return { name: 'location-no-name', lat: 2.435, lng: -76.605, ...overrides }
}

// Matches PinPlaceResolver's own haversine (mean earth radius 6,371,000 m),
// so a "due north by N meters" offset round-trips to exactly N meters under
// its distance formula.
const METERS_PER_DEGREE_LAT = (Math.PI / 180) * 6_371_000

/** Offsets a lat/lng by exactly `meters` due north, for picking test pins at a known distance. */
function northOf(lat: number, lng: number, meters: number): { lat: number; lng: number } {
  return { lat: lat + meters / METERS_PER_DEGREE_LAT, lng }
}

describe('PinPlaceResolver', () => {
  afterEach(() => jest.clearAllMocks())

  describe('Pin naming from the nearest catalog place', () => {
    it("is named by the pin's own name when it has one", async () => {
      mockGetCatalog.mockResolvedValue([CATAY])

      const result = await PinPlaceResolver.resolve(
        pin({ name: 'ADN Cocina molecular', ...northOf(CATAY.lat, CATAY.lng, 80) }),
        'popayan'
      )

      expect(result.name).toBe('ADN Cocina molecular')
      expect(result.lat).toBe(CATAY.lat + 80 / METERS_PER_DEGREE_LAT)
      expect(result.lng).toBe(CATAY.lng)
      expect(result.id).toBe('')
      expect(mockGetCatalog).not.toHaveBeenCalled()
    })

    it('is named "Cerca de X" within the near margin', async () => {
      mockGetCatalog.mockResolvedValue([CATAY])
      const { lat, lng } = northOf(CATAY.lat, CATAY.lng, 80)

      const result = await PinPlaceResolver.resolve(pin({ lat, lng }), 'popayan')

      expect(result.name).toBe('Cerca de Catay')
      expect(result.lat).toBe(lat)
      expect(result.lng).toBe(lng)
    })

    it('is named "X (a N metros)" between the margins', async () => {
      mockGetCatalog.mockResolvedValue([CATAY])
      const { lat, lng } = northOf(CATAY.lat, CATAY.lng, 340)

      const result = await PinPlaceResolver.resolve(pin({ lat, lng }), 'popayan')

      expect(result.name).toBe('Catay (a 350 metros)')
    })

    it('is named "X (a N,N km)" from 1 km on', async () => {
      mockGetCatalog.mockResolvedValue([CATAY])
      const { lat, lng } = northOf(CATAY.lat, CATAY.lng, 1240)

      const result = await PinPlaceResolver.resolve(pin({ lat, lng }), 'popayan')

      expect(result.name).toBe('Catay (a 1,2 km)')
    })

    it('is named "Ubicación compartida" beyond the far margin', async () => {
      mockGetCatalog.mockResolvedValue([CATAY])
      const { lat, lng } = northOf(CATAY.lat, CATAY.lng, 3000)

      const result = await PinPlaceResolver.resolve(pin({ lat, lng }), 'popayan')

      expect(result.name).toBe('Ubicación compartida')
      expect(result.lat).toBe(lat)
      expect(result.lng).toBe(lng)
    })
  })

  describe('No catalog place in range', () => {
    it('falls back to "Ubicación compartida" when the catalog is empty', async () => {
      mockGetCatalog.mockResolvedValue([])

      const result = await PinPlaceResolver.resolve(pin({ lat: 2.5, lng: -76.7 }), 'popayan')

      expect(result.name).toBe('Ubicación compartida')
      expect(result.id).toBe('')
      expect(result.cityId).toBe('popayan')
    })
  })

  describe('Display cleanup', () => {
    it('trims stray spaces from the catalog name used for display', async () => {
      mockGetCatalog.mockResolvedValue([
        {
          id: 'p-vereda',
          name: 'Vereda De Torres ',
          lat: CATAY.lat,
          lng: CATAY.lng,
          cityId: 'popayan',
        },
      ])
      const { lat, lng } = northOf(CATAY.lat, CATAY.lng, 80)

      const result = await PinPlaceResolver.resolve(pin({ lat, lng }), 'popayan')

      expect(result.name).toBe('Cerca de Vereda De Torres')
    })
  })

  it('scopes the catalog lookup to the given city', async () => {
    mockGetCatalog.mockResolvedValue([CATAY])

    await PinPlaceResolver.resolve(pin({ lat: 2.5, lng: -76.7 }), 'popayan')

    expect(mockGetCatalog).toHaveBeenCalledWith('popayan')
  })
})
