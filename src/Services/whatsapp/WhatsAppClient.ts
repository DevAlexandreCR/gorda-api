import * as Sentry from '@sentry/node'
import { Server as SocketIOServer } from 'socket.io'
import ChatBot from '../chatBot/ChatBot'
import { DataSnapshot } from 'firebase-admin/lib/database'
import * as Messages from '../chatBot/Messages'
import { Store } from '../store/Store'
import config from '../../../config'
import { WpNotificationType } from '../../Interfaces/WpNotificationType'
import WpNotificationRepository from '../../Repositories/WpNotificationRepository'
import { EmitEvents } from './EmitEvents'
import { LoadingType } from '../../Interfaces/LoadingType'
import SettingsRepository from '../../Repositories/SettingsRepository'
import ServiceRepository from '../../Repositories/ServiceRepository'
import Service from '../../Models/Service'
import { WpClient } from '../../Interfaces/WpClient'
import Session from '../../Models/Session'
import { ServiceInterface } from '../../Interfaces/ServiceInterface'
import { NotificationType } from '../../Types/NotificationType'
import { MessagesEnum } from '../chatBot/MessagesEnum'
import { ChatBotMessage } from '../../Types/ChatBotMessage'
import { WpStates } from './constants/WpStates'
import { WpEvents } from './constants/WpEvents'
import { WPClientInterface } from './interfaces/WPClientInterface'
import { WpMessageInterface } from './interfaces/WpMessageInterface'
import { ClientFactory } from './ClientFactory'
import { WpClients } from './constants/WPClients'
import { MessageTypes } from './constants/MessageTypes'
import MessageHelper from '../../Helpers/MessageHelper'
import DateHelper from '../../Helpers/DateHelper'
import InboundMessageMetrics from './monitoring/InboundMessageMetrics'
import { InboundMessagePolicy } from './policies/InboundMessagePolicy'
import InboundMessageDedupCache from './policies/InboundMessageDedupCache'
import { isDebounceableMsg } from './policies/DebounceableMessagePolicy'
import {
  getConversationTurnQueueName,
  registerConversationTurnQueue,
} from '../chatBot/turns/ConversationTurnQueue'
import { processConversationTurn } from '../chatBot/turns/ConversationTurnProcessor'
import IgnoredInboundMessageAuditRepository from '../../Repositories/IgnoredInboundMessageAuditRepository'
import ChatIdHelper from '../../Helpers/ChatIdHelper'
import MessageRepository from '../../Repositories/MessageRepository'
import DatabaseService from '../firebase/Database'
import { VehicleSnapshot } from '../chatBot/Messages'
import { resolveDriverCurrentVehicle } from '../drivers/DriverVehicleResolver'
import { interactiveReplyId } from './interactive/interactiveReplyId'
import { promoteTextPick } from './interactive/promoteTextPick'
import { WpMessage } from '../../Types/WpMessage'
import { classifyServiceAction } from '../chatBot/serviceActions/ServiceActionClassifier'
import { resolveActiveService } from '../chatBot/serviceActions/ActiveServiceResolver'
import { executeServiceAction, SendMessage } from '../chatBot/serviceActions/ServiceActionExecutor'
import { invalidateRebookTicket } from '../chatBot/serviceActions/RebookTicketStore'

export class WhatsAppClient {
  public client: WPClientInterface
  private socket: SocketIOServer | null = null
  private chatBot: ChatBot
  private store: Store = Store.getInstance()
  private wpClient: WpClient
  private offServiceChanged?: () => void
  public deleting = false
  public starting = false

  // Design D13 (task 7.6): bounds the set of canceled-service ids already announced
  // through announceSessionlessCancellation, so the RTDB listener firing more than once
  // for the same write (or a late `canceled`/`modified` duplicate) never sends CANCELED
  // twice. Per-instance, like the rest of this class's in-memory state — lost on restart,
  // which only degrades to re-announcing a stale cancellation once (same trade-off as the
  // re-book ticket, design D9).
  private readonly announcedCanceledServiceIds = new Set<string>()
  private static readonly MAX_ANNOUNCED_CANCELED_SERVICE_IDS = 500

  constructor(client: WpClient) {
    this.wpClient = client
  }

