// Per-session JSON state document (design D4/D6). Replaces the fine-grained
// legacy statuses: what is still missing from a booking lives here instead of
// in the status enum. Persisted on every executor write, loaded with the
// session on boot, and cleared to {} when the session leaves BOOKING.
export type SessionStatePlaceCandidate = {
  id: string
  name: string
}

export type SessionStatePendingPin = {
  lat: number
  lng: number
}

export interface SessionState {
  // Comment captured for the booking, before create_service.
  comment: string | null
  // Candidates offered by search_place but not yet chosen; ids stay valid for
  // set_place across turns (chatbot-session-state spec, "Candidates survive a turn").
  pending_candidates: SessionStatePlaceCandidate[]
  // GPS coordinates awaiting a reference name from the customer. Design D4
  // drops this from the agent flow (task 5.1: no more `set_place_from_location`,
  // no `hasPendingPin`/`pending_pin_awaiting_reference`); it survives here only
  // because the deterministic assistant-line flow (`LocationAssistantFlow`)
  // still genuinely depends on it for its current wait-for-reference step —
  // task 8.1 removes that step (and this field) when it reworks that flow. A
  // state document persisted with this field before task 8.1 still loads; once
  // the field is gone, an old document that still carries it loads with the
  // extra key simply ignored.
  pending_pin: SessionStatePendingPin | null
  // What the deterministic location-assistant flow (design D6) is waiting on next.
  awaiting: 'name' | 'reference' | 'comment' | null
}

export const EMPTY_SESSION_STATE: SessionState = {
  comment: null,
  pending_candidates: [],
  pending_pin: null,
  awaiting: null,
}
