// Per-session JSON state document (design D4/D6). Replaces the fine-grained
// legacy statuses: what is still missing from a booking lives here instead of
// in the status enum. Persisted on every executor write, loaded with the
// session on boot, and cleared to {} when the session leaves BOOKING.
//
// `pending_pin` and `awaiting` are gone (design D4/D10, task 8.1): the agent
// never stored a pin waiting for a reference, and the deterministic
// assistant-line flow (`LocationAssistantFlow`) no longer waits for a name,
// a reference or a comment either — it resolves the pin and books at once. A
// state document persisted before this change may still carry either field;
// it loads normally and the extra keys are simply ignored (chatbot-session-state
// spec, "Session persisted with a pending pin").
export type SessionStatePlaceCandidate = {
  id: string
  name: string
}

export interface SessionState {
  // Comment captured for the booking, before create_service.
  comment: string | null
  // Candidates offered by search_place but not yet chosen; ids stay valid for
  // set_place across turns (chatbot-session-state spec, "Candidates survive a turn").
  pending_candidates: SessionStatePlaceCandidate[]
}

export const EMPTY_SESSION_STATE: SessionState = {
  comment: null,
  pending_candidates: [],
}