  initClient(): void {
    this.client = ClientFactory.build(this.wpClient)
    this.client.removeAllListeners()
    this.client.on(WpEvents.QR_RECEIVED, this.onQR)
    this.client.on(WpEvents.READY, this.onReady)
    this.client.on(WpEvents.AUTHENTICATED, this.onAuth)
    this.client.on(WpEvents.AUTHENTICATION_FAILURE, this.onAuthFailure)
    this.client.on(WpEvents.STATE_CHANGED, this.onStateChanged)
    this.client.on(WpEvents.DISCONNECTED, this.onDisconnected)
    this.client.on(WpEvents.LOADING_SCREEN, this.onLoadingScreen)
    this.client.on(WpEvents.MESSAGE_RECEIVED, this.onMessageReceived)

    this.init(false)
      .then(async () => {
        this.client
          .getWWebVersion()
          .then((version) => console.log('wweb version', version))
          .catch((e) => console.log('Error getting the version', e.message))
        console.log('authenticated after init server', this.wpClient.alias)
        this.starting = false
      })
      .catch((e) => {
        this.starting = false
        console.log(e.message)
        Sentry.captureException(e)
      })
  }

  setSocket(socket: SocketIOServer): void {
    this.socket = socket
  }

  thereIsSocket(): boolean {
    return this.socket !== null
  }

  // Public accessor so the conversation-turn processor (task 3.6), which runs
  // outside this class, can reach the live ChatBot/Session for a queued turn's
  // wpClientId (design D6: the worker needs the in-process ChatBot.sessions map).
  getChatBot(): ChatBot {
    return this.chatBot
  }

  onReady = (): void => {
    WpNotificationRepository.offNotifications(this.wpClient.id)
    // Detach the previously registered service-change listener (if any) before anything
    // else, so onReady re-firing on reconnect never leaves more than one live listener on
    // the services query (design D7).
    if (this.offServiceChanged) this.offServiceChanged()
    this.chatBot = new ChatBot(this.client, this.wpClient.id)
    // Register the per-WpClient conversation-turn queue + worker right after ChatBot
    // construction (design D6): the turn processor resolves this.chatBot through
    // Store when a queued job wakes up, so it must already exist. onReady re-fires
    // on reconnect; registerConversationTurnQueue is idempotent
    // (task 1.2/3.1), so this never registers a second worker on the same queue.
    registerConversationTurnQueue(this.wpClient.id, processConversationTurn)
    console.log(
      'conversation-turn worker registered',
      this.wpClient.alias,
      getConversationTurnQueueName(this.wpClient.id)
    )
    this.chatBot.sync()
    WpNotificationRepository.onServiceAssigned(this.wpClient.id, this.serviceAssigned)
    WpNotificationRepository.onDriverArrived(this.wpClient.id, this.driverArrived)
    WpNotificationRepository.onNewService(this.wpClient.id, this.onNewService)
    WpNotificationRepository.onServiceCanceled(this.wpClient.id, this.serviceCanceled)
    WpNotificationRepository.onServiceTerminated(this.wpClient.id, this.serviceTerminated)
    this.offServiceChanged = ServiceRepository.onServiceChanged(this.serviceChanged)
    if (this.socket) this.socket.to(this.wpClient.id).emit(WpEvents.READY)
    console.log(this.client.getInfo())
  }

  onQR = (qr: string): void => {
    if (this.socket) this.socket.to(this.wpClient.id).emit(WpEvents.QR_RECEIVED, qr)
    console.log('sending qr code..', this.wpClient.alias, qr)
  }

  onAuth = (): void => {
    console.log('authentication successfully!', this.wpClient.alias)
  }

