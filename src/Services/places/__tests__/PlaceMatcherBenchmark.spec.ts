/**
 * Benchmark for the place matcher (design D5, `chatbot-place-resolution`
 * spec, "Place-search quality gate"). Runs the pure `PlaceMatcher` against
 * two fixtures with no database involved:
 *
 * - `places-catalog.json`: 1,640 `{ id, name }` rows from the local
 *   development catalog. For every row this test builds the three texts the
 *   spec names — the exact name, the name followed by a house reference,
 *   and the name preceded by a place-type word — and checks whether the
 *   matcher auto-accepts the same place ("right"), a different one
 *   ("wrong"), or asks instead (neither).
 * - `frequent-place-queries.json`: 537 distinct production searches with
 *   their observed `count`, used to compute the accept rate weighted by how
 *   often each text was actually sent.
 *
 * The gates (spec): at least 97% right and at most 1% wrong on the
 * catalog-derived texts; at least 78% of the frequent production searches
 * accepted, weighted by count.
 */

import * as fs from 'fs'
import * as path from 'path'
import { buildIndex, match, PlaceMatcherCatalogEntry } from '../PlaceMatcher'

interface CatalogFixtureEntry {
  id: string
  name: string
}

interface FrequentQueryEntry {
  query: string
  count: number
  oldStrong: boolean
}

function loadFixture<T>(fileName: string): T {
  const filePath = path.join(__dirname, 'fixtures', fileName)
  return JSON.parse(fs.readFileSync(filePath, 'utf8'))
}

/** Same normalization `PlaceMatcher` applies internally, used here only to
 * compare the matcher's verdict against the place it was generated from —
 * identity by name, since a handful of catalog rows share a normalized name
 * under different ids. */
function normalizeForCompare(text: string): string {
  return text
    .normalize('NFD')
    .replace(/[̀-ͯ]/g, '')
    .toLowerCase()
    .replace(/[^a-z0-9\s]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
}

const CATALOG: CatalogFixtureEntry[] = loadFixture('places-catalog.json')
const FREQUENT_QUERIES: FrequentQueryEntry[] = loadFixture('frequent-place-queries.json')

const INDEX = buildIndex(CATALOG as PlaceMatcherCatalogEntry[])

const RIGHT_RATE_GATE = 0.97
const WRONG_RATE_GATE = 0.01
const PRODUCTION_ACCEPT_RATE_GATE = 0.78

interface CatalogBenchmarkCase {
  label: string
  buildQuery: (name: string) => string
}

// The three forms named by "Place-search quality gate": an exact catalog
// name, that name followed by a house reference, and that name preceded by
// a place-type word.
const CATALOG_BENCHMARKS: CatalogBenchmarkCase[] = [
  { label: 'Exact catalog name', buildQuery: (name) => name },
  { label: 'Name + house reference', buildQuery: (name) => `${name} casa azul` },
  { label: 'Type word + name', buildQuery: (name) => `barrio ${name}` },
]

interface BenchmarkTally {
  label: string
  right: number
  wrong: number
  total: number
}

function runCatalogBenchmark(benchmark: CatalogBenchmarkCase): BenchmarkTally {
  let right = 0
  let wrong = 0
  for (const place of CATALOG) {
    const result = match(INDEX, benchmark.buildQuery(place.name))
    if (!result.hasStrongCandidate) continue
    const matched = result.candidates[0]
    if (normalizeForCompare(matched.name) === normalizeForCompare(place.name)) {
      right++
    } else {
      wrong++
    }
  }
  return { label: benchmark.label, right, wrong, total: CATALOG.length }
}

function formatRate(count: number, total: number): string {
  return `${((count / total) * 100).toFixed(1)}%`
}

describe('PlaceMatcher benchmark', () => {
  it('meets the catalog-derived quality gate (97% right, at most 1% wrong)', () => {
    const tallies = CATALOG_BENCHMARKS.map(runCatalogBenchmark)

    let combinedRight = 0
    let combinedWrong = 0
    let combinedTotal = 0
    for (const tally of tallies) {
      combinedRight += tally.right
      combinedWrong += tally.wrong
      combinedTotal += tally.total
      // eslint-disable-next-line no-console
      console.log(
        `[place-matcher-benchmark] ${tally.label}: right ${formatRate(tally.right, tally.total)}, ` +
          `wrong ${formatRate(tally.wrong, tally.total)} ` +
          `(right=${tally.right} wrong=${tally.wrong} total=${tally.total})`
      )
    }

    const combinedRightRate = combinedRight / combinedTotal
    const combinedWrongRate = combinedWrong / combinedTotal
    // eslint-disable-next-line no-console
    console.log(
      `[place-matcher-benchmark] Catalog-derived combined: right ${formatRate(
        combinedRight,
        combinedTotal
      )}, wrong ${formatRate(combinedWrong, combinedTotal)} ` +
        `(right=${combinedRight} wrong=${combinedWrong} total=${combinedTotal})`
    )

    expect(combinedRightRate).toBeGreaterThanOrEqual(RIGHT_RATE_GATE)
    expect(combinedWrongRate).toBeLessThanOrEqual(WRONG_RATE_GATE)
  })

  it('accepts at least 78% of the frequent production searches, weighted by count', () => {
    let acceptedWeight = 0
    let totalWeight = 0
    for (const entry of FREQUENT_QUERIES) {
      const result = match(INDEX, entry.query)
      totalWeight += entry.count
      if (result.hasStrongCandidate) acceptedWeight += entry.count
    }

    const acceptRate = acceptedWeight / totalWeight
    // eslint-disable-next-line no-console
    console.log(
      `[place-matcher-benchmark] Frequent production searches accepted (weighted by count): ` +
        `${(acceptRate * 100).toFixed(1)}% (accepted=${acceptedWeight} total=${totalWeight})`
    )

    expect(acceptRate).toBeGreaterThanOrEqual(PRODUCTION_ACCEPT_RATE_GATE)
  })
})
