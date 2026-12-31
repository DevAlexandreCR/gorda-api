export const LINE_ID = '100000000000001'
export const RECIPIENT = '573000000001'
export const MESSAGE_ID = 'wamid.TEST-OUTBOUND-1'
export const STATUS_TIMESTAMP = 1798700000

export const BILLABLE_PRICING = {
  billable: true,
  pricing_model: 'PMP',
  category: 'service',
  type: 'regular',
}

export const FREE_PRICING = {
  billable: false,
  pricing_model: 'PMP',
  category: 'service',
  type: 'free_customer_service',
}

type Overrides = Record<string, unknown>

const buildStatus = (status: string, overrides: Overrides) => ({
  id: MESSAGE_ID,
  status,
  timestamp: String(STATUS_TIMESTAMP),
  recipient_id: RECIPIENT,
  ...overrides,
})

export const buildSentStatus = (overrides: Overrides = {}) => buildStatus('sent', overrides)

export const buildDeliveredStatus = (overrides: Overrides = {}) =>
  buildStatus('delivered', overrides)

export const buildReadStatus = (overrides: Overrides = {}) => buildStatus('read', overrides)

export const buildFailedStatus = (overrides: Overrides = {}) =>
  buildStatus('failed', {
    errors: [{ code: 131047, title: 'Re-engagement message' }],
    ...overrides,
  })

export const buildInboundTextMessage = (overrides: Overrides = {}) => ({
  id: 'wamid.TEST-INBOUND-1',
  from: '573000000002',
  timestamp: String(Math.floor(Date.now() / 1000)),
  type: 'text',
  text: { body: 'hola' },
  ...overrides,
})

export const buildStatusValue = (overrides: Overrides = {}) => ({
  messaging_product: 'whatsapp',
  metadata: { display_phone_number: '573000000000', phone_number_id: LINE_ID },
  ...overrides,
})

export const buildWebhookPayload = (valueOverrides: Overrides = {}) => ({
  object: 'whatsapp_business_account',
  entry: [
    {
      id: '200000000000001',
      changes: [{ field: 'messages', value: buildStatusValue(valueOverrides) }],
    },
  ],
})
