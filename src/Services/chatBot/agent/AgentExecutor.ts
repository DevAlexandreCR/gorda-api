import Session from '../../../Models/Session'
import Container from '../../../Container/Container'
import MessageHelper from '../../../Helpers/MessageHelper'
import ServiceRepository from '../../../Repositories/ServiceRepository'
import { Store } from '../../store/Store'
import { WpMessage } from '../../../Types/WpMessage'
import { PlaceInterface } from '../../../Interfaces/PlaceInterface'
import { SessionStatePlaceCandidate } from '../../../Types/SessionState'
import { bookService } from '../ServiceBooking'
import { ensureClient } from '../ClientResolution'
import { cancelService, insistService, SendMessage } from '../deterministic/DeterministicHandlers'
import { AgentAction, AgentActionType } from './AgentPrompt'

// Action vocabulary and deterministic validation / Service creation turn sends the
// catalog confirmation only / Support escalation (chatbot-agent-conversation spec) —
// design D1/D3, tasks 2.7/5.2. AgentValidator (task 2.5) has already accepted every
// action passed in `acceptedActions`: this module applies them, in order, through the
// existing repositories/helpers, then books automatically (design D1, task 5.2) once
// every accepted action has run. GPS pin handling (design D3/D4, task 5.1/5.3) no
// longer runs through the agent at all: `set_place_from_location` and the pending-pin
// coverage check used to live here and are gone. A pin-plus-text turn that reaches the
// agent today already has its place pre-set by TurnDispatcher.handleBookingPin (task
// 5.3, PinBooking.resolvePinPlace) before this module ever runs — autoBookIfReady below
// just sees a confirmed session.place like any other turn, with no dedicated action.

export interface AgentExecutorContext {
  // Turn-gated outbound send injected by AgentTurn (task 2.8) — the same function
  // ResponseContract.sendMessage/TurnSupport wraps, reused unchanged here (design D3:
  // "All sends go through the existing sendMessage path").
  sendMessage: SendMessage
  // The current merged unprocessed message for this turn — source, via
  // session.chat, of the WhatsApp contact/pushname for set_client_name.
  currentMessage: WpMessage
  // The pool of place candidates AgentValidator accepted `set_place` ids against this
  // turn (ToolCallLedger.candidates unioned with session.state.pending_candidates from
  // earlier turns). PlaceRepository.findById(id) is still the canonical source of the
  // full PlaceInterface (lat/lng/cityId) ServiceBooking needs; this pool is consulted
  // only as a name fallback for the error log on the defensive, should-be-unreachable
  // path where that load comes back empty for an id the validator already accepted.
  placeCandidates: SessionStatePlaceCandidate[]
}

export interface ExecutionResult {
  // AgentActionType values that actually took effect, in the order applied.
  // `set_place` is omitted here when its apply function degraded defensively without
  // setting a place, so consumers (AgentTurn's candidate-list gate, the agent_turn log)
  // see what really happened — not merely what AgentValidator accepted.
  executed: AgentActionType[]
  // Set when the turn's reply must not reach the customer — today only the
  // automatic-booking path below sets this (design D1): AgentTurn discards the
  // agent's reply text and lets the SERVICE_CREATED catalog message speak for the
  // turn instead.
  suppressReply: boolean
  // Set when `escalate_support` executed — AgentTurn still sends the agent's reply for
  // this turn (spec: "Support escalation and failure fallback": "the backend SHALL
  // send the agent's reply, move the session to SUPPORT"), and the automatic-booking
  // check below skips booking entirely for this turn.
  escalated?: boolean
  // Set when the automatic-booking check (design D1, task 5.2) actually booked a
  // service this turn — logged on the `agent_turn` line as `autoBooked: true`
  // (AgentTurn). True whether or not the model's output contained `create_service`.
  autoBooked?: boolean
  // Set when `cancel_service` executed this turn (design D8, task 5.6): the
  // session moved to COMPLETED mid-turn. AgentTurn skips every further gated
  // send once this is set, logs it on the `agent_turn` line, and otherwise
  // returns normally so Session.processMessage marks the inbound batch
  // processed — the `CANCELED` catalog message, not the agent's own reply,
  // is the only confirmation the customer gets (design D13).
  sessionEnded?: boolean
}

async function applySetClientName(session: Session, name: string): Promise<void> {
  // Same contact shape AskingForName/Created build today: the WhatsApp contact
  // fetched off the chat, pushname overridden with the agent-provided (normalized)
  // name, then cached through Store.createClient so the automatic-booking check
  // below (ensureClient) sees it via Store.findClientById instead of creating a
  // second, placeholder-named client.
  const contact = await session.chat.getContact()
  contact.pushname = MessageHelper.normalizeName(name)
  await Store.getInstance().createClient(contact)
}

