import { QueryTypes, Sequelize } from 'sequelize'
import { BOGOTA_TIMEZONE, dayEnd, dayStart } from '../Services/time/BogotaTime'

const ERROR_TITLE_MAX_LENGTH = 255

export type ProviderDeliveryStatus = 'sent' | 'failed' | 'delivered' | 'read'

export type ProviderPricing = Record<string, unknown>

export interface RecordAcceptedInput {
  wpClientId: string
  transport: string
  recipient: string | null
  messageKind: string | null
  providerMessageId: string
  chatMessageId: string | null
  acceptedAt: number
}

export interface RecordRefusedInput {
  wpClientId: string
  transport: string
  recipient: string | null
  messageKind: string | null
  errorCode: string
  errorTitle?: string | null
  failedAt: number
}

export interface ApplyStatusInput {
  wpClientId: string
  transport: string
  providerMessageId: string
  status: ProviderDeliveryStatus
  timestamp: number
  recipient?: string | null
  errorCode?: string | null
  errorTitle?: string | null
  pricing?: ProviderPricing | null
}

export interface DeliveryReportRow {
  date: string
  wpClientId: string
  transport: string
  messageKind: string | null
  attempted: number
  delivered: number
  read: number
  failed: number
  pending: number
  billed: number
  free: number
  pricingUnknown: number
}

export interface DeliveryFailureRow {
  wpClientId: string
  transport: string
  errorCode: string | null
  count: number
}

const statusRank = (column: string): string =>
  `CASE ${column} WHEN 'accepted' THEN 0 WHEN 'sent' THEN 1 WHEN 'failed' THEN 2 WHEN 'delivered' THEN 3 WHEN 'read' THEN 4 END`

const INCOMING_PRICING_WINS = `EXCLUDED.pricing IS NOT NULL AND (
        d.pricing IS NULL OR (${statusRank('EXCLUDED.pricing_status')}) > (${statusRank('d.pricing_status')})
      )`

const mergePricing = (column: string): string =>
  `${column} = CASE WHEN ${INCOMING_PRICING_WINS} THEN EXCLUDED.${column} ELSE d.${column} END`

const RECORD_ACCEPTED_SQL = `
    INSERT INTO whatsapp_outbound_deliveries AS d (
      wp_client_id, transport, recipient, message_kind, provider_message_id, chat_message_id,
      status, accepted_at, created_at
    ) VALUES (
      $wpClientId, $transport, $recipient, $messageKind, $providerMessageId, $chatMessageId,
      'accepted', $acceptedAt, $acceptedAt
    )
    ON CONFLICT (wp_client_id, provider_message_id) DO UPDATE SET
      recipient = EXCLUDED.recipient,
      message_kind = EXCLUDED.message_kind,
      chat_message_id = EXCLUDED.chat_message_id,
      accepted_at = EXCLUDED.accepted_at,
      created_at = LEAST(d.created_at, EXCLUDED.created_at)
  `

const RECORD_REFUSED_SQL = `
    INSERT INTO whatsapp_outbound_deliveries (
      wp_client_id, transport, recipient, message_kind,
      status, failed_at, error_code, error_title, created_at
    ) VALUES (
      $wpClientId, $transport, $recipient, $messageKind,
      'failed', $failedAt, $errorCode, $errorTitle, $failedAt
    )
  `

const APPLY_STATUS_SQL = `
    INSERT INTO whatsapp_outbound_deliveries AS d (
      wp_client_id, transport, recipient, provider_message_id,
      status, sent_at, delivered_at, read_at, failed_at, error_code, error_title,
      billable, pricing_category, pricing_type, pricing, pricing_status, created_at
    ) VALUES (
      $wpClientId, $transport, $recipient, $providerMessageId,
      $status, $sentAt, $deliveredAt, $readAt, $failedAt, $errorCode, $errorTitle,
      $billable, $pricingCategory, $pricingType, $pricing, $pricingStatus, $timestamp
    )
    ON CONFLICT (wp_client_id, provider_message_id) DO UPDATE SET
      status = CASE
        WHEN (${statusRank('EXCLUDED.status')}) > (${statusRank('d.status')}) THEN EXCLUDED.status
        ELSE d.status
      END,
      recipient = COALESCE(d.recipient, EXCLUDED.recipient),
      sent_at = COALESCE(d.sent_at, EXCLUDED.sent_at),
      delivered_at = COALESCE(d.delivered_at, EXCLUDED.delivered_at),
      read_at = COALESCE(d.read_at, EXCLUDED.read_at),
      failed_at = COALESCE(d.failed_at, EXCLUDED.failed_at),
      error_code = COALESCE(d.error_code, EXCLUDED.error_code),
      error_title = COALESCE(d.error_title, EXCLUDED.error_title),
      ${mergePricing('billable')},
      ${mergePricing('pricing_category')},
      ${mergePricing('pricing_type')},
      ${mergePricing('pricing')},
      ${mergePricing('pricing_status')}
  `

const DELIVERED = `status IN ('delivered', 'read')`

