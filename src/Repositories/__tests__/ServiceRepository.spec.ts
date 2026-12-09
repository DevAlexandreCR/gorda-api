// Chainable fake for `Database.dbServices()`, mirroring WpNotificationRepository.spec.ts's
// approach: every intermediate chain node (orderByChild, limitToLast) records params as they
// accumulate, and `on`/`off` record the fully-accumulated params at that point in the chain,
// so the test can assert `off` detaches the exact same query (same params, same handler) that
// `on` attached (design D7, spec: chatbot-session-sync).
jest.mock('../../Services/firebase/Database', () => {
  type QueryParams = {
    orderBy?: string
    limit?: number
    equalTo?: string
  }

  const onCalls: Array<{
    params: QueryParams
    eventType: string
    cb: (...args: unknown[]) => void
  }> = []
  const offCalls: Array<{
    params: QueryParams
    eventType: string
    cb: (...args: unknown[]) => void
  }> = []
  // Keyed by `${orderBy}:${equalTo}`, set by __setQueryResult (task 7.2's
  // findActiveServiceId tests) so each `.orderByChild(x).equalTo(y).once('value', ...)`
  // resolves to its own fixture snapshot.
  const queryResults = new Map<string, Record<string, unknown>[]>()
  // Task 5.5 (ServiceRepository.appendComment): a minimal in-memory RTDB
  // simulation keyed by the `.child(...)` path (e.g. "svc-1/comment"), so a
  // `.child(serviceId).child('comment').transaction(fn)` round-trips through
  // the same `fn` the real repository passes, exactly like firebase-admin's
  // transaction(current) => next | undefined contract (DriverRepository.spec
  // precedent): returning `undefined` aborts with no write. Values are `unknown`
  // (not just `string | null`) because `requeueIfPending` (fix, validator finding
  // L1) transacts over the whole service node (an object), not a single field.
  const nodeValues = new Map<string, unknown>()

  function keyFor(params: QueryParams): string {
    return `${params.orderBy ?? ''}:${params.equalTo ?? ''}`
  }

  function createQueryNode(params: QueryParams, path = '') {
    return {
      orderByChild: (field: string) => createQueryNode({ ...params, orderBy: field }, path),
      limitToLast: (n: number) => createQueryNode({ ...params, limit: n }, path),
      equalTo: (value: string) => createQueryNode({ ...params, equalTo: value }, path),
      child: (childPath: string) =>
        createQueryNode(params, path ? `${path}/${childPath}` : childPath),
      on: (eventType: string, cb: (...args: unknown[]) => void) => {
        onCalls.push({ params: { ...params }, eventType, cb })
      },
      off: (eventType: string, cb: (...args: unknown[]) => void) => {
        offCalls.push({ params: { ...params }, eventType, cb })
      },
      once: (
        eventType: string,
        successCb: (snapshot: {
          forEach: (cb: (child: { val: () => unknown }) => void) => void
        }) => void
      ) => {
        const records = queryResults.get(keyFor(params)) ?? []
        successCb({
          forEach: (cb) => {
            records.forEach((record) => cb({ val: () => record }))
          },
        })
      },
      transaction: async (updateFn: (current: unknown) => unknown | undefined) => {
        const current = nodeValues.has(path) ? (nodeValues.get(path) ?? null) : null
        const next = updateFn(current)
        if (next === undefined) {
          return { committed: false, snapshot: { val: () => current } }
        }
        nodeValues.set(path, next)
        return { committed: true, snapshot: { val: () => next } }
      },
    }
  }

  return {
    __esModule: true,
    default: {
      dbServices: () => createQueryNode({}),
      __onCalls: onCalls,
      __offCalls: offCalls,
      __setQueryResult: (orderBy: string, equalTo: string, records: Record<string, unknown>[]) => {
        queryResults.set(`${orderBy}:${equalTo}`, records)
      },
      __clearQueryResults: () => queryResults.clear(),
      __setNodeValue: (path: string, value: unknown) => {
        nodeValues.set(path, value)
      },
      __getNodeValue: (path: string) => nodeValues.get(path) ?? null,
      __clearNodeValues: () => nodeValues.clear(),
    },
  }
})

import Database from '../../Services/firebase/Database'
import ServiceRepository from '../ServiceRepository'

type QueryParams = { orderBy?: string; limit?: number }
type OnCall = { params: QueryParams; eventType: string; cb: (...args: unknown[]) => void }
type OffCall = { params: QueryParams; eventType: string; cb: (...args: unknown[]) => void }

// eslint-disable-next-line @typescript-eslint/no-explicit-any
const onCalls = (Database as any).__onCalls as OnCall[]
// eslint-disable-next-line @typescript-eslint/no-explicit-any
const offCalls = (Database as any).__offCalls as OffCall[]

