import Session from '../../../Models/Session'
import Service from '../../../Models/Service'
import ServiceRepository from '../../../Repositories/ServiceRepository'
import MessageHelper from '../../../Helpers/MessageHelper'
import * as Messages from '../Messages'
import { MessagesEnum } from '../MessagesEnum'
import { WpMessage } from '../../../Types/WpMessage'
import { MessageTypes } from '../../whatsapp/constants/MessageTypes'
import { ChatBotMessage } from '../../../Types/ChatBotMessage'
import { Store } from '../../store/Store'
import dayjs from 'dayjs'
import Database from '../../firebase/Database'
import { interactiveReplyId } from '../../whatsapp/interactive/interactiveReplyId'

// Same injection pattern as ServiceBooking.bookService (task 2.6): callers
// pass their own turn-gated outbound send path, so this module stays
// decoupled from ResponseContract/TurnSupport and is reusable by the
// dispatcher (task 3.1) and the agent executor (task 2.7).
export type SendMessage = (message: ChatBotMessage) => Promise<void>

async function loadServiceById(serviceId: string | null): Promise<Service | null> {
  if (!serviceId) return null
  const record = await ServiceRepository.findServiceById(serviceId)
  const service = new Service()
  Object.assign(service, record)
  return service
}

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
 */
export async function cancelService(
  serviceId: string | null,
  session?: Session,
  sendMessage?: SendMessage
): Promise<void> {
  if (!serviceId) return
  const canceled = await ServiceRepository.cancelIfActive(serviceId)
  if (canceled && session) {
    await session.setStatus(Session.STATUS_COMPLETED)
  }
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
 */
export async function insistService(
  serviceId: string | null,
  session?: Session,
  sendMessage?: SendMessage
): Promise<void> {
  const service = await loadServiceById(serviceId)
  if (service?.id) {
    const newCreatedAt = dayjs().unix()
    service.created_at = newCreatedAt
    await Database.dbServices().child(service.id).update({ created_at: newCreatedAt })

    if (session) {
      const whatsappClient = Store.getInstance().getWhatsAppClient(session.wp_client_id)
      if (whatsappClient) {
        whatsappClient.cancelTimeout(service.id, session.chat_id)
      }
    }
  }
  if (sendMessage) {
    await sendMessage(Messages.getSingleMessage(MessagesEnum.INSISTING))
  }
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

// The design's own examples ("no", "ninguna") for a declining answer to the
// optional-requirement prompt — a literal, normalized match, deliberately not
// fuzzy: this flow has no model to interpret a less literal decline.
const DECLINING_ANSWERS = new Set(['no', 'ninguna'].map((term) => MessageHelper.normalize(term)))

function isDecliningAnswer(text: string): boolean {
  return DECLINING_ANSWERS.has(MessageHelper.normalize(text))
}

// A text or requirement-button reply is worth keeping as a service note
// (design D6/D10) unless it is a question or pure courtesy chatter — the
// declining-answer case is handled on its own branch below, since it also
// suppresses the reply.
function isNoteWorthy(text: string): boolean {
  return !QUESTION_PATTERN.test(text) && !MessageHelper.isCourtesyMessage(text)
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
 * rebook mid-search); a declining answer ("no", "ninguna") to the optional
 * requirement prompt ends the exchange silently; any other non-question,
 * non-courtesy text or requirement-button reply is appended to the service
 * comment (design D6's bounds apply, silently dropped past them); and the
 * ask-for-cancel-while-searching message is sent when enabled, same as
 * before. `chatBot` lines never call this: the agent handles `REQUESTING_SERVICE`
 * free text itself.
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

  if (isNoteWorthy(message.msg) && session.service_id) {
    await ServiceRepository.appendComment(session.service_id, message.msg.trim())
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