// Returns whether the place was actually set on the session, so
// executeAgentActions can report `executed` truthfully (only what took effect, not
// merely what was attempted) — callers gate customer-facing behavior on that (e.g.
// AgentTurn's candidate-list fallback).
async function applySetPlace(
  session: Session,
  placeId: string,
  ctx: AgentExecutorContext
): Promise<boolean> {
  let place: PlaceInterface | null = null
  try {
    place = await Container.getPlaceRepository().findById(placeId)
  } catch (error) {
    console.error(
      'AgentExecutor: failed to load place by id',
      session.id,
      placeId,
      (error as Error).message
    )
  }

  if (!place) {
    // Should be unreachable: AgentValidator only accepts ids returned by search_place
    // this turn or stored as a pending candidate. Degrade defensively (skip the
    // action) rather than throwing and losing the rest of the turn's actions.
    const fallbackName = ctx.placeCandidates.find((candidate) => candidate.id === placeId)?.name
    console.error('AgentExecutor: set_place id not found in repository', session.id, placeId, {
      fallbackName,
    })
    return false
  }

  await session.setPlace(place)
  await session.setState({ pending_candidates: [] })
  return true
}

/**
 * The backend books; the model only proposes (design D1, task 5.2). Once every
 * accepted action for this turn has run, book automatically whenever the turn
 * leaves a confirmed place with no service yet and no support escalation —
 * whether or not the model's output contained `create_service` (that action is
 * now a no-op hint, handled inline in the switch below). `ensureClient` (design
 * D2) creates the client silently from the WhatsApp contact first when none
 * exists yet, so an unnamed first-time customer is never asked for a name
 * before booking. Guarding on `session.service_id` (set only once `bookService`
 * succeeds) is what keeps this single even when the model also emits
 * `create_service`: that action does nothing on its own, so there is exactly
 * one write path for a given turn.
 */
async function autoBookIfReady(
  session: Session,
  ctx: AgentExecutorContext,
  escalated: boolean
): Promise<boolean> {
  if (escalated) return false
  if (!session.place) return false
  if (session.service_id) return false

  const client = await ensureClient(session)
  await bookService(session, {
    place: session.place,
    client,
    comment: session.state.comment,
    sendMessage: ctx.sendMessage,
  })
  return true
}

/**
 * Applies AgentValidator's accepted actions, in order, through the existing
 * repositories and deterministic helpers (design D3, task 2.7), then books
 * automatically when the turn is ready (design D1, task 5.2). Every action always
 * runs to completion even if a previous one degraded defensively.
 */
export async function executeAgentActions(
  session: Session,
  acceptedActions: AgentAction[],
  ctx: AgentExecutorContext
): Promise<ExecutionResult> {
  const executed: AgentActionType[] = []
  let suppressReply = false
  let escalated = false
  let sessionEnded = false

  for (const action of acceptedActions) {
    switch (action.type) {
      case 'set_client_name':
        await applySetClientName(session, action.name)
        executed.push(action.type)
        break

      case 'set_place': {
        const applied = await applySetPlace(session, action.placeId, ctx)
        if (applied) {
          executed.push(action.type)
        }
        break
      }

      case 'set_comment':
        await session.setState({ comment: action.text })
        executed.push(action.type)
        break

      case 'create_service':
        // No-op hint (design D1, task 5.2): the backend books automatically
        // below once every action has run, with or without this action
        // present, so the model's output can never itself trigger a write.
        executed.push(action.type)
        break

      case 'add_service_note': {
        // AgentValidator (design D6) already requires an active service before
        // accepting this action, so session.service_id is set here. Only
        // report it as executed when the note actually landed (design D6/D10,
        // ServiceRepository.appendComment): once the bound (three notes, 240
        // characters) is reached, appendComment aborts its transaction and
        // returns false, and the note is silently dropped for this turn.
        const appended = await ServiceRepository.appendComment(
          session.service_id as string,
          action.text
        )
        if (appended) {
          executed.push(action.type)
        }
        break
      }

      case 'cancel_service': {
        // Design D8: cancel/insist turns speak only through the catalog
        // (CANCELED/INSISTING, design D13) — the model's own reply for this
        // turn must never be sent, so this action always suppresses it.
        // cancelService completes the session (session.setStatus(COMPLETED)
        // above), which is exactly the condition that used to make the reply
        // send downstream throw DiscardedTurnError('completed'); sessionEnded
        // tells AgentTurn to skip that send instead of attempting it.
        //
        // Fix (validator finding L2): cancelService now reports whether
        // cancelIfActive actually committed. sessionEnded is only set when it
        // did — session.setStatus(COMPLETED) only runs on a commit too, so
        // this keeps sessionEnded in sync with whether the session was
        // actually completed, instead of claiming it unconditionally.
        const canceled = await cancelService(session.service_id, session)
        executed.push(action.type)
        suppressReply = true
        if (canceled) sessionEnded = true
        break
      }

      case 'insist_service':
        // Design D8: same reply suppression as cancel_service — INSISTING is
        // the only confirmation, sent by insistService itself via
        // ctx.sendMessage above. The session stays active, so no sessionEnded.
        await insistService(session.service_id, session, ctx.sendMessage)
        executed.push(action.type)
        suppressReply = true
        break

      case 'escalate_support':
        await session.setStatus(Session.STATUS_SUPPORT)
        executed.push(action.type)
        escalated = true
        break
    }
  }

  const autoBooked = await autoBookIfReady(session, ctx, escalated)
  if (autoBooked) suppressReply = true

  return {
    executed,
    suppressReply,
    ...(escalated ? { escalated: true } : {}),
    ...(autoBooked ? { autoBooked: true } : {}),
    ...(sessionEnded ? { sessionEnded: true } : {}),
  }
}
