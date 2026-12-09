/**
 * Pure, in-memory place matcher (design D5, `chatbot-place-resolution` spec).
 * No I/O: the catalog is loaded and cached elsewhere (`PlaceSearchRepository`
 * / `Store`, task 2.3); this module only builds an index from it and matches
 * free text against it. `buildIndex` runs once per catalog refresh, `match`
 * runs once per `search_place` call and reuses the index it is given.
 */

export interface PlaceMatcherCatalogEntry {
  id: string
  name: string
  lat?: number
  lng?: number
  cityId?: string
}

export type PlaceMatchRule = 'phrase' | 'unique' | null

// A catalog entry plus its ranking weight for this query, normalized to the
// strongest match in the result (1 for the top candidate, 0 for no
// distinctive overlap). The tool contract (`chatbot-agent-conversation`
// spec, "Bounded place-search tool calling") exposes this as `score`; the
// single strong candidate always scores 1 since it is the chosen match, not
// one of several competing ones.
export interface PlaceMatcherCandidate extends PlaceMatcherCatalogEntry {
  score: number
}

export interface PlaceMatchResult {
  candidates: PlaceMatcherCandidate[]
  hasStrongCandidate: boolean
  reference: string
  notAPlace: boolean
  rule: PlaceMatchRule
}

// Spanish articles/prepositions: dropped entirely, never carry meaning on
// their own and never appear in a reference.
export const STOP_WORDS = new Set([
  'el',
  'la',
  'los',
  'las',
  'de',
  'del',
  'en',
  'un',
  'una',
  'unos',
  'unas',
  'para',
  'por',
  'a',
  'al',
  'y',
  'con',
  'que',
  'mi',
  'me',
  'es',
  'lo',
  'le',
  'se',
  'su',
  'sus',
])

// Place-type words (design D5): describe what kind of place something is,
// not which one. Kept as tokens (unlike stop words) so a name made only of
// type words can still match, but never counted as distinctive evidence.
const TYPE_WORDS = new Set([
  'barrio',
  'b',
  'conjunto',
  'cjto',
  'edificio',
  'edif',
  'vereda',
  'urbanizacion',
  'urb',
  'condominio',
  'unidad',
  'residencial',
  'torre',
  'torres',
  'casa',
  'casas',
  'apto',
  'apartamento',
  'apartamentos',
  'etapa',
  'manzana',
  'mz',
  'bloque',
  'sector',
  'via',
  'calle',
  'carrera',
  'cra',
  'cll',
  'avenida',
  'av',
  'centro',
  'comercial',
  'cc',
  'parque',
  'colegio',
  'hospital',
  'clinica',
  'estacion',
  'hotel',
  'restaurante',
  'iglesia',
  'tienda',
  'panaderia',
  'bar',
  'drogueria',
  'banco',
  'salon',
  'local',
  'portal',
  'villa',
  'altos',
  'bosques',
  'rincon',
  'reserva',
  'ciudad',
  'norte',
  'sur',
  'oriente',
  'occidente',
  'alto',
  'bajo',
  'nuevo',
  'nueva',
  'san',
  'santa',
])

// Non-place guard (design D5): ride-request words, greetings and
// placeholders. A text made only of these words (and stop words) never
// reaches the catalog — it is reported as `notAPlace` instead.
export const NON_PLACE_WORDS = new Set([
  'servicio',
  'movil',
  'taxi',
  'carro',
  'vehiculo',
  'conductor',
  'transporte',
  'viaje',
  'domicilio',
  'hola',
  'holaa',
  'ola',
  'buenas',
  'buenos',
  'dias',
  'tardes',
  'noches',
  'saludos',
  'hey',
  'que',
  'tal',
  'lugar',
  'recogida',
  'especificado',
  'especifica',
  'no',
])

const NEAR_SPELLING_MIN_LENGTH = 5
const NEAR_SPELLING_THRESHOLD = 0.75
const DISJOINT_RIVAL_RATIO = 0.6
const MAX_CANDIDATES = 5

/**
 * Collapses stray/repeated whitespace and trims the ends, without touching
 * case or accents (a display helper, not `normalize` below). Shared by every
 * place name shown to a customer or written to a service (task 10.3, design
 * D5 "Display names" amendment): the cached catalog load, `PlaceRepository`,
 * `ServiceBooking.createService` and `PinPlaceResolver`. 147+ catalog names
 * are stored with stray spaces; the catalog rows themselves are not rewritten.
 */