  onMessageReceived = async (msg: WpMessageInterface): Promise<void> => {
    try {
      console.log(
        'Message received',
        this.wpClient.alias,
        msg.type,
        msg.from,
        msg.body.substring(0, 50)
      )

      if (this.client.serviceName !== WpClients.OFFICIAL) {
        const shouldProcess = await this.shouldProcessInboundMessage(msg)
        if (!shouldProcess) return
      }

      if (this.wpClient.full) {
        await this.sendMessage(msg.from, Messages.getSingleMessage(MessagesEnum.FULL_CLIENT)).catch(
          (e) =>
            console.log(
              'sendMessage FULL_CLIENT Error',
              this.wpClient.alias,
              msg.from,
              JSON.stringify(e)
            )
        )
      } else {
        if (this.client.serviceName !== WpClients.OFFICIAL) {
          await promoteTextPick(this.wpClient.id, msg.from, msg)

          const chat = await msg.getChat()
          const contact = await chat.getContact().catch(() => null)
          const normalizedChatId = ChatIdHelper.normalize(msg.from)
          const profileName =
            contact?.pushname ||
            this.store.findClientById(normalizedChatId)?.name ||
            `Chat ${normalizedChatId}`
          const storedChat = await this.store.getChatById(this.wpClient.id, msg.from, profileName)

          await MessageRepository.addMessage(
            this.wpClient.id,
            storedChat.id,
            {
              id: msg.id,
              created_at: msg.timestamp,
              type: msg.type,
              body:
                msg.type === MessageTypes.INTERACTIVE
                  ? (interactiveReplyId(msg.interactiveReply) ?? msg.body)
                  : msg.body,
              fromMe: false,
              location: msg.location ?? null,
              interactive: null,
              interactiveReply: msg.interactiveReply,
            },
            {
              clientName: profileName,
              processed: false,
            }
          )
        }

        // Design D9/D13 (task 7.4): button replies and text from a chat with no active
        // session are classified for a service action here, before isProcessableMsg —
        // there is no turn pipeline for these chats, so each message stands on its own.
        // A chat with an active session skips this (returns false below) and keeps going
        // through the conversation-turn queue, where TurnDispatcher classifies the merged
        // turn instead. A recognized action is executed without ever creating a session.
        if (await this.runServiceActionStep(msg)) {
          return
        }

        // initClient() registers this listener before onReady assigns this.chatBot,
        // so a restart can deliver queued/offline messages before the chatbot exists.
        // Skip chatbot processing in that case instead of dereferencing it: the
        // message is already persisted above with processed: false, so onReady's
        // boot sweep (Session.enqueueBootSweepTurn) picks it up once sessions sync.
        if (!this.chatBot) {
          console.warn(
            'onMessageReceived: chatBot not ready yet, message queued for boot sweep',
            this.wpClient.alias,
            msg.from
          )
        } else if (this.isProcessableMsg(msg)) {
          if (isDebounceableMsg(msg)) {
            this.client
              .sendTypingIndicator(msg.from, msg.id)
              .catch((e) =>
                console.warn('sendTypingIndicator error', this.wpClient.alias, e.message)
              )
          }
          await this.chatBot.processMessage(msg).catch((e) => console.log(e.message))
        }
      }
    } catch (e) {
      const error = e as Error
      console.log('onMessageReceived Error', this.wpClient.alias, error.message)
      Sentry.captureException(error)
    }
  }

  // Design D9/D13 (task 7.4): classifies and, when recognized, executes a service action
  // for a message from a chat with no active session (button replies and text alike —
  // see onMessageReceived's call site). Returns false, doing nothing, when the line has
  // neither chatBot nor assistant enabled (spec "Line without a bot mode"), when the
  // message type cannot carry an action, when a session already exists (TurnDispatcher
  // owns that case instead), when the message does not classify as an action at all, or
  // — fix F7 — when it classifies but executeServiceAction reports `handled: false` (an
  // INSIST tap with no active service and no live re-book ticket, spec "Too late"): in
  // every one of those cases the message falls straight through to the unchanged
  // isProcessableMsg path instead of being swallowed here.
  private async runServiceActionStep(msg: WpMessageInterface): Promise<boolean> {
    if (!this.wpClient.chatBot && !this.wpClient.assistant) {
      return false
    }

    if (msg.type !== MessageTypes.INTERACTIVE && msg.type !== MessageTypes.TEXT) {
      return false
    }

    const normalizedChatId = ChatIdHelper.normalize(msg.from)
    if (this.chatBot?.findSessionByChatId(normalizedChatId)) {
      return false
    }

    const action = classifyServiceAction(this.toClassifierMessage(msg))
    if (!action) {
      return false
    }

    const serviceId = await resolveActiveService(this.wpClient.id, normalizedChatId)
    const sendMessage: SendMessage = async (message) => {
      if (message.enabled) {
        await this.sendMessage(normalizedChatId, message)
      }
    }

    const handled = await executeServiceAction(action, serviceId, undefined, sendMessage, {
      wpClientId: this.wpClient.id,
      chatId: normalizedChatId,
      messageId: this.resolveInboundMessageId(msg.id),
      hasSession: false,
    })

    if (!handled) {
      return false
    }

    await MessageRepository.markProcessed(this.wpClient.id, msg.id)

    return true
  }

