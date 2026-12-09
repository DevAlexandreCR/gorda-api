// ---------------------------------------------------------------------------
// Module mocks — hoisted above imports
// ---------------------------------------------------------------------------

const mockEqualTo = jest.fn()
const mockOrderByChild = jest.fn(() => ({ equalTo: mockEqualTo }))
const mockUpdate = jest.fn()
const mockChild = jest.fn(() => ({ update: mockUpdate }))
const mockDbServices = jest.fn(() => ({ orderByChild: mockOrderByChild, child: mockChild }))

jest.mock('../../Services/firebase/Database', () => ({
  __esModule: true,
  default: { dbServices: () => mockDbServices() },
}))

const mockRecordRebookTicket = jest.fn()
jest.mock('../../Services/chatBot/serviceActions/RebookTicketStore', () => ({
  recordRebookTicket: (wpClientId: string, clientId: string, ticket: unknown) =>
    mockRecordRebookTicket(wpClientId, clientId, ticket),
}))

jest.mock('@sentry/node', () => ({ captureException: jest.fn() }))

// ---------------------------------------------------------------------------
// Imports — after mocks
// ---------------------------------------------------------------------------

import dayjs from 'dayjs'
import { cancelPendingServices } from '../CancelPendingServicesJob'

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function snapshotOf(services: Record<string, unknown> | null) {
  return {
    exists: () => services !== null && Object.keys(services).length > 0,
    val: () => services,
  }
}

function buildPendingService(overrides: Record<string, unknown> = {}) {
  return {
    status: 'pending',
    wp_client_id: 'wp-client-1',
    client_id: '573001234567',
    start_loc: { id: 'place-1', name: 'Centro', lat: 1, lng: 2, location: null, cityId: 'popayan' },
    comment: 'Al lado del banco',
    name: 'Juan',
    phone: '573001234567',
    created_at: dayjs().unix(),
    ...overrides,
  }
}

function mockPendingSnapshot(services: Record<string, unknown> | null) {
  mockEqualTo.mockReturnValue({ once: jest.fn().mockResolvedValue(snapshotOf(services)) })
}

function setUpdateResult(result: 'resolve' | 'reject' = 'resolve') {
  mockUpdate.mockImplementation(() =>
    result === 'resolve' ? Promise.resolve() : Promise.reject(new Error('update failed'))
  )
}

// Design D13 ("Re-booking after expiry"), task 7.5: CancelPendingServicesJob
// records a 30-minute re-book ticket for each service it expires, holding the
// pickup place, comment, name and phone, keyed by line and client — so a
// later INSIST tap with no active service can recreate it (verified against
// the ticket store, not the consumption side, which ServiceActionExecutor/
// RebookService tests cover).
describe('cancelPendingServices (design D13, task 7.5)', () => {
  beforeEach(() => {
    jest.clearAllMocks()
    setUpdateResult('resolve')
  })

  it('records a re-book ticket with the pickup place, comment, name and phone for an expired service', async () => {
    const expired = buildPendingService({ created_at: dayjs().subtract(20, 'minute').unix() })
    mockPendingSnapshot({ 'svc-expired': expired })

    await cancelPendingServices()

    expect(mockUpdate).toHaveBeenCalledWith({ status: 'canceled' })
    expect(mockRecordRebookTicket).toHaveBeenCalledWith('wp-client-1', '573001234567', {
      place: expired.start_loc,
      comment: expired.comment,
      name: expired.name,
      phone: expired.phone,
    })
  })

  it('does not record a ticket for a service that has not expired yet', async () => {
    const fresh = buildPendingService({ created_at: dayjs().subtract(2, 'minute').unix() })
    mockPendingSnapshot({ 'svc-fresh': fresh })

    await cancelPendingServices()

    expect(mockUpdate).not.toHaveBeenCalled()
    expect(mockRecordRebookTicket).not.toHaveBeenCalled()
  })

  it('does not record a ticket when the status write fails', async () => {
    const expired = buildPendingService({ created_at: dayjs().subtract(20, 'minute').unix() })
    mockPendingSnapshot({ 'svc-expired': expired })
    setUpdateResult('reject')

    await cancelPendingServices()

    expect(mockRecordRebookTicket).not.toHaveBeenCalled()
  })

  it('does nothing when there are no pending services', async () => {
    mockPendingSnapshot(null)

    await cancelPendingServices()

    expect(mockUpdate).not.toHaveBeenCalled()
    expect(mockRecordRebookTicket).not.toHaveBeenCalled()
  })
})
