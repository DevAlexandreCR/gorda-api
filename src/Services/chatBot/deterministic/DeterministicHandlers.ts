import Session from '../../../Models/Session'
import ServiceRepository from '../../../Repositories/ServiceRepository'
import MessageHelper from '../../../Helpers/MessageHelper'
import * as Messages from '../Messages'
import { MessagesEnum } from '../MessagesEnum'
import { WpMessage } from '../../../Types/WpMessage'
import { MessageTypes } from '../../whatsapp/constants/MessageTypes'
import { ChatBotMessage } from '../../../Types/ChatBotMessage'
import { Store } from '../../store/Store'
import dayjs from 'dayjs'
import { interactiveReplyId } from '../../whatsapp/interactive/interactiveReplyId'

// Same injection pattern as ServiceBooking.bookService (task 2.6): callers
// pass their own turn-gated outbound send path, so this module stays
// decoupled from ResponseContract/TurnSupport and is reusable by the
// dispatcher (task 3.1) and the agent executor (task 2.7).
export type SendMessage = (message: ChatBotMessage) => Promise<void>

function interactiveButtonId(message: WpMessage): string {
  if (message.type === MessageTypes.INTERACTIVE) {
    const id = interactiveReplyId(message.interactiveReply)
    if (id) {
      return id.toUpperCase()
    }
  }
  return ''
}

export function isCancelMessage(message: WpMessage): boolean {
  return (
    interactiveButtonId(message) === 'CANCEL' ||
    message.msg.toLowerCase().includes(MessageHelper.CANCEL)
  )
}

// Button-only, unlike isCancelMessage above: the dispatcher (task 3.1) needs to
// tell the CANCEL button apart from the "cancelar" keyword on chatBot lines,
// where free text always goes to the agent (its own cancel_service action)
// while only the button short-circuits deterministically (design D5/spec
// "Silence rules by status and line settings").
export function isCancelButton(message: WpMessage): boolean {
  return interactiveButtonId(message) === 'CANCEL'
}

export function isInsistMessage(message: WpMessage): boolean {
  return interactiveButtonId(message) === 'INSIST'
}

/**
 * Cancels a service and, when a session is given, completes it (ported from
 * `RequestingService`/`ServiceInProgress`). Reused by
 * `handleRequestingServiceMessage`, `handleInTripMessage`, the chatBot-line
 * CANCEL button short-circuit (task 3.1) and the agent executor's
 * `cancel_service` action (task 2.7). Sends nothing itself: the CANCELED
 * catalog message is delivered by `WhatsAppClient.serviceChanged`'s RTDB
 * listener once the status write lands, same event-driven role as today
 * (design D7/D13) — `sendMessage` is accepted only to keep this function's
 * shape symmetric with `insistService` for task 7.4's session-less dispatch
 * step, which resolves a service id and calls both the same way.
 *
 * Fix F4: `ServiceRepository.cancelIfActive` only commits when the service's
 * live status is still `pending` or `in_progress`, so a turn in flight when the
 * service already reached a terminal status (e.g. `terminated`) can never
 * overwrite it with `canceled`. The session is completed only when the
 * conditional update actually committed.
 *
 * Fix (validator finding L2): returns whether the cancellation actually
 * committed, so callers that key other turn-ending behavior off this (e.g.
 * `AgentExecutor`'s `sessionEnded`) don't act as if the service was canceled
 * when `cancelIfActive` silently no-opped.
 */
export async function cancelService(
  serviceId: string | null,
  session?: Session,
  sendMessage?: SendMessage
): Promise<boolean> {
  if (!serviceId) return false
  const canceled = await ServiceRepository.cancelIfActive(serviceId)
  if (canceled && session) {
    await session.setStatus(Session.STATUS_COMPLETED)
  }
  return canceled
}

/**
 * Re-queues the active service (bumps `created_at`, clears the pending
 * `ASK_FOR_CANCEL` timeout) and sends the `INSISTING` catalog message
 * directly (ported from `RequestingService.restartService`). Reused by
 * `handleRequestingServiceMessage`, the chatBot-line INSIST button
 * short-circuit and the agent executor's `insist_service` action.
 * `session` is optional (design D9/D13): session-less callers (task 7.4)
 * still get the `INSISTING` send, just without the timeout-clearing step,
 * which needs the session's `wp_client_id`/`chat_id`.
 *
 * Fix (validator finding L1): `ServiceRepository.requeueIfPending` only commits
 * the bumped `created_at` when the service's live status is still `pending` —
 * same conditional-transaction shape as `cancelIfActive` (fix F4). A queued
 * INSIST against a session whose bound `service_id` is stale (the service
 * already reached a terminal status — e.g. a COMPLETED/SUPPORT session's old
 * service — while the turn was in flight) can no longer bump that service's
 * `created_at` or get an `INSISTING` send out of it: the timeout-clearing
 * step and the send both only run once the requeue actually committed, so a
 * non-pending (or missing) service is treated exactly like "no active
 * service" — nothing happens, and the caller's own fallback (e.g.
 * `ServiceActionExecutor`'s re-book-ticket path) is what gets a chance next.
 */