const DELIVERY_REPORT_SQL = `
    SELECT
      to_char(to_timestamp(created_at) AT TIME ZONE '${BOGOTA_TIMEZONE}', 'YYYY-MM-DD') AS "date",
      wp_client_id AS "wpClientId",
      transport,
      message_kind AS "messageKind",
      COUNT(*) AS "attempted",
      COUNT(*) FILTER (WHERE ${DELIVERED}) AS "delivered",
      COUNT(*) FILTER (WHERE status = 'read') AS "read",
      COUNT(*) FILTER (WHERE status = 'failed') AS "failed",
      COUNT(*) FILTER (WHERE NOT (${DELIVERED}) AND status <> 'failed') AS "pending",
      COUNT(*) FILTER (WHERE ${DELIVERED} AND billable IS TRUE) AS "billed",
      COUNT(*) FILTER (WHERE ${DELIVERED} AND billable IS FALSE) AS "free",
      COUNT(*) FILTER (WHERE ${DELIVERED} AND billable IS NULL) AS "pricingUnknown"
    FROM whatsapp_outbound_deliveries
    WHERE created_at BETWEEN $startAt AND $endAt
    GROUP BY 1, wp_client_id, transport, message_kind
    ORDER BY 1, wp_client_id, transport, message_kind
  `

const FAILURE_BREAKDOWN_SQL = `
    SELECT
      wp_client_id AS "wpClientId",
      transport,
      error_code AS "errorCode",
      COUNT(*) AS "count"
    FROM whatsapp_outbound_deliveries
    WHERE created_at BETWEEN $startAt AND $endAt AND status = 'failed'
    GROUP BY wp_client_id, transport, error_code
    ORDER BY COUNT(*) DESC, wp_client_id, transport, error_code
  `

class OutboundDeliveryRepository {
  private sequelize: Sequelize

  constructor(sequelizeInstance: Sequelize) {
    this.sequelize = sequelizeInstance
  }

  async recordAccepted(input: RecordAcceptedInput): Promise<void> {
    await this.sequelize.query(RECORD_ACCEPTED_SQL, {
      bind: {
        wpClientId: input.wpClientId,
        transport: input.transport,
        recipient: input.recipient,
        messageKind: input.messageKind,
        providerMessageId: input.providerMessageId,
        chatMessageId: input.chatMessageId,
        acceptedAt: input.acceptedAt,
      },
      type: QueryTypes.INSERT,
    })
  }

  async recordRefused(input: RecordRefusedInput): Promise<void> {
    await this.sequelize.query(RECORD_REFUSED_SQL, {
      bind: {
        wpClientId: input.wpClientId,
        transport: input.transport,
        recipient: input.recipient,
        messageKind: input.messageKind,
        errorCode: input.errorCode,
        errorTitle: truncateTitle(input.errorTitle),
        failedAt: input.failedAt,
      },
      type: QueryTypes.INSERT,
    })
  }

  async applyStatus(input: ApplyStatusInput): Promise<void> {
    const { status, timestamp } = input
    const pricing = input.pricing ?? null
    const failed = status === 'failed'

    await this.sequelize.query(APPLY_STATUS_SQL, {
      bind: {
        wpClientId: input.wpClientId,
        transport: input.transport,
        recipient: input.recipient ?? null,
        providerMessageId: input.providerMessageId,
        status,
        timestamp,
        sentAt: status === 'sent' ? timestamp : null,
        deliveredAt: status === 'delivered' ? timestamp : null,
        readAt: status === 'read' ? timestamp : null,
        failedAt: failed ? timestamp : null,
        errorCode: failed ? (input.errorCode ?? null) : null,
        errorTitle: failed ? truncateTitle(input.errorTitle) : null,
        billable: typeof pricing?.billable === 'boolean' ? pricing.billable : null,
        pricingCategory: typeof pricing?.category === 'string' ? pricing.category : null,
        pricingType: typeof pricing?.type === 'string' ? pricing.type : null,
        pricing: pricing ? JSON.stringify(pricing) : null,
        pricingStatus: pricing ? status : null,
      },
      type: QueryTypes.INSERT,
    })
  }

  async getDeliveryReport(startDate: string, endDate: string): Promise<DeliveryReportRow[]> {
    const rows = await this.sequelize.query<DeliveryReportRow>(DELIVERY_REPORT_SQL, {
      bind: { startAt: dayStart(startDate), endAt: dayEnd(endDate) },
      type: QueryTypes.SELECT,
    })

    return rows.map((row) => ({
      ...row,
      attempted: Number(row.attempted),
      delivered: Number(row.delivered),
      read: Number(row.read),
      failed: Number(row.failed),
      pending: Number(row.pending),
      billed: Number(row.billed),
      free: Number(row.free),
      pricingUnknown: Number(row.pricingUnknown),
    }))
  }

  async getFailureBreakdown(startDate: string, endDate: string): Promise<DeliveryFailureRow[]> {
    const rows = await this.sequelize.query<DeliveryFailureRow>(FAILURE_BREAKDOWN_SQL, {
      bind: { startAt: dayStart(startDate), endAt: dayEnd(endDate) },
      type: QueryTypes.SELECT,
    })

    return rows.map((row) => ({ ...row, count: Number(row.count) }))
  }
}

function truncateTitle(title: string | null | undefined): string | null {
  return title ? title.slice(0, ERROR_TITLE_MAX_LENGTH) : null
}

export default OutboundDeliveryRepository
