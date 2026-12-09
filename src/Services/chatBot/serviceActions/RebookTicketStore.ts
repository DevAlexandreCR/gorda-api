import { PlaceInterface } from '../../../Interfaces/PlaceInterface'

// Design D13 ("Re-booking after expiry"), task 7.5: in-memory re-book tickets
// CancelPendingServicesJob leaves behind for each service it expires, keyed by
// line and client, so a later INSIST tap with no active service can recreate
// it without asking anything again. 30 minutes matches the spec's "within the
// previous 30 minutes" / "Too late" scenario. Lost on restart by design (D13's
// alternatives-considered: this only degrades to today's behavior).
const TICKET_TTL_MS = 30 * 60 * 1000

export interface RebookTicket {
  place: PlaceInterface
  comment: string | null
  name: string
  phone: string
}

interface StoredTicket extends RebookTicket {
  expiresAt: number
}

const tickets = new Map<string, StoredTicket>()

function ticketKey(wpClientId: string, clientId: string): string {
  return `${wpClientId}:${clientId}`
}

/**
 * Records a 30-minute re-book ticket for a service CancelPendingServicesJob
 * just expired (design D13, task 7.5). A second expiry for the same
 * line/client before the first ticket is consumed simply overwrites it, so
 * at most one ticket — the most recent expiry's — is ever live per client.
 */
export function recordRebookTicket(
  wpClientId: string,
  clientId: string,
  ticket: RebookTicket
): void {
  tickets.set(ticketKey(wpClientId, clientId), { ...ticket, expiresAt: Date.now() + TICKET_TTL_MS })
}

/**
 * Reads and deletes the ticket for this line/client in one synchronous map
 * operation, with no `await` between the lookup and the delete, so two
 * concurrent INSIST taps (spec "Double tap") can never both observe a live
 * ticket: whichever call runs second always finds the map already empty.
 * Returns `null` when there is no ticket at all, or one found past its
 * 30-minute window (spec "Too late") — expired tickets are still deleted on
 * read so they never linger.
 */
export function consumeRebookTicket(wpClientId: string, clientId: string): RebookTicket | null {
  const key = ticketKey(wpClientId, clientId)
  const ticket = tickets.get(key)
  if (!ticket) return null

  tickets.delete(key)
  if (Date.now() > ticket.expiresAt) return null

  const { expiresAt: _expiresAt, ...rest } = ticket
  return rest
}

/**
 * Drops a still-live ticket for this line/client, with no effect when there is
 * none (fix for finding F2). A ticket only ever stands for the expired service
 * that was this client's *last* service on the line — the spec's "Customer had
 * canceled" scenario forbids re-creating anything else. Once any new service is
 * created for this line/client, that invariant is gone even if the new service
 * later gets canceled, so every service-creation path calls this: the shared
 * booking core (`ServiceBooking.bookService`, covering agent auto-booking, pin
 * booking and the assistant flow) and `WhatsAppClient.onNewService` (covering an
 * operator/admin-created service, observed through the same RTDB notification
 * that announces `SERVICE_CREATED`). `rebookExpiredService` itself needs no
 * call here — consuming the ticket already deletes it.
 */
export function invalidateRebookTicket(wpClientId: string, clientId: string): void {
  tickets.delete(ticketKey(wpClientId, clientId))
}