describe('ServiceRepository.onServiceChanged (design D7, spec: chatbot-session-sync)', () => {
  beforeEach(() => {
    onCalls.length = 0
    offCalls.length = 0
  })

  it("attaches 'child_changed' with the given handler on an orderByChild('created_at').limitToLast(100) query", () => {
    const handler = jest.fn()

    ServiceRepository.onServiceChanged(handler)

    expect(onCalls).toHaveLength(1)
    expect(onCalls[0].eventType).toBe('child_changed')
    expect(onCalls[0].cb).toBe(handler)
    expect(onCalls[0].params).toEqual({ orderBy: 'created_at', limit: 100 })
  })

  it('returns an unsubscribe that detaches the identical query (same params) with the same handler', () => {
    const handler = jest.fn()

    const unsubscribe = ServiceRepository.onServiceChanged(handler)

    expect(offCalls).toHaveLength(0)
    unsubscribe()

    expect(offCalls).toHaveLength(1)
    expect(offCalls[0].eventType).toBe('child_changed')
    expect(offCalls[0].cb).toBe(handler)
    expect(offCalls[0].params).toEqual(onCalls[0].params)
  })

  it('builds an independent registration per call, so each unsubscribe detaches only its own handler', () => {
    const handlerA = jest.fn()
    const handlerB = jest.fn()

    const unsubscribeA = ServiceRepository.onServiceChanged(handlerA)
    const unsubscribeB = ServiceRepository.onServiceChanged(handlerB)

    unsubscribeA()

    expect(offCalls).toHaveLength(1)
    expect(offCalls[0].cb).toBe(handlerA)

    unsubscribeB()

    expect(offCalls).toHaveLength(2)
    expect(offCalls[1].cb).toBe(handlerB)
  })
})

describe('ServiceRepository.findActiveServiceId (design D9, task 7.2)', () => {
  beforeEach(() => {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    ;(Database as any).__clearQueryResults()
  })

  it('returns the id of a matching pending service (e.g. operator-created, no session)', async () => {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    ;(Database as any).__setQueryResult('status', 'pending', [
      {
        id: 'svc-op',
        client_id: 'client-1',
        wp_client_id: 'wp-1',
        created_at: 100,
        status: 'pending',
      },
    ])

    const result = await ServiceRepository.findActiveServiceId('client-1', 'wp-1')

    expect(result).toBe('svc-op')
  })

  it('picks the most recent of two matching active services', async () => {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    ;(Database as any).__setQueryResult('status', 'pending', [
      {
        id: 'svc-old',
        client_id: 'client-1',
        wp_client_id: 'wp-1',
        created_at: 100,
        status: 'pending',
      },
      {
        id: 'svc-new',
        client_id: 'client-1',
        wp_client_id: 'wp-1',
        created_at: 200,
        status: 'pending',
      },
    ])

    const result = await ServiceRepository.findActiveServiceId('client-1', 'wp-1')

    expect(result).toBe('svc-new')
  })

  it('ignores services for another client or another line, and falls back to in_progress', async () => {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    ;(Database as any).__setQueryResult('status', 'pending', [
      {
        id: 'svc-other-client',
        client_id: 'client-2',
        wp_client_id: 'wp-1',
        created_at: 100,
        status: 'pending',
      },
      {
        id: 'svc-other-line',
        client_id: 'client-1',
        wp_client_id: 'wp-2',
        created_at: 100,
        status: 'pending',
      },
    ])
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    ;(Database as any).__setQueryResult('status', 'in_progress', [
      {
        id: 'svc-trip',
        client_id: 'client-1',
        wp_client_id: 'wp-1',
        created_at: 50,
        status: 'in_progress',
      },
    ])

    const result = await ServiceRepository.findActiveServiceId('client-1', 'wp-1')

    expect(result).toBe('svc-trip')
  })

  it('returns null when neither status has a matching service', async () => {
    const result = await ServiceRepository.findActiveServiceId('client-1', 'wp-1')

    expect(result).toBeNull()
  })
})

// chatbot-agent-conversation spec, "Late notes reach the driver" / design D6,
// reused by task 8.2's assistant-flow notes (design D10).
describe('ServiceRepository.appendComment (task 5.5, design D6)', () => {
  beforeEach(() => {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    ;(Database as any).__clearNodeValues()
  })

  // Scenario: "Reference after booking".
  it('appends the note to an existing comment, preserving it, joined with " | "', async () => {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    ;(Database as any).__setNodeValue('svc-1/comment', 'edificio natura')

    const appended = await ServiceRepository.appendComment('svc-1', 'es la casa verde de dos pisos')

    expect(appended).toBe(true)
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    expect((Database as any).__getNodeValue('svc-1/comment')).toBe(
      'edificio natura | es la casa verde de dos pisos'
    )
  })

  it('creates the comment when the service has none yet', async () => {
    const appended = await ServiceRepository.appendComment('svc-1', 'primer aviso')

    expect(appended).toBe(true)
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    expect((Database as any).__getNodeValue('svc-1/comment')).toBe('primer aviso')
  })

  // Scenario: "Note limit reached" — the note-count bound (three notes).
  it('stops growing once three notes have already been recorded', async () => {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    ;(Database as any).__setNodeValue('svc-1/comment', 'uno | dos | tres')

    const appended = await ServiceRepository.appendComment('svc-1', 'cuatro')

    expect(appended).toBe(false)
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    expect((Database as any).__getNodeValue('svc-1/comment')).toBe('uno | dos | tres')
  })

  // Scenario: "Note limit reached" — the length bound (240 characters total).
  it('stops growing once the joined comment would exceed 240 characters', async () => {
    const longComment = 'a'.repeat(235)
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    ;(Database as any).__setNodeValue('svc-1/comment', longComment)

    const appended = await ServiceRepository.appendComment('svc-1', 'una referencia larga')

    expect(appended).toBe(false)
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    expect((Database as any).__getNodeValue('svc-1/comment')).toBe(longComment)
  })

  it('operates on the given service id only, independent of other services', async () => {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    ;(Database as any).__setNodeValue('svc-other/comment', 'uno | dos | tres')

    const appended = await ServiceRepository.appendComment('svc-1', 'nota')

    expect(appended).toBe(true)
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    expect((Database as any).__getNodeValue('svc-1/comment')).toBe('nota')
  })
})