export function cleanDisplayName(name: string): string {
  return name.replace(/\s+/g, ' ').trim()
}

function normalize(text: string): string {
  return text
    .normalize('NFD')
    .replace(/[̀-ͯ]/g, '')
    .toLowerCase()
    .replace(/[^a-z0-9\s]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
}

function tokenize(text: string): string[] {
  return normalize(text)
    .split(' ')
    .filter((token) => token.length > 0 && !STOP_WORDS.has(token))
}

/** Levenshtein edit distance, used to score near spellings (single typos). */
function editDistance(a: string, b: string): number {
  const rows = new Array(b.length + 1)
  for (let j = 0; j <= b.length; j++) rows[j] = j
  for (let i = 1; i <= a.length; i++) {
    let previousDiagonal = rows[0]
    rows[0] = i
    for (let j = 1; j <= b.length; j++) {
      const previousRow = rows[j]
      const cost = a[i - 1] === b[j - 1] ? 0 : 1
      rows[j] = Math.min(rows[j] + 1, rows[j - 1] + 1, previousDiagonal + cost)
      previousDiagonal = previousRow
    }
  }
  return rows[b.length]
}

function editSimilarity(a: string, b: string): number {
  if (a === b) return 1
  return 1 - editDistance(a, b) / Math.max(a.length, b.length)
}

/**
 * Word equality (design D5): exact match scores 1; a near spelling (words
 * of five or more letters, no digits — a typo, not a different word) scores
 * its edit-distance similarity when it clears the threshold; anything else
 * scores 0 (no match).
 *
 * `match()` used to call this once per query-token × place-token pair for
 * every place in the catalog (up to ~63ms/call on 1,640 places), recomputing
 * the same edit distance every time a token recurs across places. Instead,
 * for each distinct query token, `computeNearSpellingMatches` scores it once
 * against the catalog's whole distinct vocabulary (prefiltered by length),
 * and `buildSimilarityLookup` turns that into an O(1) lookup reused by every
 * place for the rest of this `match()` call — same result, far fewer edit
 * distance computations.
 */
function computeNearSpellingMatches(queryToken: string, vocabulary: string[]): Map<string, number> {
  const matches = new Map<string, number>()
  const queryLongEnough = queryToken.length >= NEAR_SPELLING_MIN_LENGTH
  const queryHasDigit = /\d/.test(queryToken)
  for (const vocabToken of vocabulary) {
    if (vocabToken === queryToken) {
      matches.set(vocabToken, 1)
      continue
    }
    if (!queryLongEnough || vocabToken.length < NEAR_SPELLING_MIN_LENGTH) continue
    if (queryHasDigit || /\d/.test(vocabToken)) continue
    const maxLength = Math.max(queryToken.length, vocabToken.length)
    const lengthDifference = Math.abs(queryToken.length - vocabToken.length)
    // Edit distance is at least the length difference, so similarity can
    // never clear the threshold once this cheap upper bound already misses
    // it — skip the full edit-distance computation.
    if (lengthDifference / maxLength > 1 - NEAR_SPELLING_THRESHOLD) continue
    const similarity = editSimilarity(queryToken, vocabToken)
    if (similarity >= NEAR_SPELLING_THRESHOLD) matches.set(vocabToken, similarity)
  }
  return matches
}

type SimilarityLookup = (placeToken: string, queryToken: string) => number

/**
 * Builds a `wordSimilarity(placeToken, queryToken)` lookup for this
 * `match()` call: computed once per distinct query token against the
 * index's vocabulary, then reused as an O(1) lookup everywhere a
 * place/query token pair needs scoring.
 */
function buildSimilarityLookup(index: PlaceMatcherIndex, queryTokens: string[]): SimilarityLookup {
  const byQueryToken = new Map<string, Map<string, number>>()
  for (const queryToken of new Set(queryTokens)) {
    byQueryToken.set(queryToken, computeNearSpellingMatches(queryToken, index.vocabulary))
  }
  return (placeToken, queryToken) => byQueryToken.get(queryToken)?.get(placeToken) ?? 0
}

interface IndexedPlace {
  entry: PlaceMatcherCatalogEntry
  normalizedName: string
  tokens: string[]
  uniqueTokens: string[]
  joinedTokens: string
}

export interface PlaceMatcherIndex {
  places: IndexedPlace[]
  weights: Map<string, number>
  // Distinct tokens across the whole catalog, used to precompute near
  // spelling matches once per query token (see `buildSimilarityLookup`).
  vocabulary: string[]
}

/**
 * Builds the index once per catalog: tokenizes every place name and weighs
 * each token by its inverse frequency across the catalog (design D5), so a
 * rare word like "unicentro" counts for more than a common one like
 * "sector".
 */
export function buildIndex(catalog: PlaceMatcherCatalogEntry[]): PlaceMatcherIndex {
  const documentFrequency = new Map<string, number>()
  const places: IndexedPlace[] = catalog.map((entry) => {
    const tokens = tokenize(entry.name)
    const uniqueTokens = [...new Set(tokens)]
    for (const token of uniqueTokens) {
      documentFrequency.set(token, (documentFrequency.get(token) || 0) + 1)
    }
    return {
      entry,
      normalizedName: normalize(entry.name),
      tokens,
      uniqueTokens,
      joinedTokens: tokens.join(''),
    }
  })

  const catalogSize = catalog.length
  const weights = new Map<string, number>()
  for (const [token, frequency] of documentFrequency) {
    weights.set(token, Math.log(1 + catalogSize / frequency))
  }

  return { places, weights, vocabulary: [...documentFrequency.keys()] }
}

function weightOf(index: PlaceMatcherIndex, token: string): number {
  return index.weights.get(token) ?? 0
}

interface SpanMatch {
  start: number
  end: number
  exact: boolean
}

/**
 * Is the place's token sequence a contiguous run inside the query's token
 * sequence (the phrase rule: the customer said the whole name)?
 */
function findContainedSpan(
  placeTokens: string[],
  queryTokens: string[],
  similarityOf: SimilarityLookup
): SpanMatch | null {
  for (let start = 0; start + placeTokens.length <= queryTokens.length; start++) {
    let minSimilarity = 1
    let matched = true
    for (let offset = 0; offset < placeTokens.length; offset++) {
      const similarity = similarityOf(placeTokens[offset], queryTokens[start + offset])
      if (similarity === 0) {
        matched = false
        break
      }
      minSimilarity = Math.min(minSimilarity, similarity)
    }
    if (matched) return { start, end: start + placeTokens.length, exact: minSimilarity === 1 }
  }
  return null
}

interface ScoredPlace {
  indexed: IndexedPlace
  span: SpanMatch | null
  wholeTextEqualsName: boolean
  matchedWeight: number
  matchedDistinctWeight: number
  hasUnmatchedNonTypeToken: boolean
  // Amendment (task 10.2, after the 2026-12-09 QA run): at least one
  // distinctive place token matched a distinctive query token exactly (not
  // just by near spelling). Used by `rankCandidates` to decide whether a
  // near-spelling-only match is enough evidence to list a place.
  hasExactDistinctMatch: boolean
}

function scorePlace(
  index: PlaceMatcherIndex,
  indexed: IndexedPlace,
  queryTokens: string[],
  queryDistinctTokens: string[],
  joinedQuery: string,
  normalizedQuery: string,
  similarityOf: SimilarityLookup
): ScoredPlace | null {
  if (indexed.tokens.length === 0) return null

  let span = findContainedSpan(indexed.tokens, queryTokens, similarityOf)
  // "A text whose words joined together equal a name joined together also
  // counts" (design D5) — e.g. "bellohorizonte" for "Bello Horizonte".
  if (!span && indexed.joinedTokens.length >= 6 && indexed.joinedTokens === joinedQuery) {
    span = { start: 0, end: queryTokens.length, exact: true }
  }

  let matchedWeight = 0
  let matchedDistinctWeight = 0
  let hasUnmatchedNonTypeToken = false
  let hasExactDistinctMatch = false
  for (const placeToken of indexed.uniqueTokens) {
    let best = 0
    for (const queryToken of queryTokens) {
      const similarity = similarityOf(placeToken, queryToken)
      if (similarity > best) best = similarity
    }

    // Amendment (task 10.2): distinctive weight grows only when the best
    // match for this place token also comes from a distinctive query token
    // — a catalog typo of a type word ("Edifico" for "edificio") still
    // counts as matched (via `best` above) but adds no distinctive evidence.
    let bestDistinct = 0
    for (const queryToken of queryDistinctTokens) {
      const similarity = similarityOf(placeToken, queryToken)
      if (similarity > bestDistinct) bestDistinct = similarity
    }

    if (best > 0) {
      matchedWeight += weightOf(index, placeToken) * best
      if (!TYPE_WORDS.has(placeToken) && bestDistinct > 0) {
        matchedDistinctWeight += weightOf(index, placeToken) * bestDistinct
        if (bestDistinct === 1) hasExactDistinctMatch = true
      }
    } else if (!TYPE_WORDS.has(placeToken)) {
      hasUnmatchedNonTypeToken = true
    }
  }

  if (!span && matchedWeight === 0) return null

  return {
    indexed,
    span,
    wholeTextEqualsName: indexed.normalizedName === normalizedQuery,
    matchedWeight,
    matchedDistinctWeight,
    hasUnmatchedNonTypeToken,
    hasExactDistinctMatch,
  }
}

interface StrongMatch {
  scored: ScoredPlace
  rule: PlaceMatchRule
}

/**
 * Phrase rule, then unique rule (design D5). Returns the winning scored
 * place and which rule decided, or null when neither rule settles on one
 * place.
 */
function findStrongCandidate(
  scored: ScoredPlace[],
  queryDistinctWords: string[],
  similarityOf: SimilarityLookup
): StrongMatch | null {
  // R1: the whole place name appears as a phrase in the query. A name made
  // only of type words still qualifies when it equals the whole text, or
  // when it has two or more words, or when it carries distinctive evidence.
  const phraseCandidates = scored.filter(
    (s) =>
      s.span !== null &&
      (s.matchedDistinctWeight > 0 || s.indexed.tokens.length >= 2 || s.wholeTextEqualsName)
  )

  if (phraseCandidates.length > 0) {
    const exactOnly = phraseCandidates.filter((s) => s.span!.exact)
    const pool = exactOnly.length > 0 ? exactOnly : phraseCandidates
    const best = [...pool].sort((a, b) => b.matchedWeight - a.matchedWeight)[0]

    const rivals = pool.filter((s) => s.indexed.normalizedName !== best.indexed.normalizedName)
    const tie = rivals.some((s) => s.matchedWeight >= best.matchedWeight - 1e-9)
    const disjoint = rivals.some((s) => {
      const overlaps = s.span!.start < best.span!.end && best.span!.start < s.span!.end
      return (
        !overlaps &&
        s.matchedDistinctWeight > 0 &&
        s.matchedDistinctWeight >= DISJOINT_RIVAL_RATIO * Math.max(best.matchedDistinctWeight, 1e-9)
      )
    })

    if (!tie && !disjoint) return { scored: best, rule: 'phrase' }
  }

  // R2: exactly one place carries every distinctive query word and the
  // rest of its own name is only type words.
  if (queryDistinctWords.length > 0) {
    const qualifying = scored.filter(
      (s) =>
        !s.hasUnmatchedNonTypeToken &&
        queryDistinctWords.every((word) =>
          s.indexed.uniqueTokens.some((placeToken) => similarityOf(placeToken, word) > 0)
        )
    )
    const distinctNames = new Set(qualifying.map((s) => s.indexed.normalizedName))
    if (distinctNames.size === 1) return { scored: qualifying[0], rule: 'unique' }
  }

  return null
}

/**
 * The customer's words outside the matched name, minus place-type words
 * attached to it (design D5). Type words that precede the matched span
 * ("barrio la esmeralda") describe the name and are dropped; anything
 * after the span ("La Esmeralda casa verde") is a real reference to a
 * specific spot and is kept, type words included ("Catay edificio natura").
 */
function extractReference(
  scoredPlace: ScoredPlace,
  queryTokens: string[],
  similarityOf: SimilarityLookup
): string {
  const span = scoredPlace.span
  if (span) {
    const kept: string[] = []
    for (let i = 0; i < queryTokens.length; i++) {
      if (i >= span.start && i < span.end) continue
      const token = queryTokens[i]
      if (i < span.start && TYPE_WORDS.has(token)) continue
      kept.push(token)
    }
    return kept.join(' ')
  }

  // Unique-rule match with no contiguous phrase (e.g. one distinctive word
  // among several catalog tokens): fall back to what this place's own
  // tokens don't cover.
  const leftover = queryTokens.filter(
    (token) =>
      !scoredPlace.indexed.uniqueTokens.some((placeToken) => similarityOf(placeToken, token) > 0)
  )
  return leftover.some((token) => !TYPE_WORDS.has(token)) ? leftover.join(' ') : ''
}

/**
 * Up to 5 candidates (design D5): places named in the text first, then by
 * matched distinctive weight, duplicates by normalized name collapsed. Each
 * candidate carries a `score` (its matched distinctive weight normalized to
 * the strongest one in this result) so the tool contract has a meaningful
 * number to expose, not a placeholder.
 */
function rankCandidates(scored: ScoredPlace[]): PlaceMatcherCandidate[] {
  // Amendment (task 10.2): a near-spelling-only distinctive match lists a
  // place only when every one of its distinctive words is covered (no
  // unmatched non-type token left), unless at least one of them was matched
  // exactly rather than by near spelling.
  const eligible = scored.filter(
    (s) => s.matchedDistinctWeight > 0 && (s.hasExactDistinctMatch || !s.hasUnmatchedNonTypeToken)
  )
  const ranked = [...eligible].sort((a, b) => {
    const aNamed = a.span !== null ? 1 : 0
    const bNamed = b.span !== null ? 1 : 0
    if (aNamed !== bNamed) return bNamed - aNamed
    if (b.matchedDistinctWeight !== a.matchedDistinctWeight) {
      return b.matchedDistinctWeight - a.matchedDistinctWeight
    }
    return a.indexed.normalizedName.length - b.indexed.normalizedName.length
  })

  const maxWeight = ranked.reduce((max, s) => Math.max(max, s.matchedDistinctWeight), 0)

  const seen = new Set<string>()
  const candidates: PlaceMatcherCandidate[] = []
  for (const s of ranked) {
    if (seen.has(s.indexed.normalizedName)) continue
    seen.add(s.indexed.normalizedName)
    const score = maxWeight > 0 ? Math.round((s.matchedDistinctWeight / maxWeight) * 100) / 100 : 0
    candidates.push({ ...s.indexed.entry, score })
    if (candidates.length === MAX_CANDIDATES) break
  }
  return candidates
}

/**
 * Matches free text against the catalog's index. Pure: no I/O, safe to call
 * repeatedly against the same index.
 */
export function match(index: PlaceMatcherIndex, text: string): PlaceMatchResult {
  const queryTokens = tokenize(text)

  if (queryTokens.length === 0 || queryTokens.every((token) => NON_PLACE_WORDS.has(token))) {
    return { candidates: [], hasStrongCandidate: false, reference: '', notAPlace: true, rule: null }
  }

  const normalizedQuery = normalize(text)
  const joinedQuery = queryTokens.join('')
  const queryDistinctWords = [...new Set(queryTokens.filter((token) => !TYPE_WORDS.has(token)))]
  const similarityOf = buildSimilarityLookup(index, queryTokens)

  const scored: ScoredPlace[] = []
  for (const indexed of index.places) {
    const scoredPlace = scorePlace(
      index,
      indexed,
      queryTokens,
      queryDistinctWords,
      joinedQuery,
      normalizedQuery,
      similarityOf
    )
    if (scoredPlace) scored.push(scoredPlace)
  }

  const strong = findStrongCandidate(scored, queryDistinctWords, similarityOf)
  if (strong) {
    return {
      candidates: [{ ...strong.scored.indexed.entry, score: 1 }],
      hasStrongCandidate: true,
      reference: extractReference(strong.scored, queryTokens, similarityOf),
      notAPlace: false,
      rule: strong.rule,
    }
  }

  return {
    candidates: rankCandidates(scored),
    hasStrongCandidate: false,
    reference: '',
    notAPlace: false,
    rule: null,
  }
}