  private toClassifierMessage(msg: WpMessageInterface): WpMessage {
    return {
      created_at: msg.timestamp,
      id: msg.id,
      type: msg.type,
      msg: msg.body,
      processed: false,
      location: msg.location ?? null,
      interactiveReply: msg.interactiveReply,
      interactive: null,
      fromMe: false,
    }
  }

  private async shouldProcessInboundMessage(msg: WpMessageInterface): Promise<boolean> {
    const messageId = this.resolveInboundMessageId(msg.id)
    const provider = this.client.serviceName
    const policyDecision = InboundMessagePolicy.evaluate(msg.timestamp)
    const maxAgeMinutes = Number(config.INBOUND_MESSAGE_MAX_AGE_MINUTES) || 120

    if (
      policyDecision.reason === 'invalid_timestamp_processed' ||
      policyDecision.reason === 'future_timestamp_processed'
    ) {
      InboundMessageMetrics.increment({
        provider,
        wpClientId: this.wpClient.id,
        reason: policyDecision.reason,
      })
      console.log(
        '[InboundMessageTimestampAnomaly]',
        JSON.stringify({
          provider,
          wpClientId: this.wpClient.id,
          messageId,
          from: msg.from,
          reason: policyDecision.reason,
          rawTimestamp: msg.timestamp ?? null,
          normalizedTimestamp: policyDecision.normalizedTimestamp,
          ageMinutes: policyDecision.ageMinutes,
          maxAgeMinutes,
          at: new Date().toISOString(),
        })
      )
    }

    if (policyDecision.action === 'ignore') {
      InboundMessageMetrics.increment({
        provider,
        wpClientId: this.wpClient.id,
        reason: 'old_message',
      })
      await IgnoredInboundMessageAuditRepository.recordIgnoredEvent({
        wpClientId: this.wpClient.id,
        provider,
        messageId,
        chatId: msg.from,
        rawTimestamp: msg.timestamp ?? null,
        messageType: msg.type,
        reason: 'old_message',
        messageAgeMinutes: policyDecision.ageMinutes,
        messageTimestamp: policyDecision.normalizedTimestamp,
      })
      console.log(
        '[InboundMessageIgnored]',
        JSON.stringify({
          provider,
          wpClientId: this.wpClient.id,
          messageId,
          from: msg.from,
          reason: 'old_message',
          rawTimestamp: msg.timestamp ?? null,
          normalizedTimestamp: policyDecision.normalizedTimestamp,
          ageMinutes: policyDecision.ageMinutes,
          maxAgeMinutes,
          at: new Date().toISOString(),
        })
      )
      return false
    }

    const dedupDecision = await InboundMessageDedupCache.evaluate(this.wpClient.id, messageId)
    if (dedupDecision.action === 'ignore') {
      InboundMessageMetrics.increment({
        provider,
        wpClientId: this.wpClient.id,
        reason: 'duplicate_message',
      })
      await IgnoredInboundMessageAuditRepository.recordIgnoredEvent({
        wpClientId: this.wpClient.id,
        provider,
        messageId,
        chatId: msg.from,
        rawTimestamp: msg.timestamp ?? null,
        messageType: msg.type,
        reason: 'duplicate_message',
        messageAgeMinutes: policyDecision.ageMinutes,
        messageTimestamp: policyDecision.normalizedTimestamp,
      })
      console.log(
        '[InboundMessageIgnored]',
        JSON.stringify({
          provider,
          wpClientId: this.wpClient.id,
          messageId,
          from: msg.from,
          reason: 'duplicate_message',
          rawTimestamp: msg.timestamp ?? null,
          normalizedTimestamp: policyDecision.normalizedTimestamp,
          ageMinutes: policyDecision.ageMinutes,
          maxAgeMinutes,
          at: new Date().toISOString(),
        })
      )
      return false
    }

    await InboundMessageDedupCache.recordProcessed(this.wpClient.id, messageId, provider)

    return true
  }

  private resolveInboundMessageId(messageId?: string): string {
    if (messageId && messageId.trim()) return messageId.trim()
    return `unknown-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`
  }

