import { ClientRouteQualityCounters } from '../Interfaces/Metadata'

const CLIENT_COUNTER_KEYS: Array<keyof ClientRouteQualityCounters> = [
  'counted',
  'mock',
  'accuracy',
  'stale',
  'speed',
  'spike',
]

function isNonNegativeInteger(value: unknown): value is number {
  return typeof value === 'number' && Number.isInteger(value) && value >= 0
}

/**
 * Validates the `route_quality.client` counters the driver app reports
 * (design.md D5): an object of exactly the expected non-negative integer
 * counters, otherwise dropped entirely. Shared by the deferred self-service
 * terminate controller (validates untrusted input) and the history finalize
 * path (re-validates metadata that may have been written without going
 * through that controller).
 */
function sanitizeClientRouteQuality(input: unknown): ClientRouteQualityCounters | undefined {
  if (!input || typeof input !== 'object' || Array.isArray(input)) return undefined

  const candidate = input as Record<string, unknown>
  const sanitized = {} as ClientRouteQualityCounters

  for (const key of CLIENT_COUNTER_KEYS) {
    const value = candidate[key]
    if (!isNonNegativeInteger(value)) return undefined
    sanitized[key] = value
  }

  return sanitized
}

export default sanitizeClientRouteQuality