export async function insistService(
  serviceId: string | null,
  session?: Session,
  sendMessage?: SendMessage
): Promise<boolean> {
  if (!serviceId) return false

  const requeued = await ServiceRepository.requeueIfPending(serviceId, dayjs().unix())
  if (!requeued) return false

  if (session) {
    const whatsappClient = Store.getInstance().getWhatsAppClient(session.wp_client_id)
    if (whatsappClient) {
      whatsappClient.cancelTimeout(serviceId, session.chat_id)
    }
  }
  if (sendMessage) {
    await sendMessage(Messages.getSingleMessage(MessagesEnum.INSISTING))
  }

  return true
}

/**
 * Sends the ask-for-cancel-while-searching catalog message. Exposed as its
 * own function (not folded into `handleRequestingServiceMessage`) because
 * only `assistant` lines send it — on `chatBot` lines the agent handles free
 * text in `REQUESTING_SERVICE` (design D5/D7), so the dispatcher must never
 * call this for a `chatBot` line.
 */
export async function askForCancelWhileFindDriver(sendMessage: SendMessage): Promise<void> {
  await sendMessage(Messages.getSingleMessage(MessagesEnum.ASK_FOR_CANCEL_WHILE_FIND_DRIVER))
}

// Design D10 / spec "Optional note after creation": a question mark (either
// script) anywhere in the text marks it as a question, same signal
// `ServiceActionClassifier.isAmbiguousCancelText` uses.
const QUESTION_PATTERN = /[?¿]/

// Fix F8: the spec's own list of short declines to the optional-requirement
// prompt, matched as a WHOLE message (not a substring) after normalization —
// case, accents and punctuation are already stripped by MessageHelper.normalize;
// internal whitespace is additionally collapsed below, since this set's multi-word
// entries ("no gracias", "asi esta bien gracias") must match regardless of extra
// spacing. Deliberately a literal allow-list, not fuzzy: this flow has no model to
// interpret a less literal decline. The "No" requirement-button id folds into this
// the same way any other button label does — its `msg` is the id/title text itself.
const DECLINING_ANSWERS = new Set(
  [
    'no',
    'ninguna',
    'ninguno',
    'nada',
    'no gracias',
    'no nada',
    'asi esta bien',
    'asi esta bien gracias',
    'no ninguna',
    'no ninguno',
  ].map((term) => MessageHelper.normalize(term))
)

function collapseWhitespace(text: string): string {
  return text.replace(/\s+/g, ' ').trim()
}

function isDecliningAnswer(text: string): boolean {
  return DECLINING_ANSWERS.has(collapseWhitespace(MessageHelper.normalize(text)))
}

/**
 * Full `REQUESTING_SERVICE` deterministic turn for `assistant` lines (ported
 * from the deleted `RequestingService` strategy, design D5/D6, reworked for
 * design D10/task 8.2). Cancel and insist no longer need handling here: the
 * dispatcher's service-action step (design D9, task 7.4) already runs ahead
 * of this flow and short-circuits every CANCEL/INSIST/CONFIRM_CANCEL turn —
 * a session reaches `REQUESTING_SERVICE` only after its service exists
 * (`ServiceBooking.bookService`), so that pre-dispatch step always has a
 * bound service id to act on and this function never sees one of those
 * actions. What is left: a second pin is ignored (design D10 — nothing to
 * rebook mid-search); a declining answer to the optional requirement prompt
 * ends the exchange silently; courtesy chatter also gets no reply; any other
 * non-question text or requirement-button reply is a note, appended to the
 * service comment (design D6's bounds apply — past them, `appendComment`
 * reports `committed: false` and the note is silently dropped) and, fix F8,
 * NEVER gets a reply either way, committed or not; only a genuine question
 * (not a note, not courtesy, not a decline) gets the
 * ask-for-cancel-while-searching message, when enabled. `chatBot` lines never
 * call this: the agent handles `REQUESTING_SERVICE` free text itself.
 */
export async function handleRequestingServiceMessage(
  session: Session,
  message: WpMessage,
  sendMessage: SendMessage
): Promise<void> {
  if (message.type === MessageTypes.LOCATION) {
    return
  }

  if (isDecliningAnswer(message.msg)) {
    return
  }

  if (MessageHelper.isCourtesyMessage(message.msg)) {
    return
  }

  if (!QUESTION_PATTERN.test(message.msg)) {
    if (session.service_id) {
      await ServiceRepository.appendComment(session.service_id, message.msg.trim())
    }
    return
  }

  await askForCancelWhileFindDriver(sendMessage)
}

/**
 * `SERVICE_IN_PROGRESS` deterministic turn (ported from the deleted
 * `ServiceInProgress` strategy): cancels on "cancelar"/`CANCEL`, stays silent
 * otherwise. Used for `assistant` lines always, and for `chatBot` lines with
 * `agentInTrip` disabled (design D5's `InTripCancelOnly`).
 */
export async function handleInTripMessage(session: Session, message: WpMessage): Promise<void> {
  if (isCancelMessage(message)) {
    await cancelService(session.service_id, session)
  }
}