  isProcessableMsg(msg: WpMessageInterface): boolean {
    // Reject stickers outright
    if (msg.type == MessageTypes.STICKER) return false

    // The unconditional courtesy filter only applies to the deterministic `assistant`
    // line (LocationAssistantFlow: pin -> reference name -> comment). That flow is rigid
    // and would swallow a stray "gracias" as the reference or the comment, even mid-flow.
    if (
      this.wpClient.assistant &&
      msg.type == MessageTypes.TEXT &&
      MessageHelper.isCourtesyMessage(msg.body)
    )
      return false

    const session = this.chatBot.findSessionByChatId(msg.from)

    // On the agent-driven `chatBot` line, once a session exists TurnDispatcher itself
    // judges acknowledgment vs. new intent (design D7). Before any session exists, apply
    // the same courtesy filter as the assistant line, so "gracias" after a finished ride
    // does not open a new session.
    if (
      this.wpClient.chatBot &&
      !session &&
      msg.type == MessageTypes.TEXT &&
      MessageHelper.isCourtesyMessage(msg.body)
    )
      return false

    if (session && this.isMessageTypeSupported(msg.type)) return true
    if (this.wpClient.assistant) return msg.type === MessageTypes.LOCATION
    if (this.wpClient.chatBot) {
      return (
        msg.type == MessageTypes.LOCATION ||
        (msg.type == MessageTypes.TEXT && !msg.isStatus && !msg.from.includes('-'))
      )
    }

    return false
  }

  isMessageTypeSupported(msgType: MessageTypes): boolean {
    return (
      msgType === MessageTypes.TEXT ||
      msgType === MessageTypes.LOCATION ||
      msgType === MessageTypes.INTERACTIVE
    )
  }

  onDisconnected = async (reason: string | WpStates): Promise<void> => {
    console.log('Client disconnected ', this.wpClient.alias, reason)
    if (!this.deleting) {
      await SettingsRepository.enableWpNotifications(this.wpClient.id, false)
    }
    if (this.socket) this.socket.to(this.wpClient.id).emit(WpEvents.DISCONNECTED, reason)
    if (reason === EmitEvents.NAVIGATION)
      await this.client.logout().catch((e) => {
        WpNotificationRepository.offNotifications(this.wpClient.id)
        console.log('destroy ', this.wpClient.alias, e.message)
        this.socket?.emit(EmitEvents.FAILURE, e.message)
        Sentry.captureException(e)
      })
  }

  onAuthFailure = (message: string): void => {
    if (this.socket) this.socket.to(this.wpClient.id).emit(WpEvents.AUTHENTICATION_FAILURE, message)
    console.log(WpEvents.AUTHENTICATION_FAILURE, this.wpClient.alias, message)
  }

  onLoadingScreen = (percent: string, message: string): void => {
    const loading: LoadingType = {
      percent: percent,
      message: message,
    }
    if (this.socket) this.socket.to(this.wpClient.id).emit(WpEvents.LOADING_SCREEN, loading)
    console.log(WpEvents.LOADING_SCREEN, this.wpClient.alias, percent, message)
  }

  onStateChanged = (waState: WpStates): void => {
    if (this.socket) this.socket.to(this.wpClient.id).emit(EmitEvents.GET_STATE, waState)
    console.log(WpEvents.STATE_CHANGED, this.wpClient.alias, waState)
  }

  init = async (web = true): Promise<void> => {
    this.starting = true
    console.log('initializing whatsapp client...', this.wpClient.alias)
    if (this.socket) this.socket.to(this.wpClient.id).emit(EmitEvents.GET_STATE, WpStates.OPENING)
    return this.client.initialize()
  }

  getState = (): void => {
    this.client
      .getState()
      .then((state) => {
        if (this.socket) this.socket.to(this.wpClient.id).emit(EmitEvents.GET_STATE, state)
      })
      .catch((e) => {
        console.log(EmitEvents.GET_STATE, this.wpClient.alias, e.message)
        if (this.socket)
          this.socket.to(this.wpClient.id).emit(EmitEvents.GET_STATE, WpStates.UNPAIRED)
      })
  }

  serviceAssigned = async (snapshot: DataSnapshot): Promise<void> => {
    const notification: WpNotificationType = snapshot.val()
    if (notification.driver_id != null && notification.wp_client_id == this.wpClient.id) {
      const serviceId = snapshot.key ?? ''
      const vehicle = await this.readServiceVehicleSnapshot(serviceId)
      const msg = Messages.serviceAssigned(vehicle)
      if (msg.enabled) {
        await this.sendMessage(notification.client_id, msg).then(() => {
          WpNotificationRepository.deleteNotification('assigned', serviceId)
        })
      } else {
        await WpNotificationRepository.deleteNotification('assigned', serviceId)
      }
    } else {
      console.error('can not send message cause driver id is not set', notification, this.wpClient)
    }
  }

