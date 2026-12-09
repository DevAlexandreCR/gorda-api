import Session from '../../Models/Session'
import { Store } from '../store/Store'
import * as Messages from './Messages'
import { MessagesEnum } from './MessagesEnum'
import { ensureClient } from './ClientResolution'
import { bookService } from './ServiceBooking'
import PinPlaceResolver from '../places/PinPlaceResolver'
import { PlaceInterface } from '../../Interfaces/PlaceInterface'
import { WpLocation } from '../../Types/WpLocation'
import { SendMessage } from './deterministic/DeterministicHandlers'

/**
 * One pin resolver for both flows (design D3, task 5.3/8.1): coverage check,
 * `PinPlaceResolver`, `ensureClient`, booking — shared by the `chatBot` agent turn's
 * pin handling (`TurnDispatcher`, task 5.3) and the `assistant` flow
 * (`LocationAssistantFlow`, task 8.1), so a pin outside the covered city behaves
 * identically on either line.
 */

/**
 * Coverage check duplicated minimally from ResponseContract.findContainingPolygon
 * (design D3 precedent): single-city deployment today, hardcoded to 'popayan'. Kept
 * local so this module carries no dependency on ResponseContract, which task 3.4
 * deletes.
 */
function resolveCoverageCity() {
  return Store.getInstance().findCityById('popayan') ?? null
}

/**
 * Resolves a GPS pin into a bookable place after checking coverage (design D3): a
 * pin outside the covered city sends `NON_COVERED_AREA`, completes the session and
 * returns `null` without ever calling `PinPlaceResolver` — the single shared outcome
 * for "a pin outside coverage", regardless of which flow is calling.
 */
export async function resolvePinPlace(
  session: Session,
  location: WpLocation,
  sendMessage: SendMessage
): Promise<PlaceInterface | null> {
  const city = resolveCoverageCity()
  if (!city) {
    await sendMessage(Messages.getSingleMessage(MessagesEnum.NON_COVERED_AREA))
    await session.setStatus(Session.STATUS_COMPLETED)
    return null
  }

  return PinPlaceResolver.resolve(location, city.id)
}

/**
 * Resolves the pin and books the service immediately: coverage check →
 * `PinPlaceResolver` → `ensureClient` → `session.setPlace` → the shared
 * `bookService` (design D3). Returns the resolved place, or `null` when the pin
 * fell outside coverage (already handled by `resolvePinPlace`, nothing left to do).
 */
export async function bookPin(
  session: Session,
  location: WpLocation,
  sendMessage: SendMessage
): Promise<PlaceInterface | null> {
  const place = await resolvePinPlace(session, location, sendMessage)
  if (!place) return null

  const client = await ensureClient(session)
  await session.setPlace(place)
  await bookService(session, { place, client, sendMessage })
  return place
}