// Fix F4: a turn in flight when the service already reached a terminal status must
// not overwrite it with `canceled`. The transaction's update function reads the live
// `status` value and only commits `canceled` over `pending`/`in_progress`.
describe('ServiceRepository.cancelIfActive (fix F4)', () => {
  beforeEach(() => {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    ;(Database as any).__clearNodeValues()
  })

  it('cancels a pending service and reports the write committed', async () => {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    ;(Database as any).__setNodeValue('svc-1/status', 'pending')

    const canceled = await ServiceRepository.cancelIfActive('svc-1')

    expect(canceled).toBe(true)
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    expect((Database as any).__getNodeValue('svc-1/status')).toBe('canceled')
  })

  it('cancels an in_progress service and reports the write committed', async () => {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    ;(Database as any).__setNodeValue('svc-1/status', 'in_progress')

    const canceled = await ServiceRepository.cancelIfActive('svc-1')

    expect(canceled).toBe(true)
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    expect((Database as any).__getNodeValue('svc-1/status')).toBe('canceled')
  })

  // The regression finding F4 fixes: a terminated service must not be overwritten.
  it('does not overwrite a terminated service, and reports the write did not commit', async () => {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    ;(Database as any).__setNodeValue('svc-1/status', 'terminated')

    const canceled = await ServiceRepository.cancelIfActive('svc-1')

    expect(canceled).toBe(false)
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    expect((Database as any).__getNodeValue('svc-1/status')).toBe('terminated')
  })

  it('does not overwrite an already-canceled service, and reports the write did not commit', async () => {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    ;(Database as any).__setNodeValue('svc-1/status', 'canceled')

    const canceled = await ServiceRepository.cancelIfActive('svc-1')

    expect(canceled).toBe(false)
  })

  it('does not commit when the service does not exist (no status value at all)', async () => {
    const canceled = await ServiceRepository.cancelIfActive('svc-missing')

    expect(canceled).toBe(false)
  })
})

// Fix (validator finding L1): an INSIST tap queued against a stale bound service
// (already terminal by the time the transaction runs) must not bump `created_at`.
// Same conditional-transaction shape as cancelIfActive: the update function reads
// the live service node and only commits a bumped `created_at` while `status` is
// still `pending`.
describe('ServiceRepository.requeueIfPending (validator finding L1)', () => {
  beforeEach(() => {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    ;(Database as any).__clearNodeValues()
  })

  it('bumps created_at on a pending service and reports the write committed', async () => {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    ;(Database as any).__setNodeValue('svc-1', { status: 'pending', created_at: 1000 })

    const requeued = await ServiceRepository.requeueIfPending('svc-1', 2000)

    expect(requeued).toBe(true)
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    expect((Database as any).__getNodeValue('svc-1')).toEqual({
      status: 'pending',
      created_at: 2000,
    })
  })

  // The regression this fix addresses: a canceled service must not have its
  // created_at bumped, and must not report the write as committed.
  it('does not bump created_at on a canceled service, and reports the write did not commit', async () => {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    ;(Database as any).__setNodeValue('svc-1', { status: 'canceled', created_at: 1000 })

    const requeued = await ServiceRepository.requeueIfPending('svc-1', 2000)

    expect(requeued).toBe(false)
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    expect((Database as any).__getNodeValue('svc-1')).toEqual({
      status: 'canceled',
      created_at: 1000,
    })
  })

  it('does not bump created_at on a terminated service, and reports the write did not commit', async () => {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    ;(Database as any).__setNodeValue('svc-1', { status: 'terminated', created_at: 1000 })

    const requeued = await ServiceRepository.requeueIfPending('svc-1', 2000)

    expect(requeued).toBe(false)
  })

  it('does not commit when the service does not exist at all', async () => {
    const requeued = await ServiceRepository.requeueIfPending('svc-missing', 2000)

    expect(requeued).toBe(false)
  })
})
