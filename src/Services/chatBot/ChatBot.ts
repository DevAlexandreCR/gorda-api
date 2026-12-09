import { randomUUID } from 'crypto'
import Session from '../../Models/Session'
import SessionRepository from '../../Repositories/SessionRepository'
import { SessionInterface } from '../../Interfaces/SessionInterface'
import { WPClientInterface } from '../whatsapp/interfaces/WPClientInterface'
import { WpMessageInterface } from '../whatsapp/interfaces/WpMessageInterface'
import ChatIdHelper from '../../Helpers/ChatIdHelper'
import { WpClients } from '../whatsapp/constants/WPClients'
import { WpNotifications } from '../../Types/WpNotifications'

export default class ChatBot {
  private readonly wpClient: WPClientInterface
  private readonly wpClientId: string
  private sessions = new Map<string, Session>()

  constructor(client: WPClientInterface, wpClientId: string) {
    this.wpClient = client
    this.wpClientId = wpClientId
  }

  private async syncSessions(): Promise<void> {
    await SessionRepository.getActiveSessions(this.wpClientId).then(async (sessions) => {
      sessions.forEach((sessionData) => {
        const session = new Session(sessionData.chat_id)
        Object.assign(session, sessionData)
        const providerChatId = ChatIdHelper.toProviderChatId(
          session.chat_id,
          this.wpClient.serviceName as WpClients
        )

        this.wpClient.getChatById(providerChatId).then((chat) => {
          session.setChat(chat)
          session.syncMessages().then(async () => {
            this.sessions.set(session.id, session)
            // Boot-time restart sweep (design D8): replaces the old
            // syncMessages(true) reprocessing path. enqueueBootSweepTurn never
            // throws, so one session's failure never aborts the sweep over
            // the rest of the forEach.
            await session.enqueueBootSweepTurn()
          })
        })
      })
    })
  }

  public sync(): void {
    this.syncSessions().then(() => {
      SessionRepository.sessionActiveListener(this.wpClientId, async (type, session) => {
        switch (type) {
          case 'added':
            // findOrCreateSession already registers a brand-new session in
            // this.sessions before persisting it, so the 'added' event fired
            // synchronously by that same create call must not overwrite it
            // with a second, empty instance here.
            if (this.sessions.has(session.id)) break
            const providerChatId = ChatIdHelper.toProviderChatId(
              session.chat_id,
              this.wpClient.serviceName as WpClients
            )
            const chat = await this.wpClient.getChatById(providerChatId)
            session.setChat(chat)
            session.setWpClientId(this.wpClientId)
            this.sessions.set(session.id, session)
            break
          case 'modified':
            const sessionInMap = this.sessions.get(session.id)
            if (sessionInMap) {
              sessionInMap.status = session.status
              sessionInMap.place = session.place
              sessionInMap.notifications = this.mergeNotifications(
                sessionInMap.notifications,
                session.notifications
              )
              sessionInMap.wp_client_id = session.wp_client_id
              sessionInMap.state = session.state
              sessionInMap.created_at = session.created_at
              sessionInMap.updated_at = session.updated_at
              sessionInMap.service_id = session.service_id
              this.sessions.set(session.id, sessionInMap)
            }
            break
          case 'removed':
            this.removeSession(session.id)
            break
        }
      })
    })
  }

  public removeSession(sessionId: string): void {
    this.sessions.delete(sessionId)
  }

  // Notification flags only ever go from false to true in this system, so a
  // stale 'modified' event (one that re-read the row before a concurrent flag
  // claim was persisted) must never flip an in-memory true back to false
  // (design D6).
  private mergeNotifications(
    inMemory: WpNotifications,
    fromEvent: WpNotifications
  ): WpNotifications {
    return {
      greeting: inMemory.greeting || fromEvent.greeting,
      assigned: inMemory.assigned || fromEvent.assigned,
      arrived: inMemory.arrived || fromEvent.arrived,
      completed: inMemory.completed || fromEvent.completed,
    }
  }

  async processMessage(message: WpMessageInterface): Promise<void> {
    await this.findOrCreateSession(message.from, message).then(async (session) => {
      await session.addMsg(message)
    })
  }

  private async findOrCreateSession(chatId: string, message: WpMessageInterface): Promise<Session> {
    const normalizedChatId = ChatIdHelper.normalize(chatId)
    let session = this.findSessionByChatId(normalizedChatId)

    if (!session) {
      const newSession = new Session(normalizedChatId)
      newSession.setWpClientId(this.wpClientId)
      newSession.id = randomUUID()
      const chat = await message.getChat()
      newSession.setChat(chat)
      // Register before persisting: SessionRepository.create emits the 'added'
      // realtime event synchronously, and sync()'s listener only skips sessions
      // already present in the map. Registering first (with chat already set)
      // guarantees that emit finds this fully-initialized instance instead of
      // sync() building and installing a second, empty one.
      this.sessions.set(newSession.id, newSession)
      try {
        session = await this.createSession(newSession)
      } catch (e) {
        this.sessions.delete(newSession.id)
        throw e
      }
    }

    return session
  }

  /**
   * Creates a session already linked to a service, in REQUESTING_SERVICE,
   * from a bare chat id instead of an inbound message (design D13 "Re-booking
   * after expiry", task 7.5): WhatsAppClient's session-less service-action
   * step has no session to hand ServiceActionExecutor when an INSIST tap
   * consumes a re-book ticket, only the chat id and the new service id. Same
   * register-before-persist pattern as findOrCreateSession's new-session
   * branch, so the realtime 'added' event fired synchronously by
   * createSession finds this instance already in the map instead of
   * installing a second, empty one.
   */
  async createLinkedSession(chatId: string, serviceId: string): Promise<Session> {
    const normalizedChatId = ChatIdHelper.normalize(chatId)
    const newSession = new Session(normalizedChatId)
    newSession.setWpClientId(this.wpClientId)
    newSession.id = randomUUID()
    newSession.service_id = serviceId
    newSession.status = Session.STATUS_REQUESTING_SERVICE
    const providerChatId = ChatIdHelper.toProviderChatId(
      normalizedChatId,
      this.wpClient.serviceName as WpClients
    )
    const chat = await this.wpClient.getChatById(providerChatId)
    newSession.setChat(chat)
    this.sessions.set(newSession.id, newSession)
    try {
      return await this.createSession(newSession)
    } catch (e) {
      this.sessions.delete(newSession.id)
      throw e
    }
  }

  isSessionActive(session: SessionInterface): boolean {
    return session.status !== Session.STATUS_COMPLETED
  }

  async createSession(session: Session): Promise<Session> {
    const sessionDB = await SessionRepository.create(session)
    return Object.assign(session, sessionDB)
  }

  // Public lookup by session id for the conversation-turn processor (task 3.6).
  // Unlike findSessionByChatId, this does not filter by isSessionActive: a turn
  // whose session already flipped to COMPLETED/SUPPORT must still resolve so
  // Session.assertTurnStillValid can discard it properly (design D3), instead of
  // the processor mistaking a status change for an unresolvable session.
  getSessionById(sessionId: string): Session | undefined {
    return this.sessions.get(sessionId)
  }

  findSessionByChatId(chatId: string): Session | null {
    const normalizedChatId = ChatIdHelper.normalize(chatId)

    for (const [_, session] of this.sessions.entries()) {
      if (
        session.chat_id === normalizedChatId &&
        this.isSessionActive(session) &&
        session.wp_client_id === this.wpClientId
      ) {
        return session
      }
    }

    return null
  }
}
