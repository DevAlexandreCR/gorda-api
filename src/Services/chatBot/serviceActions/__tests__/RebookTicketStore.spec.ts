import {
  recordRebookTicket,
  consumeRebookTicket,
  invalidateRebookTicket,
} from '../RebookTicketStore'
import { PlaceInterface } from '../../../../Interfaces/PlaceInterface'

const place: PlaceInterface = {
  id: 'place-1',
  name: 'Centro',
  lat: 2.44,
  lng: -76.6,
  location: null,
  cityId: 'popayan',
}

function buildTicket() {
  return { place, comment: 'Al lado del banco', name: 'Juan', phone: '573001234567' }
}

// Design D13 ("Re-booking after expiry"), task 7.5.
describe('RebookTicketStore (design D13, task 7.5)', () => {
  afterEach(() => {
    jest.restoreAllMocks()
  })

  it('returns null when no ticket was ever recorded for this line/client', () => {
    expect(consumeRebookTicket('wp-1', 'no-ticket-client')).toBeNull()
  })

  it('consumes a freshly recorded ticket, returning the pickup place, comment, name and phone', () => {
    recordRebookTicket('wp-1', 'client-1', buildTicket())

    const result = consumeRebookTicket('wp-1', 'client-1')

    expect(result).toEqual(buildTicket())
  })

  // Spec scenario "Double tap": exactly one new service exists. The store's half of
  // that guarantee is that the second read finds nothing, since the first delete and
  // read happen in the same synchronous call.
  it('a second consume for the same line/client finds nothing (double tap)', () => {
    recordRebookTicket('wp-1', 'client-1', buildTicket())

    const first = consumeRebookTicket('wp-1', 'client-1')
    const second = consumeRebookTicket('wp-1', 'client-1')

    expect(first).not.toBeNull()
    expect(second).toBeNull()
  })

  // Spec scenario "Too late": a ticket older than 30 minutes is not honored.
  it('returns null for a ticket past its 30-minute window', () => {
    const start = Date.now()
    jest.spyOn(Date, 'now').mockReturnValue(start)
    recordRebookTicket('wp-1', 'client-1', buildTicket())

    jest.spyOn(Date, 'now').mockReturnValue(start + 31 * 60 * 1000)
    const result = consumeRebookTicket('wp-1', 'client-1')

    expect(result).toBeNull()
  })

  it('still honors a ticket within the 30-minute window', () => {
    const start = Date.now()
    jest.spyOn(Date, 'now').mockReturnValue(start)
    recordRebookTicket('wp-1', 'client-1', buildTicket())

    jest.spyOn(Date, 'now').mockReturnValue(start + 11 * 60 * 1000)
    const result = consumeRebookTicket('wp-1', 'client-1')

    expect(result).toEqual(buildTicket())
  })

  it('keys tickets independently per line and per client', () => {
    recordRebookTicket('wp-1', 'client-1', buildTicket())

    expect(consumeRebookTicket('wp-2', 'client-1')).toBeNull()
    expect(consumeRebookTicket('wp-1', 'client-2')).toBeNull()
    expect(consumeRebookTicket('wp-1', 'client-1')).not.toBeNull()
  })

  it('a newer ticket overwrites an older one still unconsumed for the same line/client', () => {
    recordRebookTicket('wp-1', 'client-1', buildTicket())
    const newerTicket = { place, comment: null, name: 'Juan', phone: '573009876543' }
    recordRebookTicket('wp-1', 'client-1', newerTicket)

    const result = consumeRebookTicket('wp-1', 'client-1')

    expect(result).toEqual(newerTicket)
  })

  // Fix F2: a new service for this line/client (any booking path, or an
  // operator/admin-created one observed through WhatsAppClient.onNewService)
  // must drop a still-live ticket, so an unrelated later expiry can never
  // re-create a service that is no longer the customer's last one on the line.
  describe('invalidateRebookTicket (fix F2)', () => {
    it('drops a live ticket so a later consume finds nothing', () => {
      recordRebookTicket('wp-1', 'client-1', buildTicket())

      invalidateRebookTicket('wp-1', 'client-1')

      expect(consumeRebookTicket('wp-1', 'client-1')).toBeNull()
    })

    it('is a no-op when there is no ticket for this line/client', () => {
      expect(() => invalidateRebookTicket('wp-1', 'no-ticket-client')).not.toThrow()
    })

    it('only invalidates the given line/client, leaving others untouched', () => {
      recordRebookTicket('wp-1', 'client-1', buildTicket())
      recordRebookTicket('wp-1', 'client-2', buildTicket())

      invalidateRebookTicket('wp-1', 'client-1')

      expect(consumeRebookTicket('wp-1', 'client-1')).toBeNull()
      expect(consumeRebookTicket('wp-1', 'client-2')).not.toBeNull()
    })
  })
})
