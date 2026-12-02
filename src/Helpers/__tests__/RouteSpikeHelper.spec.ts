import measureRouteSpikes from '../RouteSpikeHelper'

const EARTH_RADIUS_M = 6371000
const METERS_PER_DEGREE_LAT = (EARTH_RADIUS_M * Math.PI) / 180

function metersNorth(meters: number): { lat: number; lng: number } {
  return { lat: meters / METERS_PER_DEGREE_LAT, lng: 0 }
}

function serializeRoute(points: Array<{ lat: number; lng: number }>): string {
  const indexed: Record<string, { lat: number; lng: number }> = {}
  points.forEach((point, index) => {
    indexed[String(index)] = point
  })
  return JSON.stringify(indexed)
}

describe('measureRouteSpikes', () => {
  describe('Case A: a single out-and-back spike is measured', () => {
    it('drops the spike point and reports its excess distance', () => {
      const route = serializeRoute([metersNorth(0), metersNorth(100), metersNorth(5)])

      const result = measureRouteSpikes(route)

      expect(result).toEqual({ spikes: 1, spike_excess_m: 190 })
    })
  })

  describe('Case B: a clean monotonic route has no spikes', () => {
    it('reports zero spikes and zero excess distance', () => {
      const route = serializeRoute([
        metersNorth(0),
        metersNorth(200),
        metersNorth(400),
        metersNorth(600),
      ])

      const result = measureRouteSpikes(route)

      expect(result).toEqual({ spikes: 0, spike_excess_m: 0 })
    })
  })

  describe('Case C: a route with two out-and-back spikes is measured', () => {
    it('drops both spike points and sums their excess distance', () => {
      const route = serializeRoute([
        metersNorth(0),
        metersNorth(100),
        metersNorth(5),
        metersNorth(205),
        metersNorth(15),
        metersNorth(215),
      ])

      const result = measureRouteSpikes(route)

      expect(result).toEqual({ spikes: 2, spike_excess_m: 570 })
    })
  })

  describe('Case D: missing, empty, or malformed input returns null', () => {
    it('returns null for a null route', () => {
      expect(measureRouteSpikes(null)).toBeNull()
    })

    it('returns null for an undefined route', () => {
      expect(measureRouteSpikes(undefined)).toBeNull()
    })

    it('returns null for an empty string', () => {
      expect(measureRouteSpikes('')).toBeNull()
    })

    it('returns null for a serialized empty object', () => {
      expect(measureRouteSpikes('{}')).toBeNull()
    })

    it('returns null for unparseable JSON', () => {
      expect(measureRouteSpikes('not-json')).toBeNull()
    })

    it('returns null for a JSON array instead of an index-keyed object', () => {
      expect(measureRouteSpikes('[{"lat":1,"lng":2}]')).toBeNull()
    })

    it('returns null when a point is missing lat/lng', () => {
      expect(measureRouteSpikes('{"0":{"lat":1},"1":{"lat":2,"lng":2}}')).toBeNull()
    })

    it('returns null when a key is not a numeric index', () => {
      expect(measureRouteSpikes('{"0":{"lat":1,"lng":2},"extra":{"lat":2,"lng":2}}')).toBeNull()
    })
  })
})