  private readServiceVehicleSnapshot = async (serviceId: string): Promise<VehicleSnapshot> => {
    try {
      const vehicleSnap = await DatabaseService.dbServices().child(serviceId).child('vehicle').get()
      if (vehicleSnap.exists()) {
        const v = vehicleSnap.val() as {
          plate?: string
          color?: { name: string; hex?: string } | null
        }
        if (v?.plate) {
          return { plate: v.plate, color: v.color ?? null }
        }
      }
    } catch (e) {
      console.error('readServiceVehicleSnapshot error', serviceId, e)
    }
    // fallback: read from driver in store (pre-snapshot-era services or missing snapshot)
    const serviceSnap = await DatabaseService.dbServices().child(serviceId).get()
    const driverId: string | null = serviceSnap.exists()
      ? (serviceSnap.val()?.driver_id ?? null)
      : null
    if (driverId) {
      const vehicle = await resolveDriverCurrentVehicle(driverId)
      return { plate: vehicle?.plate ?? '', color: vehicle?.color ?? null }
    }
    return { plate: '', color: null }
  }

  driverArrived = async (snapshot: DataSnapshot): Promise<void> => {
    const notification: WpNotificationType = snapshot.val()
    const msg = Messages.getSingleMessage(MessagesEnum.DRIVER_ARRIVED)
    if (msg.enabled) {
      await this.sendMessage(notification.client_id, msg).then(() => {
        WpNotificationRepository.deleteNotification('arrived', snapshot.key ?? '')
      })
    } else {
      await WpNotificationRepository.deleteNotification('arrived', snapshot.key ?? '')
    }
  }

  serviceCanceled = async (snapshot: DataSnapshot): Promise<void> => {
    const notification: WpNotificationType = snapshot.val()
    const msg = Messages.getSingleMessage(MessagesEnum.CANCELED)
    if (msg.enabled) {
      await this.sendMessage(notification.client_id, msg).then(() => {
        WpNotificationRepository.deleteNotification(Service.STATUS_CANCELED, snapshot.key ?? '')
      })
    } else {
      await WpNotificationRepository.deleteNotification(Service.STATUS_CANCELED, snapshot.key ?? '')
    }
  }

  serviceTerminated = async (snapshot: DataSnapshot): Promise<void> => {
    const notification: WpNotificationType = snapshot.val()
    const msg = Messages.completedService()
    if (msg.enabled) {
      await this.sendMessage(notification.client_id, msg).then(() => {
        WpNotificationRepository.deleteNotification(Service.STATUS_TERMINATED, snapshot.key ?? '')
      })
    } else {
      await WpNotificationRepository.deleteNotification(
        Service.STATUS_TERMINATED,
        snapshot.key ?? ''
      )
    }
  }

  onNewService = async (snapshot: DataSnapshot): Promise<void> => {
    // Fix F2: this notification fires for every new service on this line,
    // bot-booked or operator/admin-created alike (the one WhatsAppClient service
    // event that observes the latter) — so it drops any live re-book ticket
    // (design D13) before the booking-path invalidation in ServiceBooking.bookService
    // could otherwise be bypassed by a service created outside that function.
    // Done synchronously, ahead of the 2s send delay below, to close the window.
    const earlyNotification: WpNotificationType = snapshot.val()
    invalidateRebookTicket(earlyNotification.wp_client_id, earlyNotification.client_id)

    setTimeout(async () => {
      const notification: WpNotificationType = snapshot.val()
      this.cancelTimeout(snapshot.key!!, notification.client_id)
      const msg = Messages.getSingleMessage(MessagesEnum.SERVICE_CREATED)
      if (msg.enabled) {
        await this.sendMessage(notification.client_id, msg).then(() => {
          WpNotificationRepository.deleteNotification('new', snapshot.key ?? '')
        })
      } else {
        await WpNotificationRepository.deleteNotification('new', snapshot.key ?? '')
      }
    }, 2000)
  }

  cancelTimeout = (serviceId: string, clientId: string): void => {
    setTimeout(async () => {
      await ServiceRepository.findServiceStatusById(serviceId)
        .then(async (status) => {
          if (status === Service.STATUS_PENDING) {
            const msg = Messages.getSingleMessage(MessagesEnum.ASK_FOR_CANCEL)
            if (msg.enabled) {
              await this.sendMessage(clientId, msg)
            }
          }
        })
        .catch((e) => console.log('cancelTimeout Error', this.wpClient.alias, e.message))
    }, config.CANCEL_TIMEOUT as number)
  }

