import * as Sentry from '@sentry/node'
import { WpClient } from '../../../../Interfaces/WpClient'
import config from '../../../../../config'
import { WpEvents } from '../../constants/WpEvents'
import { WpStates } from '../../constants/WpStates'
import { WPClientInterface } from '../../interfaces/WPClientInterface'
import { WpChatInterface } from '../../interfaces/WpChatInterface'
import { Config } from './Constants/Config'
import axios, { AxiosError } from 'axios'
import { WpClients } from '../../constants/WPClients'
import { Store } from '../../../store/Store'
import Container from '../../../../Container/Container'
import { WpChatAdapter } from './Adapters/WpChatAdapter'
import MessageRepository from '../../../../Repositories/MessageRepository'
import { MessageTypes } from '../../constants/MessageTypes'
import DateHelper from '../../../../Helpers/DateHelper'
import { ApiMessage, ApiRecipientMessage } from './Constants/ApiMessage'
import { TypingIndicatorMessage } from './Constants/TypingIndicatorMessage'
import { Interactive } from './Constants/Interactive'
import { sanitizeInteractiveForOfficial } from './Constants/InteractiveLimits'
import { ChatBotMessage } from '../../../../Types/ChatBotMessage'
import { MessagesEnum } from '../../../../Services/chatBot/MessagesEnum'
import QueueService from '../../../queue/QueueService'

export class OfficialClient implements WPClientInterface {
  private config: Config
  private status: WpStates
  private eventCallbacks: { [key: string]: Function[] } = {}
  serviceName: WpClients = WpClients.OFFICIAL
  private static instances: { [key: string]: OfficialClient } = {}
  private store: Store
  private msgQueue: QueueService = QueueService.getInstance()
  private QUEUE_NAME: string
  // Guards against a reconnect (admin socket handler) racing a boot-time retry
  // loop on the same singleton: both share this one run instead of overlapping.
  private initializingPromise: Promise<void> | null = null

  constructor(private wpClient: WpClient) {
    this.config = {
      apiKey: config.WAPI_TOKEN,
      apiUrl: config.WAPI_URL + wpClient.id + '/messages',
      timeout: 5000,
      messagingProduct: 'whatsapp',
    }

    this.store = Store.getInstance()
    this.store.getChats(wpClient.id)
    this.QUEUE_NAME = WpClients.OFFICIAL + '-msg-queue-' + this.wpClient.id
    this.msgQueue.addQueue(this.QUEUE_NAME)
    this.msgQueue.addWorker(this.QUEUE_NAME, async (data: any) => {
      const { phoneNumber, message } = data
      await new Promise((resolve) => setTimeout(resolve, 1000))
      await this.text(phoneNumber, message)
    })
  }

  getState(): Promise<WpStates> {
    return Promise.resolve(this.status)
  }

  logout(): Promise<void> {
    this.status = WpStates.UNPAIRED
    this.triggerEvent(WpEvents.DISCONNECTED)
    this.triggerEvent(WpEvents.AUTHENTICATED)
    return Promise.resolve()
  }

  public static getInstance(wpClient: WpClient): OfficialClient {
    if (!OfficialClient.instances[wpClient.id]) {
      OfficialClient.instances[wpClient.id] = new OfficialClient(wpClient)
    }

    return OfficialClient.instances[wpClient.id]
  }

  getInfo(): string {
    return this.status
  }

  getWWebVersion(): Promise<string> {
    return Promise.resolve('latest API')
  }

  // The daily PM2 restart's boot check sometimes times out against the Graph
  // API even though the line is otherwise healthy; a dedicated, longer timeout
  // plus retries absorbs that without needing `this.config.timeout` (5000, used
  // for sends) to grow.
  private static readonly API_CONNECTION_TIMEOUT_MS = 10000
  private static readonly API_CONNECTION_MAX_ATTEMPTS = 3
  private static readonly API_CONNECTION_RETRY_DELAYS_MS = [1000, 3000]

  private sleep(ms: number): Promise<void> {
    return new Promise((resolve) => setTimeout(resolve, ms))
  }

  async initialize(): Promise<void> {
    if (this.initializingPromise) {
      return this.initializingPromise
    }

    this.initializingPromise = this.runInitialize().finally(() => {
      this.initializingPromise = null
    })

    return this.initializingPromise
  }

  private async runInitialize(): Promise<void> {
    let lastError: unknown
    let connected = false

    for (let attempt = 1; attempt <= OfficialClient.API_CONNECTION_MAX_ATTEMPTS; attempt++) {
      try {
        await this.testApiConnection()
        connected = true
        break
      } catch (error) {
        lastError = error
        if (attempt < OfficialClient.API_CONNECTION_MAX_ATTEMPTS) {
          await this.sleep(OfficialClient.API_CONNECTION_RETRY_DELAYS_MS[attempt - 1])
        }
      }
    }

    if (!connected) {
      // Fail open: bring the line up anyway instead of leaving it dead until
      // someone reconnects it from the admin. Never trigger DISCONNECTED here —
      // WhatsAppClient.onDisconnected persists wpNotifications=false, which this
      // boot-check failure must not cause.
      console.error(
        `Failed to initialize WhatsApp API for line ${this.wpClient.id} after ${OfficialClient.API_CONNECTION_MAX_ATTEMPTS} attempts; bringing it up anyway`,
        lastError
      )
      Sentry.captureException(lastError)
    }

    // Triggered exactly once, outside the retry loop's try/catch, so a listener
    // (e.g. WhatsAppClient.onReady) throwing synchronously cannot be mistaken
    // for a failed connection check and cause a retry plus a duplicate READY.
    this.status = WpStates.CONNECTED
    this.triggerEvent(WpEvents.AUTHENTICATED)
    this.triggerEvent(WpEvents.READY)
    if (connected) {
      console.log('WhatsApp API connection established successfully')
    }
  }

