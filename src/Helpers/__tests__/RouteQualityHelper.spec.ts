import sanitizeClientRouteQuality from '../RouteQualityHelper'

function buildValidCounters() {
  return { counted: 10, mock: 1, accuracy: 2, stale: 0, speed: 1, spike: 3 }
}

describe('sanitizeClientRouteQuality', () => {
  describe('Case A: a valid counters object passes through', () => {
    it('returns the same non-negative integer counters', () => {
      const counters = buildValidCounters()

      expect(sanitizeClientRouteQuality(counters)).toEqual(counters)
    })
  })

  describe('Case B: invalid shapes are dropped entirely', () => {
    it('returns undefined for null', () => {
      expect(sanitizeClientRouteQuality(null)).toBeUndefined()
    })

    it('returns undefined for undefined', () => {
      expect(sanitizeClientRouteQuality(undefined)).toBeUndefined()
    })

    it('returns undefined for an array', () => {
      expect(sanitizeClientRouteQuality([1, 2, 3])).toBeUndefined()
    })

    it('returns undefined when a counter is missing', () => {
      const { spike, ...rest } = buildValidCounters()
      expect(sanitizeClientRouteQuality(rest)).toBeUndefined()
    })

    it('returns undefined when a counter is negative', () => {
      expect(sanitizeClientRouteQuality({ ...buildValidCounters(), spike: -1 })).toBeUndefined()
    })

    it('returns undefined when a counter is not an integer', () => {
      expect(sanitizeClientRouteQuality({ ...buildValidCounters(), spike: 1.5 })).toBeUndefined()
    })

    it('returns undefined when a counter is a non-numeric value', () => {
      expect(sanitizeClientRouteQuality({ ...buildValidCounters(), spike: '3' })).toBeUndefined()
    })
  })
})
