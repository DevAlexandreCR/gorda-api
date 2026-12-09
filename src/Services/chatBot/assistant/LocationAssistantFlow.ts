import Session from '../../../Models/Session'
import { Store } from '../../store/Store'
import * as Messages from '../Messages'
import { MessagesEnum } from '../MessagesEnum'
import { bookService } from '../ServiceBooking'
import { sendGatedMessage } from '../TurnSupport'
import { ensureClient } from '../ClientResolution'
import PinPlaceResolver from '../../places/PinPlaceResolver'
import {
  handleInTripMessage,
  handleRequestingServiceMessage,
} from '../deterministic/DeterministicHandlers'
import { WpMessage } from '../../../Types/WpMessage'
import { MessageTypes } from '../../whatsapp/constants/MessageTypes'
import { ChatBotMessage } from '../../../Types/ChatBotMessage'

// Deterministic, no-AI booking flow for `assistant` lines (design D10, spec
// chatbot-assistant-location-flow): a location message runs the coverage
// check, resolves the pin to a bookable place (PinPlaceResolver, design D3),
// silently resolves the client (ensureClient, design D2) and books the
// service immediately — no waiting for a name, a reference or a comment.
// Zero model calls: this file has no dependency on the agent runtime module
// (context builder, OpenAI client, tools, validator, executor) at all.
//
// Session creation on the first location message for an `assistant` line
// with no active session is the dispatcher's job (task 3.1, spec "Location
// starts the flow") — this module only runs turns for a session that already
// exists.

function send(session: Session, message: ChatBotMessage): Promise<void> {
  return sendGatedMessage(session, message)
}

/**
 * Coverage check duplicated minimally from ResponseContract.findContainingPolygon
 * (design D3 precedent, also duplicated in AgentExecutor.resolveCoverageCity):
 * single-city deployment today, hardcoded to 'popayan'. Kept local so this module
 * carries no dependency on ResponseContract, which task 3.4 deletes.
 */
function resolveCoverageCity() {
  return Store.getInstance().findCityById('popayan') ?? null
}

/**
 * Resolves the pin into a bookable place, resolves the client silently and
 * books the service at once (design D10): no reference, name or comment wait.
 * The requesting-service catalog message is sent as an optional prompt for a
 * special requirement once the service exists — `sendGatedMessage` already
 * no-ops when it is disabled.
 */
async function handleLocationMessage(session: Session, message: WpMessage): Promise<void> {
  const location = message.location
  if (!location) return

  const city = resolveCoverageCity()
  if (!city) {
    await send(session, Messages.getSingleMessage(MessagesEnum.NON_COVERED_AREA))
    await session.setStatus(Session.STATUS_COMPLETED)
    return
  }

  const place = await PinPlaceResolver.resolve(location, city.id)
  const client = await ensureClient(session)

  await session.setPlace(place)
  await bookService(session, {
    place,
    client,
    sendMessage: (m) => send(session, m),
  })

  // bookService moves the session to REQUESTING_SERVICE on success and leaves
  // it in BOOKING (after sending ERROR_CREATING_SERVICE itself) on failure —
  // the prompt is only for a service that now exists.
  if (session.status === Session.STATUS_REQUESTING_SERVICE) {
    await send(session, Messages.requestingService(place.name))
  }
}

/**
 * A `BOOKING`-status assistant session only exists before any pickup is
 * known, so the only message that advances it is the location itself; any
 * other text arriving first has nothing to act on (spec: "should not happen
 * for assistant lines since sessions start on a location").
 */
async function handleBooking(session: Session, message: WpMessage): Promise<void> {
  if (message.type === MessageTypes.LOCATION && message.location) {
    await handleLocationMessage(session, message)
  }
}

/**
 * Runs one deterministic turn of the assistant-line booking flow (design D10).
 * The dispatcher (task 3.1) calls this for every `assistant`-line turn while the
 * session is in BOOKING, REQUESTING_SERVICE or SERVICE_IN_PROGRESS; SUPPORT/
 * COMPLETED sessions are no-ops handled upstream, before dispatch reaches here.
 */
export async function runLocationAssistantTurn(
  session: Session,
  message: WpMessage
): Promise<void> {
  switch (session.status) {
    case Session.STATUS_BOOKING:
      await handleBooking(session, message)
      return
    case Session.STATUS_REQUESTING_SERVICE:
      await handleRequestingServiceMessage(session, message, (m) => send(session, m))
      return
    case Session.STATUS_SERVICE_IN_PROGRESS:
      await handleInTripMessage(session, message)
      return
    default:
      return
  }
}