  private async testApiConnection(): Promise<void> {
    // Test connection by making a GET request to the phone number endpoint
    // This verifies the token without sending any messages
    const phoneNumberEndpoint = config.WAPI_URL + this.wpClient.id

    return new Promise<void>((resolve, reject) => {
      axios
        .get(phoneNumberEndpoint, {
          headers: {
            Authorization: `Bearer ${this.config.apiKey}`,
            'Content-Type': 'application/json',
          },
          timeout: OfficialClient.API_CONNECTION_TIMEOUT_MS,
        })
        .then((response) => {
          console.log('API connection test successful:', response.data)
          resolve()
        })
        .catch((error) => {
          console.error('API connection test failed:', error.response?.data || error.message)
          reject(error)
        })
    })
  }

  // Design D3: the interactive list rows are hidden behind "Ver opciones" on the
  // Cloud API, so the candidate names are also spelled out, numbered, in the body
  // text. Baileys renders the same `interactive` as plain numbered text already
  // (see renderInteractiveAsText.ts), so it must not receive this body suffix.
  private static readonly BODY_TEXT_MAX = 1024
  private static readonly ELLIPSIS = '…'

  private truncateBody(value: string): string {
    if (value.length <= OfficialClient.BODY_TEXT_MAX) {
      return value
    }
    return (
      value.slice(0, OfficialClient.BODY_TEXT_MAX - OfficialClient.ELLIPSIS.length) +
      OfficialClient.ELLIPSIS
    )
  }

  private getInteractive(message: ChatBotMessage): Interactive | false {
    if (!message.interactive) {
      return false
    }

    // Only the Official (Cloud API) transport enforces these length caps: Baileys
    // has none and renders the same interactive payload as plain text, so the
    // shared message builder is free to carry full, untruncated names.
    const sanitized = sanitizeInteractiveForOfficial(message.interactive)

    if (sanitized.type === 'list' && sanitized.body) {
      const rows = (sanitized.action.sections ?? []).flatMap((section) => section.rows)
      const numberedNames = rows.map((row, index) => `${index + 1}. ${row.title}`).join('\n')
      sanitized.body = {
        ...sanitized.body,
        text: this.truncateBody(`${sanitized.body.text}\n\n${numberedNames}`),
      }
    }

    return sanitized
  }

  async sendMessage(phoneNumber: string, message: ChatBotMessage): Promise<void> {
    this.msgQueue.add(this.QUEUE_NAME, { phoneNumber, message })
  }

