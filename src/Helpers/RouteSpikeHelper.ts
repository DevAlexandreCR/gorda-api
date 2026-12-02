type RoutePoint = {
  lat: number
  lng: number
}

export type RouteSpikeMeasurement = {
  spikes: number
  spike_excess_m: number
}

const SPIKE_MIN_LEG_M = 60
const SPIKE_CLOSE_RATIO = 0.5
const EARTH_RADIUS_M = 6371000

function toRadians(degrees: number): number {
  return (degrees * Math.PI) / 180
}

function haversineMeters(a: RoutePoint, b: RoutePoint): number {
  const dLat = toRadians(b.lat - a.lat)
  const dLng = toRadians(b.lng - a.lng)
  const lat1 = toRadians(a.lat)
  const lat2 = toRadians(b.lat)

  const sinLat = Math.sin(dLat / 2)
  const sinLng = Math.sin(dLng / 2)
  const h = sinLat * sinLat + Math.cos(lat1) * Math.cos(lat2) * sinLng * sinLng

  return 2 * EARTH_RADIUS_M * Math.asin(Math.min(1, Math.sqrt(h)))
}

function isFiniteNumber(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value)
}

/**
 * Parses the serialized `metadata.route` shape (`{index: {lat, lng}}`, the
 * same format `GoogleMaps.printRoute` reads in admin) into points ordered by
 * numeric index. Returns null for anything that is not that exact shape.
 */
function parseRoutePoints(route: string): RoutePoint[] | null {
  let parsed: unknown
  try {
    parsed = JSON.parse(route)
  } catch {
    return null
  }

  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return null

  const entries = Object.entries(parsed as Record<string, unknown>)
  if (entries.length === 0) return null

  const indexed: Array<{ index: number; point: RoutePoint }> = []

  for (const [key, value] of entries) {
    const index = Number(key)
    if (!Number.isFinite(index)) return null
    if (!value || typeof value !== 'object') return null

    const candidate = value as Record<string, unknown>
    if (!isFiniteNumber(candidate.lat) || !isFiniteNumber(candidate.lng)) return null

    indexed.push({ index, point: { lat: candidate.lat, lng: candidate.lng } })
  }

  return indexed.sort((a, b) => a.index - b.index).map((entry) => entry.point)
}

/**
 * Measures out-and-back GPS spikes in a serialized route using the same
 * geometric rule as the driver app's TripDistanceMeter (design.md D3/D6):
 * with A the last kept point and B the tentative point, a candidate C drops
 * B when both legs A-B and B-C are at least 60 m and A-C is closer than half
 * the shorter leg; C is then re-evaluated against the same A. Returns the
 * spike count and the distance the spikes added (rounded), or null when the
 * route is missing, empty, or not the expected `{index: {lat, lng}}` shape.
 */
function measureRouteSpikes(route: string | null | undefined): RouteSpikeMeasurement | null {
  if (!route) return null

  const points = parseRoutePoints(route)
  if (!points) return null

  let anchor: RoutePoint | null = null
  let tentative: RoutePoint | null = null
  let spikes = 0
  let excessM = 0

  for (const point of points) {
    if (tentative === null) {
      tentative = point
      continue
    }

    if (anchor === null) {
      anchor = tentative
      tentative = point
      continue
    }

    const legAB = haversineMeters(anchor, tentative)
    const legBC = haversineMeters(tentative, point)
    const legAC = haversineMeters(anchor, point)

    const isSpike =
      legAB >= SPIKE_MIN_LEG_M &&
      legBC >= SPIKE_MIN_LEG_M &&
      legAC < SPIKE_CLOSE_RATIO * Math.min(legAB, legBC)

    if (isSpike) {
      spikes += 1
      excessM += legAB + legBC - legAC
      tentative = point
      continue
    }

    anchor = tentative
    tentative = point
  }

  return {
    spikes,
    spike_excess_m: Math.round(excessM),
  }
}

export default measureRouteSpikes