  logout = async (): Promise<void> => {
    await this.client
      .logout()
      .then(async () => {
        console.log('logout successfully', this.wpClient.alias)
        WpNotificationRepository.offNotifications(this.wpClient.id)
        if (this.socket) this.socket.to(this.wpClient.id).emit('destroy')
      })
      .catch((e) => {
        console.log('logout: ', this.wpClient.alias, e)
        Sentry.captureException(e)
        if (this.socket) this.socket.to(this.wpClient.id).emit(EmitEvents.FAILURE, e.message)
      })
  }

  setWpClient(client: WpClient): void {
    this.wpClient.wpNotifications = client.wpNotifications
    this.wpClient.chatBot = client.chatBot
    this.wpClient.assistant = client.assistant
    this.wpClient.service = client.service ?? WpClients.BAILEYS
    this.wpClient.full = client.full
  }

  serviceChanged = async (snapshot: DataSnapshot): Promise<void> => {
    if (!this.wpClient.chatBot && !this.wpClient.assistant) return Promise.resolve()
    const service = new Service()
    Object.assign(service, snapshot.val() as ServiceInterface)

    let session = this.chatBot.findSessionByChatId(service.client_id)

    if (!session) {
      await this.announceSessionlessCancellation(service)
      return Promise.resolve()
    }

    let message: ChatBotMessage | false = false
    let mustSend: boolean = false
    let msg: ChatBotMessage

    switch (service.status) {
      case Service.STATUS_IN_PROGRESS:
        if (!service.metadata) {
          if (session.notifications.assigned) {
            await session.setStatus(Session.STATUS_SERVICE_IN_PROGRESS)
            break
          }
          // Claim the flag synchronously (before the first await) so a concurrent
          // invocation on the same tick already sees it set (design Decision 2).
          // The claim is persisted before the status write (design D6) so the status
          // update's realtime `modified` event can never carry a stale `assigned: false`.
          const claim = session.setNotification(NotificationType.assigned).catch((e) => {
            Sentry.captureException(e)
            console.error('setNotification', this.wpClient.alias, e)
          })
          await claim
          await session.setStatus(Session.STATUS_SERVICE_IN_PROGRESS)
          const snapshotVehicle = (snapshot.val() as any)?.vehicle as VehicleSnapshot | undefined
          let vehicleForMsg: VehicleSnapshot
          if (snapshotVehicle?.plate) {
            vehicleForMsg = snapshotVehicle
          } else if (service.driver_id) {
            const vehicle = await resolveDriverCurrentVehicle(service.driver_id)
            vehicleForMsg = { plate: vehicle?.plate ?? '', color: vehicle?.color ?? null }
          } else {
            vehicleForMsg = { plate: '', color: null }
          }
          msg = Messages.serviceAssigned(vehicleForMsg)
          message = msg
          mustSend = msg.enabled && !this.wpClient.wpNotifications
        } else if ((service.metadata?.arrived_at ?? 0) > 0 && !service.metadata?.start_trip_at) {
          if (!session.notifications.arrived) {
            await session.setNotification(NotificationType.arrived)
            msg = Messages.getSingleMessage(MessagesEnum.DRIVER_ARRIVED)
            message = msg
            mustSend = msg.enabled && !this.wpClient.wpNotifications
          }
        }
        break
      case Service.STATUS_TERMINATED: {
        if (session.notifications.completed) {
          await session.setStatus(Session.STATUS_COMPLETED)
          break
        }
        // Claim before the first await (design Decision 2): setNotification
        // flips the in-memory flag synchronously and only then awaits Postgres.
        // Persisted before the status write (design D6) so the status update's
        // realtime `modified` event can never carry a stale `completed: false`.
        const claim = session.setNotification(NotificationType.completed).catch((e) => {
          Sentry.captureException(e)
          console.error('setNotification', this.wpClient.alias, e)
        })
        await claim
        await session.setStatus(Session.STATUS_COMPLETED)
        msg = Messages.completedService()
        message = msg
        mustSend = msg.enabled && !this.wpClient.wpNotifications
        break
      }
      case Service.STATUS_CANCELED: {
        if (session.notifications.completed) {
          await session.setStatus(Session.STATUS_COMPLETED)
          break
        }
        // Claim before the first await (design Decision 2): setNotification
        // flips the in-memory flag synchronously and only then awaits Postgres.
        // Persisted before the status write (design D6) so the status update's
        // realtime `modified` event can never carry a stale `completed: false`.
        const claim = session.setNotification(NotificationType.completed).catch((e) => {
          Sentry.captureException(e)
          console.error('setNotification', this.wpClient.alias, e)
        })
        await claim
        await session.setStatus(Session.STATUS_COMPLETED)
        msg = Messages.getSingleMessage(MessagesEnum.CANCELED)
        message = msg
        mustSend = msg.enabled && !this.wpClient.wpNotifications
        break
      }
      case Service.STATUS_PENDING:
        await session.setStatus(Session.STATUS_REQUESTING_SERVICE)
        break
      default:
        mustSend = false
        console.log('new service', service.id)
    }

    if (mustSend && message && !this.wpClient.wpNotifications)
      await this.sendMessage(service.client_id, message)
  }