  async sendTypingIndicator(chatId: string, inboundMessageId: string): Promise<void> {
    const data: TypingIndicatorMessage = {
      messaging_product: this.config.messagingProduct,
      status: 'read',
      message_id: inboundMessageId,
      typing_indicator: {
        type: 'text',
      },
    }

    try {
      await axios.post(this.config.apiUrl, data, {
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${this.config.apiKey}`,
        },
        timeout: 3000,
      })
    } catch (error: any) {
      console.warn('Failed to send typing indicator:', error.response?.data ?? error.message)
    }
  }

  // Design D3: sends Meta's `request_contact_info` interactive message to a
  // Business-Scoped User ID (BSUID). There is no chat yet for this recipient
  // (the phone is unknown), so this bypasses the queue, `getChatById`, and
  // `addMessage` entirely — it is a one-off ask, not a persisted turn.
  async requestContactInfo(userId: string, bodyText: string): Promise<void> {
    const data: ApiRecipientMessage = {
      messaging_product: this.config.messagingProduct,
      recipient_type: 'individual',
      recipient: userId,
      type: 'interactive',
      interactive: {
        type: 'request_contact_info',
        body: {
          text: this.truncateBody(bodyText),
        },
        action: {
          name: 'request_contact_info',
        },
      },
    }

    try {
      const response = await axios.post(this.config.apiUrl, data, {
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${this.config.apiKey}`,
        },
        timeout: this.config.timeout,
      })
      const wamid = response.data.messages?.[0]?.id
      console.log('Contact info requested for', userId, 'wamid', wamid)
      this.recordAcceptedSend(userId, MessagesEnum.ASK_FOR_PHONE_NUMBER, wamid, null)
    } catch (error: any) {
      console.log(error.response?.data)
      this.recordRefusedSend(userId, MessagesEnum.ASK_FOR_PHONE_NUMBER, error)
      throw error
    }
  }

  // Runs on the send path without being awaited, and app.ts exits the process on
  // an unhandled rejection: everything, including resolving the repository, must
  // stay inside this try. Only error.message is logged because Sequelize errors
  // carry the SQL and its bindings.
  private async writeDelivery(write: () => Promise<void>): Promise<void> {
    try {
      await write()
    } catch (error: any) {
      console.error('Outbound delivery record failed:', error?.message)
    }
  }

  private recordAcceptedSend(
    recipient: string,
    messageKind: string,
    providerMessageId: string | undefined,
    chatMessageId: string | null
  ): void {
    this.writeDelivery(async () => {
      if (!providerMessageId) {
        console.warn('Outbound message accepted without a provider id, not recorded:', messageKind)
        return
      }
      await Container.getOutboundDeliveryRepository().recordAccepted({
        wpClientId: this.wpClient.id,
        transport: this.serviceName,
        recipient,
        messageKind,
        providerMessageId,
        chatMessageId,
        acceptedAt: DateHelper.unix(),
      })
    })
  }

  private recordRefusedSend(recipient: string, messageKind: string, error: unknown): void {
    this.writeDelivery(async () => {
      if (!axios.isAxiosError(error)) {
        return
      }
      await Container.getOutboundDeliveryRepository().recordRefused({
        wpClientId: this.wpClient.id,
        transport: this.serviceName,
        recipient,
        messageKind,
        errorCode: this.getRefusalCode(error),
        errorTitle: error.response?.data?.error?.message ?? null,
        failedAt: DateHelper.unix(),
      })
    })
  }

  private getRefusalCode(error: AxiosError<any>): string {
    if (error.response) {
      const providerCode = error.response.data?.error?.code
      return String(providerCode ?? `http_${error.response.status}`)
    }
    return error.code === 'ECONNABORTED' || error.code === 'ETIMEDOUT' ? 'timeout' : 'network'
  }

  async text(phoneNumber: string, message: ChatBotMessage): Promise<void> {
    const phone = phoneNumber.replace('@c.us', '')
    return new Promise<void>(async (resolve, reject) => {
      const interactive = this.getInteractive(message)
      let data: ApiMessage = {
        messaging_product: this.config.messagingProduct,
        to: phone,
        type: interactive ? 'INTERACTIVE' : 'TEXT',
        text: {
          body: message.message,
        },
      }
      if (interactive) {
        data = { ...data, interactive }
      }

      const client = this.store.findClientById(phone)
      const chat = await this.store.getChatById(this.wpClient.id, client?.id ?? phone, client?.name)

      axios
        .post(this.config.apiUrl, data, {
          headers: {
            'Content-Type': 'application/json',
            Authorization: `Bearer ${this.config.apiKey}`,
          },
          timeout: this.config.timeout,
        })
        .then((response) => {
          const wamid = response.data.messages[0]?.id
          // When outboundId is set (chatbot turn replies), it is used as the
          // persisted row id so this write and TurnSupport.recordOutboundMessage
          // converge on one whatsapp_messages row; the wamid is then only
          // logged, not stored — messageId must not be assumed to always be a
          // wamid.
          const msgId = message.outboundId ?? wamid ?? DateHelper.unix()
          console.log('Message sent', message.id, 'to', phone, 'wamid', wamid, 'stored as', msgId)
          MessageRepository.addMessage(this.wpClient.id, chat.id, {
            id: msgId,
            created_at: DateHelper.unix(),
            type: MessageTypes.TEXT,
            body: message.message,
            fromMe: true,
            interactive: interactive ? interactive : null,
            interactiveReply: null,
          })
          resolve()
          this.recordAcceptedSend(phone, message.id, wamid, msgId)
        })
        .catch((error) => {
          console.log(error.response?.data)
          reject(error)
          this.recordRefusedSend(phone, message.id, error)
        })
    })
  }

  on(event: WpEvents, callback: (...args: any) => void): void {
    if (!this.eventCallbacks[event]) {
      this.eventCallbacks[event] = []
    }
    this.eventCallbacks[event].push(callback)

    const callbackCount = this.eventCallbacks[event].length
    if (callbackCount > 1) {
      const details = {
        wpClientId: this.wpClient.id,
        event,
        callbackCount,
        at: new Date().toISOString(),
      }
      console.warn('[OfficialClientDuplicateListener]', JSON.stringify(details))
      Sentry.captureMessage('OfficialClient: duplicate event registration', {
        level: 'warning',
        extra: details,
      })
    }
  }

  removeAllListeners(): void {
    this.eventCallbacks = {}
  }

  async getChatById(chatId: string): Promise<WpChatInterface> {
    const chat = await this.store.getChatById(this.wpClient.id, chatId)
    if (chat) {
      const wpChat = new WpChatAdapter(this, chat.id)
      return Promise.resolve(wpChat)
    } else {
      return Promise.reject('Chat not found')
    }
  }

  public triggerEvent(event: WpEvents, ...args: any[]): void {
    if (this.eventCallbacks[event]) {
      this.eventCallbacks[event].forEach((callback) => callback(...args))
    }
  }
}
