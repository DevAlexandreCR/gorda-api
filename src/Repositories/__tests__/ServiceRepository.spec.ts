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

  function keyFor(params: QueryParams): string {
    return `${params.orderBy ?? ''}:${params.equalTo ?? ''}`
  }

  function createQueryNode(params: QueryParams) {
    return {
      orderByChild: (field: string) => createQueryNode({ ...params, orderBy: field }),
      limitToLast: (n: number) => createQueryNode({ ...params, limit: n }),
      equalTo: (value: string) => createQueryNode({ ...params, equalTo: value }),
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
