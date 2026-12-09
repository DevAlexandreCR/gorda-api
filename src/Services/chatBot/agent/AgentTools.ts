import Session from '../../../Models/Session'
import { SessionStatePlaceCandidate } from '../../../Types/SessionState'
import { Store } from '../../store/Store'
import { FunctionToolDefinition } from './OpenAIResponsesClient'
import { AgentSessionStatus } from './AgentContextBuilder'

// Bounded place-search tool calling (chatbot-agent-conversation spec,
// "Bounded place-search tool calling"): the agent's only tool, capped by
// AGENT_MAX_TOOL_CALLS at the AgentTurn level (task 2.8), not here.
export const SEARCH_PLACE_MAX_CANDIDATES = 5

export interface AgentToolCandidate {
  id: string
  name: string
  score: number
}

export interface SearchPlaceToolResult {
  candidates: AgentToolCandidate[]
  hasStrongCandidate: boolean
  reference: string
  notAPlace: boolean
}

// Strict `{query: string}` schema (design D2: every function tool is strict,
// closed-object parameters).
export const searchPlaceTool: FunctionToolDefinition = {
  type: 'function',
  name: 'search_place',
  description:
    "Searches the place catalog for a pickup location matching the customer's text. " +
    'Returns up to 5 candidates (id, name, score) and hasStrongCandidate, the verdict ' +
    'for whether the top result can be set without asking the customer to confirm. ' +
    "For a strong candidate, reference carries the customer's words left over after the " +
    'place name (store it as the comment). notAPlace is true when the text named no place ' +
    'at all (a greeting or a ride-request word) — ask for the neighborhood or a location instead ' +
    'of offering candidates. ' +
    'Never call this when the current message carries a GPS location.',
  strict: true,
  parameters: {
    type: 'object',
    additionalProperties: false,
    required: ['query'],
    properties: {
      query: {
        type: 'string',
        description: 'The place text as written or paraphrased by the customer.',
      },
    },
  },
}

/**
 * Per-turn accumulator of place candidates offered by search_place. A single
 * instance must be threaded through every search_place call within one
 * AgentTurn (task 2.8) so a candidate offered by an earlier call in the turn
 * stays valid for `set_place` even after a later call's results are
 * persisted (AgentValidator's place-id provenance check, task 2.5, accepts an
 * id returned by search_place "in this turn" — not just by the last call).
 */
export class ToolCallLedger {
  private readonly offeredById = new Map<string, SessionStatePlaceCandidate>()

  record(candidates: SessionStatePlaceCandidate[]): void {
    for (const candidate of candidates) {
      this.offeredById.set(candidate.id, candidate)
    }
  }

  has(id: string): boolean {
    return this.offeredById.has(id)
  }

  get ids(): string[] {
    return Array.from(this.offeredById.keys())
  }

  get candidates(): SessionStatePlaceCandidate[] {
    return Array.from(this.offeredById.values())
  }
}

interface PlaceSearchResult {
  candidates: Array<{ id: string; name: string; score: number }>
  hasStrongCandidate: boolean
  reference: string
  notAPlace: boolean
}

/**
 * The matcher's own ranking weight (design D5), normalized to the strongest
 * candidate in the result — 1 for a strong candidate, otherwise how well
 * each one matched relative to the top one.
 */
function buildCandidates(searchResult: PlaceSearchResult): AgentToolCandidate[] {
  return searchResult.candidates
    .slice(0, SEARCH_PLACE_MAX_CANDIDATES)
    .map(({ id, name, score }) => ({ id, name, score: score ?? 0 }))
}

/**
 * Executes the search_place tool call over the existing place search
 * (Store.findPlacesWithSuggestions, now backed by the in-memory
 * `PlaceMatcher` catalog — design D5, task 2.3) and persists the candidates
 * offered so far this turn as pending on the session (chatbot-place-resolution
 * spec, "Ambiguous results keep confirmation flow"). `ledger` must be the
 * same instance across every search_place call in this turn so ids from
 * earlier calls are not dropped when a later call's candidates are
 * persisted.
 */
export async function executeSearchPlace(
  session: Session,
  query: string,
  ledger: ToolCallLedger
): Promise<SearchPlaceToolResult> {
  const searchResult = await Store.getInstance().findPlacesWithSuggestions(query)
  const candidates = buildCandidates(searchResult)

  ledger.record(candidates.map(({ id, name }) => ({ id, name })))
  await session.setState({ pending_candidates: ledger.candidates })

  return {
    candidates,
    hasStrongCandidate: searchResult.hasStrongCandidate,
    reference: searchResult.reference,
    notAPlace: searchResult.notAPlace,
  }
}

/**
 * The tools offered to the model this turn (design D6, "After booking the
 * agent cannot book"). The spec requires the tool be withheld entirely (not
 * merely discouraged in the prompt), both once a service exists — status is
 * BOOKING only while none has been created yet — and when the merged turn
 * carries a GPS location, since the place then comes from the pin either way.
 */
export function toolsForTurn(
  status: AgentSessionStatus,
  currentMessageHasLocation: boolean
): FunctionToolDefinition[] {
  if (status !== 'BOOKING') return []
  return currentMessageHasLocation ? [] : [searchPlaceTool]
}
