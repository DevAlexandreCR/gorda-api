import OutboundDeliveryRepository, { ApplyStatusInput } from '../OutboundDeliveryRepository'

function makeRepository() {
  const query = jest.fn().mockResolvedValue([undefined, 1])
  const repository = new OutboundDeliveryRepository({ query } as any)
  return { repository, query }
}

function statusInput(overrides: Partial<ApplyStatusInput> = {}): ApplyStatusInput {
  return {
    wpClientId: 'line-1',
    transport: 'api-official',
    providerMessageId: 'wamid.1',
    status: 'sent',
    timestamp: 1000,
    recipient: '573000000000',
    ...overrides,
  }
}

describe('OutboundDeliveryRepository', () => {
  it('records an accepted send with one upsert that leaves the status columns alone on conflict', async () => {
    const { repository, query } = makeRepository()

    await repository.recordAccepted({
      wpClientId: 'line-1',
      transport: 'api-official',
      recipient: '573000000000',
      messageKind: 'DRIVER_ARRIVED',
      providerMessageId: 'wamid.1',
      chatMessageId: 'chat-1',
      acceptedAt: 1000,
    })

    expect(query).toHaveBeenCalledTimes(1)
    const [sql, options] = query.mock.calls[0]
    expect(options.bind).toEqual({
      wpClientId: 'line-1',
      transport: 'api-official',
      recipient: '573000000000',
      messageKind: 'DRIVER_ARRIVED',
      providerMessageId: 'wamid.1',
      chatMessageId: 'chat-1',
      acceptedAt: 1000,
    })
    const [, onConflict] = sql.split(
      'ON CONFLICT (wp_client_id, provider_message_id) DO UPDATE SET'
    )
    expect(onConflict).toContain('created_at = LEAST(d.created_at, EXCLUDED.created_at)')
    expect(onConflict).not.toMatch(/status|sent_at|delivered_at|read_at|failed_at|error_|pricing/)
  })

  it('records a refused send with one plain insert and no provider message id', async () => {
    const { repository, query } = makeRepository()

    await repository.recordRefused({
      wpClientId: 'line-1',
      transport: 'api-official',
      recipient: '573000000000',
      messageKind: 'SERVICE_CREATED',
      errorCode: '131047',
      errorTitle: 'Re-engagement message',
      failedAt: 2000,
    })

    expect(query).toHaveBeenCalledTimes(1)
    const [sql, options] = query.mock.calls[0]
    expect(sql).not.toContain('ON CONFLICT')
    expect(sql).not.toContain('provider_message_id')
    expect(options.bind).toEqual({
      wpClientId: 'line-1',
      transport: 'api-official',
      recipient: '573000000000',
      messageKind: 'SERVICE_CREATED',
      errorCode: '131047',
      errorTitle: 'Re-engagement message',
      failedAt: 2000,
    })
  })

  it('applies a status with one upsert, extracting the pricing columns from the raw object', async () => {
    const { repository, query } = makeRepository()
    const pricing = {
      billable: true,
      pricing_model: 'PMP',
      category: 'service',
      type: 'regular',
    }

    await repository.applyStatus(statusInput({ status: 'delivered', pricing }))

    expect(query).toHaveBeenCalledTimes(1)
    const [sql, options] = query.mock.calls[0]
    expect(sql).toContain('ON CONFLICT (wp_client_id, provider_message_id) DO UPDATE SET')
    expect(options.bind).toEqual({
      wpClientId: 'line-1',
      transport: 'api-official',
      recipient: '573000000000',
      providerMessageId: 'wamid.1',
      status: 'delivered',
      timestamp: 1000,
      sentAt: null,
      deliveredAt: 1000,
      readAt: null,
      failedAt: null,
      errorCode: null,
      errorTitle: null,
      billable: true,
      pricingCategory: 'service',
      pricingType: 'regular',
      pricing: JSON.stringify(pricing),
      pricingStatus: 'delivered',
    })
  })

  it.each([
    ['sent', 'sentAt'],
    ['delivered', 'deliveredAt'],
    ['read', 'readAt'],
    ['failed', 'failedAt'],
  ] as const)('binds the timestamp of a %s event only to %s', async (status, column) => {
    const { repository, query } = makeRepository()

    await repository.applyStatus(statusInput({ status }))

    const { sentAt, deliveredAt, readAt, failedAt } = query.mock.calls[0][1].bind
    expect({ sentAt, deliveredAt, readAt, failedAt }).toEqual({
      sentAt: null,
      deliveredAt: null,
      readAt: null,
      failedAt: null,
      [column]: 1000,
    })
  })

  it.each([undefined, null])('binds SQL NULL when the pricing object is %s', async (pricing) => {
    const { repository, query } = makeRepository()

    await repository.applyStatus(statusInput({ pricing }))

    expect(query.mock.calls[0][1].bind).toMatchObject({
      billable: null,
      pricingCategory: null,
      pricingType: null,
      pricing: null,
      pricingStatus: null,
    })
  })

  it('stores the error of a failed event and ignores error fields on any other status', async () => {
    const { repository, query } = makeRepository()
    const error = { errorCode: '131047', errorTitle: 'Re-engagement message' }

    await repository.applyStatus(statusInput({ status: 'failed', ...error }))
    await repository.applyStatus(statusInput({ status: 'delivered', ...error }))

    expect(query.mock.calls[0][1].bind).toMatchObject(error)
    expect(query.mock.calls[1][1].bind).toMatchObject({ errorCode: null, errorTitle: null })
  })

  it('truncates the error title to 255 characters', async () => {
    const { repository, query } = makeRepository()
    const errorTitle = 'x'.repeat(300)

    await repository.recordRefused({
      wpClientId: 'line-1',
      transport: 'api-official',
      recipient: null,
      messageKind: null,
      errorCode: '1',
      errorTitle,
      failedAt: 2000,
    })
    await repository.applyStatus(statusInput({ status: 'failed', errorCode: '1', errorTitle }))

    expect(query.mock.calls[0][1].bind.errorTitle).toBe('x'.repeat(255))
    expect(query.mock.calls[1][1].bind.errorTitle).toBe('x'.repeat(255))
  })

  it('reads the report over whole Bogota days and converts the string counts to numbers', async () => {
    const { repository, query } = makeRepository()
    const dimensions = {
      date: '2027-01-31',
      wpClientId: 'line-1',
      transport: 'api-official',
      messageKind: null,
    }
    query.mockResolvedValue([
      {
        ...dimensions,
        attempted: '10',
        delivered: '9',
        read: '4',
        failed: '1',
        pending: '0',
        billed: '8',
        free: '0',
        pricingUnknown: '1',
      },
    ])

    const rows = await repository.getDeliveryReport('2027-01-01', '2027-01-31')

    expect(rows).toEqual([
      {
        ...dimensions,
        attempted: 10,
        delivered: 9,
        read: 4,
        failed: 1,
        pending: 0,
        billed: 8,
        free: 0,
        pricingUnknown: 1,
      },
    ])
    expect(query).toHaveBeenCalledTimes(1)
    const [sql, options] = query.mock.calls[0]
    expect(sql).toContain("AT TIME ZONE 'America/Bogota'")
    expect(sql).toContain('WHERE created_at BETWEEN $startAt AND $endAt')
    expect(options.bind).toEqual({
      startAt: Date.parse('2027-01-01T05:00:00Z') / 1000,
      endAt: Date.parse('2027-02-01T04:59:59Z') / 1000,
    })
  })

  it('reads the failure breakdown of failed rows only, most frequent first', async () => {
    const { repository, query } = makeRepository()
    const group = { wpClientId: 'line-1', transport: 'api-official', errorCode: null }
    query.mockResolvedValue([{ ...group, count: '30' }])

    const failures = await repository.getFailureBreakdown('2027-01-04', '2027-01-04')

    expect(failures).toEqual([{ ...group, count: 30 }])
    expect(query).toHaveBeenCalledTimes(1)
    const [sql, options] = query.mock.calls[0]
    expect(sql).toContain("AND status = 'failed'")
    expect(sql).toContain('ORDER BY COUNT(*) DESC, wp_client_id, transport, error_code')
    expect(options.bind).toEqual({
      startAt: Date.parse('2027-01-04T05:00:00Z') / 1000,
      endAt: Date.parse('2027-01-05T04:59:59Z') / 1000,
    })
  })
})
