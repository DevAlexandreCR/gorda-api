import { Request, Response, Router } from 'express'
import dayjs from 'dayjs'
import utc from 'dayjs/plugin/utc'
import Container from '../../../Container/Container'
import { requireAuth, requireStaffToken } from '../../../Middlewares/Authorization'
import ChatRepository from '../../../Repositories/ChatRepository'
import MessageRepository from '../../../Repositories/MessageRepository'
import SessionRepository from '../../../Repositories/SessionRepository'
import { SessionStatuses } from '../../../Types/SessionStatuses'
import { completeMetaEmbeddedSignup } from '../../../Services/whatsapp/MetaEmbeddedSignup'

dayjs.extend(utc)

const MAX_REPORT_DAYS = 92

function isReportDate(value: unknown): value is string {
  return (
    typeof value === 'string' &&
    /^\d{4}-\d{2}-\d{2}$/.test(value) &&
    dayjs.utc(value).format('YYYY-MM-DD') === value
  )
}

function reportRangeError(startDate: string, endDate: string): string | null {
  const days = dayjs.utc(endDate).diff(dayjs.utc(startDate), 'day') + 1
  if (days < 1) return 'endDate must not be before startDate'
  if (days > MAX_REPORT_DAYS) return `The date range cannot exceed ${MAX_REPORT_DAYS} days`
  return null
}

const controller = Router()

controller.post('/embedded-signup', requireStaffToken, async (req: Request, res: Response) => {
  const code = req.body?.code
  if (typeof code !== 'string' || !code.trim() || code.length > 4096) {
    return res.status(400).json({ success: false, message: 'Invalid Meta signup code', data: {} })
  }
  try {
    const phone = await completeMetaEmbeddedSignup(code)
    return res.status(200).json({ success: true, data: phone })
  } catch {
    console.error('Meta Embedded Signup failed')
    return res
      .status(502)
      .json({ success: false, message: 'Meta Embedded Signup failed', data: {} })
  }
})

controller.use(requireAuth)

controller.get('/delivery-report', async (req: Request, res: Response) => {
  const { startDate, endDate } = req.query
  if (!isReportDate(startDate) || !isReportDate(endDate)) {
    return res.status(400).json({
      success: false,
      message: 'startDate and endDate are required as valid YYYY-MM-DD dates',
      data: {},
    })
  }

  const rangeError = reportRangeError(startDate, endDate)
  if (rangeError) {
    return res.status(400).json({ success: false, message: rangeError, data: {} })
  }

  try {
    const repository = Container.getOutboundDeliveryRepository()
    const [rows, failures] = await Promise.all([
      repository.getDeliveryReport(startDate, endDate),
      repository.getFailureBreakdown(startDate, endDate),
    ])

    return res.status(200).json({
      success: true,
      data: { rows, failures },
    })
  } catch (error) {
    console.error('Error fetching whatsapp delivery report:', (error as Error).message)
    return res.status(500).json({
      success: false,
      message: 'Internal server error',
      data: {},
    })
  }
})

controller.get('/clients/:wpClientId/chats', async (req: Request, res: Response) => {
  try {
    const chats = await ChatRepository.listChats(req.params.wpClientId)

    return res.status(200).json({
      success: true,
      data: { chats },
    })
  } catch (error) {
    console.error('Error fetching whatsapp chats:', error)
    return res.status(500).json({
      success: false,
      message: 'Internal server error',
      data: {},
    })
  }
})

controller.get(
  '/clients/:wpClientId/chats/:chatId/messages',
  async (req: Request, res: Response) => {
    try {
      const messages = await MessageRepository.listMessages(
        req.params.wpClientId,
        req.params.chatId
      )

      return res.status(200).json({
        success: true,
        data: { messages },
      })
    } catch (error) {
      console.error('Error fetching whatsapp messages:', error)
      return res.status(500).json({
        success: false,
        message: 'Internal server error',
        data: {},
      })
    }
  }
)

controller.patch('/clients/:wpClientId/chats/:chatId', async (req: Request, res: Response) => {
  try {
    const archived = req.body?.archived

    if (typeof archived !== 'boolean') {
      return res.status(400).json({
        success: false,
        message: 'archived must be a boolean',
        data: {},
      })
    }

    const chat = await ChatRepository.updateChat(req.params.wpClientId, req.params.chatId, {
      archived,
    })

    if (!chat) {
      return res.status(404).json({
        success: false,
        message: 'Chat not found',
        data: {},
      })
    }

    return res.status(200).json({
      success: true,
      data: { chat },
    })
  } catch (error) {
    console.error('Error updating whatsapp chat:', error)
    return res.status(500).json({
      success: false,
      message: 'Internal server error',
      data: {},
    })
  }
})

controller.patch('/sessions/:sessionId', async (req: Request, res: Response) => {
  try {
    const status = req.body?.status as SessionStatuses | undefined

    if (!status) {
      return res.status(400).json({
        success: false,
        message: 'status is required',
        data: {},
      })
    }

    if (status !== SessionStatuses.SUPPORT) {
      return res.status(400).json({
        success: false,
        message: 'Only SUPPORT status updates are currently supported',
        data: {},
      })
    }

    const session = await SessionRepository.claimSupport(req.params.sessionId)

    if (!session) {
      return res.status(404).json({
        success: false,
        message: 'Session not found',
        data: {},
      })
    }

    return res.status(200).json({
      success: true,
      data: { session },
    })
  } catch (error) {
    console.error('Error updating whatsapp session:', error)
    return res.status(500).json({
      success: false,
      message: 'Internal server error',
      data: {},
    })
  }
})

export default controller
