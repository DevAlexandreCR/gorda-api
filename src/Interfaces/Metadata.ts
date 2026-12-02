export type ClientRouteQualityCounters = {
  counted: number
  mock: number
  accuracy: number
  stale: number
  speed: number
  spike: number
}

export type RouteQuality = {
  spikes?: number
  spike_excess_m?: number
  client?: ClientRouteQualityCounters
}

export type Metadata = {
  arrived_at?: number | null
  start_trip_at?: number | null
  end_trip_at?: number | null
  route?: string | null
  trip_fee?: number | null
  discount?: number | null
  trip_distance?: number | null
  trip_multiplier?: number | null
  deferred?: boolean | null
  route_quality?: RouteQuality | null
}