  /**
   * Design D13 (task 7.6): on a line without `wpNotifications` (whose own notification
   * handler already covers a service with no session), this is the only path that
   * announces a cancellation to a customer with no chat session — an operator-created
   * service canceled by the customer, by an operator, or by expiry (`CancelPendingServicesJob`).
   * With a session, serviceChanged's STATUS_CANCELED branch above still applies.
   *
   * Three independent guards gate the send: the line must not have `wpNotifications`
   * (that path already handles this, spec "Line without a bot mode" style separation of
   * concerns), the service must belong to this very line (`wp_client_id` match — a
   * multi-line deployment must not cross-announce), and the message must be enabled. The
   * announced id is claimed synchronously, before the `sendMessage` await, so a duplicate
   * `child_changed`/`value` event for the same write can never double-send (same
   * before-first-await claim pattern as the notification flags above).
   */
  private async announceSessionlessCancellation(service: Service): Promise<void> {
    if (this.wpClient.wpNotifications) return
    if (service.status !== Service.STATUS_CANCELED) return
    if (service.wp_client_id !== this.wpClient.id) return
    if (!service.id || this.announcedCanceledServiceIds.has(service.id)) return

    const message = Messages.getSingleMessage(MessagesEnum.CANCELED)
    if (!message.enabled) return

    this.rememberAnnouncedCanceledService(service.id)
    await this.sendMessage(service.client_id, message)
  }

  private rememberAnnouncedCanceledService(serviceId: string): void {
    this.announcedCanceledServiceIds.add(serviceId)
    if (this.announcedCanceledServiceIds.size > WhatsAppClient.MAX_ANNOUNCED_CANCELED_SERVICE_IDS) {
      const oldest = this.announcedCanceledServiceIds.values().next().value
      if (oldest) this.announcedCanceledServiceIds.delete(oldest)
    }
  }

  async sendMessage(chatId: string, message: ChatBotMessage): Promise<void> {
    const normalizedChatId = ChatIdHelper.normalize(chatId)
    const providerChatId = ChatIdHelper.toProviderChatId(normalizedChatId, this.client.serviceName)

    await this.client.sendMessage(providerChatId, message).catch((e) => {
      console.log(
        'sendMessage Error' + message.message.substring(0, 20),
        this.wpClient.alias,
        providerChatId,
        JSON.stringify(e)
      )
      Sentry.captureException(e)
      // if (this.socket) this.socket.to(this.wpClient.id).emit(EmitEvents.GET_STATE, WpStates.OPENING)
    })

    if (this.client.serviceName !== WpClients.OFFICIAL) {
      await MessageRepository.addMessage(
        this.wpClient.id,
        normalizedChatId,
        {
          id: `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
          created_at: DateHelper.unix(),
          type: MessageTypes.TEXT,
          body: message.message,
          fromMe: true,
          location: undefined,
          interactive: message.interactive ?? null,
          interactiveReply: null,
        },
        {
          clientName:
            this.store.findClientById(normalizedChatId)?.name ?? `Chat ${normalizedChatId}`,
          processed: true,
        }
      )
    }

    if (this.client.serviceName != WpClients.OFFICIAL) {
      await this.client.getChatById(providerChatId).then(async (chat) => {
        setTimeout(async () => {
          await chat.archive().catch((e) => console.log(e.message))
        }, config.ARCHIVE_CHAT_TIMEOUT as number)
      })
    }
  }
}
