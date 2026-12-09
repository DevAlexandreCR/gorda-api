import fs from 'fs'
import path from 'path'

jest.mock('../../../../Models/Session', () => ({
  __esModule: true,
  default: { STATUS_COMPLETED: 'completed' },
}))

jest.mock('../../../../Models/Service', () => ({
  __esModule: true,
  default: class MockService {
    id?: string
    created_at?: number
    status?: string
  },
}))

jest.mock('../../../../Repositories/ServiceRepository', () => ({
  findServiceById: jest.fn(),
  appendComment: jest.fn(),
  // Fix F4: the conditional status update cancelService now goes through
  // instead of an unconditional Service.cancel().
  cancelIfActive: jest.fn(),
}))

jest.mock('../../../firebase/Database', () => ({
  dbServices: jest.fn(),
}))

const mockCancelTimeout = jest.fn()
jest.mock('../../../store/Store', () => ({
  Store: {
    getInstance: jest.fn().mockReturnValue({
      getWhatsAppClient: jest.fn().mockReturnValue({ cancelTimeout: mockCancelTimeout }),
    }),
  },
}))

// Messages.getSingleMessage normally resolves through Store.findMessageById;
// stubbed here so these tests assert only on which catalog id was requested,
// not on Messages/Store's own resolution logic.
jest.mock('../../Messages', () => ({
  getSingleMessage: jest.fn((id: string) => ({
    id,
    name: id,
    description: '',
    message: id,
    enabled: true,
    interactive: null,
  })),
}))

import ServiceRepository from '../../../../Repositories/ServiceRepository'
import * as Messages from '../../Messages'
import Database from '../../../firebase/Database'
import { WpMessage } from '../../../../Types/WpMessage'
import { MessageTypes } from '../../../whatsapp/constants/MessageTypes'
import { MessagesEnum } from '../../MessagesEnum'
import {
  askForCancelWhileFindDriver,
  cancelService,
  handleInTripMessage,
  handleRequestingServiceMessage,
  insistService,
  isCancelMessage,
  isInsistMessage,
} from '../DeterministicHandlers'

function buildSession(serviceId: string | null = 'svc-1') {
  return {
    id: 'session-1',
    chat_id: '573001234567@c.us',
    wp_client_id: 'wp-client-1',
    service_id: serviceId,
    setStatus: jest.fn().mockResolvedValue(undefined),
  }
}

function textMessage(msg: string): WpMessage {
  return {
    created_at: 0,
    id: 'msg-1',
    type: MessageTypes.TEXT,
    msg,
    processed: false,
    location: null,
    interactiveReply: null,
    interactive: null,
    fromMe: false,
  }
}

function buttonMessage(id: string): WpMessage {
  return {
    created_at: 0,
    id: 'msg-1',
    type: MessageTypes.INTERACTIVE,
    msg: id,
    processed: false,
    location: null,
    interactiveReply: { type: 'button_reply', button_reply: { id, title: id } },
    interactive: null,
    fromMe: false,
  }
}

// Design D10 / spec: wp-inbound-message-normalization ("List replies are honored
// wherever button replies are"): a native list_reply, as Official sends it.
function listMessage(id: string): WpMessage {
  return {
    created_at: 0,
    id: 'msg-1',
    type: MessageTypes.INTERACTIVE,
    msg: id,
    processed: false,
    location: null,
    interactiveReply: { type: 'list_reply', list_reply: { id, title: id } },
    interactive: null,
    fromMe: false,
  }
}

describe('DeterministicHandlers', () => {
  const mockSendMessage = jest.fn().mockResolvedValue(undefined)

  beforeEach(() => {
    jest.clearAllMocks()
    ;(ServiceRepository.findServiceById as jest.Mock).mockResolvedValue({
      id: 'svc-1',
      status: 'pending',
    })
    ;(ServiceRepository.appendComment as jest.Mock).mockResolvedValue(true)
    ;(ServiceRepository.cancelIfActive as jest.Mock).mockResolvedValue(true)
    ;(Database.dbServices as jest.Mock).mockReturnValue({
      child: jest.fn().mockReturnValue({ update: jest.fn().mockResolvedValue(undefined) }),
    })
  })

  it('never imports the agent module or an OpenAI client (no model calls on these paths)', () => {
    const source = fs.readFileSync(path.join(__dirname, '../DeterministicHandlers.ts'), 'utf8')
    expect(source).not.toMatch(/OpenAIResponsesClient/)
    expect(source).not.toMatch(/chatBot\/agent/)
    expect(source).not.toMatch(/from ['"]openai['"]/)
  })

  describe('isCancelMessage / isInsistMessage', () => {
    it('detects the "cancelar" keyword case-insensitively', () => {
      expect(isCancelMessage(textMessage('Quiero CANCELAR por favor'))).toBe(true)
      expect(isCancelMessage(textMessage('todo bien'))).toBe(false)
    })

    it('detects the CANCEL button reply', () => {
      expect(isCancelMessage(buttonMessage('CANCEL'))).toBe(true)
      expect(isCancelMessage(buttonMessage('cancel'))).toBe(true)
    })

    // Spec scenario "Official list selection cancels a service": a CANCEL list_reply
    // (e.g. from an Official native list) must trigger the deterministic shortcut the
    // same way a CANCEL button_reply does (design D10).
    it('detects the CANCEL list reply', () => {
      expect(isCancelMessage(listMessage('CANCEL'))).toBe(true)
      expect(isCancelMessage(listMessage('cancel'))).toBe(true)
    })

    it('detects the INSIST button reply only', () => {
      expect(isInsistMessage(buttonMessage('INSIST'))).toBe(true)
      expect(isInsistMessage(buttonMessage('CANCEL'))).toBe(false)
      expect(isInsistMessage(textMessage('insist'))).toBe(false)
    })
  })

  describe('cancelService', () => {
    it('cancels the active service and completes the session', async () => {
      const session = buildSession('svc-1')

      await cancelService(session.service_id, session as any)

      expect(ServiceRepository.cancelIfActive).toHaveBeenCalledWith('svc-1')
      expect(session.setStatus).toHaveBeenCalledWith('completed')
    })

    it('does nothing when there is no active service', async () => {
      const session = buildSession(null)

      await cancelService(session.service_id, session as any)

      expect(ServiceRepository.cancelIfActive).not.toHaveBeenCalled()
      expect(session.setStatus).not.toHaveBeenCalled()
    })

    // Design D9/D13 (task 7.2): the service-action step (task 7.4) resolves a
    // service id without necessarily having a session to go with it.
    it('cancels the service without a session, and does not try to complete one', async () => {
      await cancelService('svc-1')

      expect(ServiceRepository.cancelIfActive).toHaveBeenCalledWith('svc-1')
    })

    // Fix F4: a turn in flight when the service already reached a terminal status
    // (e.g. `terminated`) must not overwrite it with `canceled` — the conditional
    // update's transaction aborts with no commit, and the session must not be
    // completed on its behalf either.
    it('does not complete the session when the conditional cancel does not commit (service already terminal)', async () => {
      ;(ServiceRepository.cancelIfActive as jest.Mock).mockResolvedValue(false)
      const session = buildSession('svc-1')

      await cancelService(session.service_id, session as any)

      expect(ServiceRepository.cancelIfActive).toHaveBeenCalledWith('svc-1')
      expect(session.setStatus).not.toHaveBeenCalled()
    })
  })

  describe('insistService', () => {
    it('bumps created_at, clears the pending timeout and sends INSISTING', async () => {
      const session = buildSession('svc-1')

      await insistService(session.service_id, session as any, mockSendMessage)

      expect(mockCancelTimeout).toHaveBeenCalledWith('svc-1', session.chat_id)
      expect(mockSendMessage).toHaveBeenCalledTimes(1)
      const sentMessage = mockSendMessage.mock.calls[0][0]
      expect(sentMessage.id).toBe(MessagesEnum.INSISTING)
    })

    it('still sends INSISTING when there is no active service', async () => {
      const session = buildSession(null)

      await insistService(session.service_id, session as any, mockSendMessage)

      expect(mockCancelTimeout).not.toHaveBeenCalled()
      expect(mockSendMessage).toHaveBeenCalledTimes(1)
    })

    // Design D9/D13 (task 7.2): bumps the service without clearing any
    // session-bound timeout (there is no session to read wp_client_id/chat_id
    // from), and still sends INSISTING when a send function is given.
    it('bumps created_at without a session, and skips the timeout clear', async () => {
      await insistService('svc-1', undefined, mockSendMessage)

      expect(mockCancelTimeout).not.toHaveBeenCalled()
      expect(mockSendMessage).toHaveBeenCalledTimes(1)
    })

    it('does nothing when no send function is given', async () => {
      const session = buildSession('svc-1')

      await insistService(session.service_id, session as any)

      expect(mockCancelTimeout).toHaveBeenCalledWith('svc-1', session.chat_id)
      expect(mockSendMessage).not.toHaveBeenCalled()
    })
  })

  describe('askForCancelWhileFindDriver', () => {
    it('sends the ASK_FOR_CANCEL_WHILE_FIND_DRIVER catalog message', async () => {
      await askForCancelWhileFindDriver(mockSendMessage)

      expect(mockSendMessage).toHaveBeenCalledTimes(1)
      expect(mockSendMessage.mock.calls[0][0].id).toBe(
        MessagesEnum.ASK_FOR_CANCEL_WHILE_FIND_DRIVER
      )
    })
  })

  // Design D10/task 8.2: cancel and insist (keyword, buttons) are classified and
  // executed by the dispatcher's service-action pre-dispatch step (design D9, task
  // 7.4) before this function ever runs — a REQUESTING_SERVICE session always has a
  // bound service (ServiceBooking.bookService sets it before this status is reached),
  // so that step always has something to act on. handleRequestingServiceMessage no
  // longer recognizes cancel/insist itself; see TurnDispatcher.spec.ts for the
  // assistant-line "Cancel while searching"/"Conjugated cancel" coverage.
  describe('handleRequestingServiceMessage (assistant line only)', () => {
    describe('Optional note after creation', () => {
      it('appends a requirement-button reply to the service comment (spec: "Requirement button")', async () => {
        const session = buildSession('svc-1')

        await handleRequestingServiceMessage(
          session as any,
          buttonMessage('Mascota'),
          mockSendMessage
        )

        expect(ServiceRepository.appendComment).toHaveBeenCalledWith('svc-1', 'Mascota')
      })

      it('appends free reference text to the service comment (spec: "Reference text")', async () => {
        const session = buildSession('svc-1')

        await handleRequestingServiceMessage(
          session as any,
          textMessage('casa esquinera'),
          mockSendMessage
        )

        expect(ServiceRepository.appendComment).toHaveBeenCalledWith('svc-1', 'casa esquinera')
        expect(mockSendMessage).toHaveBeenCalledTimes(1)
        expect(mockSendMessage.mock.calls[0][0].id).toBe(
          MessagesEnum.ASK_FOR_CANCEL_WHILE_FIND_DRIVER
        )
      })

      it('leaves the comment unchanged and sends no reply for a declining answer (spec: "Declining answer")', async () => {
        const session = buildSession('svc-1')

        await handleRequestingServiceMessage(session as any, textMessage('NO'), mockSendMessage)

        expect(ServiceRepository.appendComment).not.toHaveBeenCalled()
        expect(mockSendMessage).not.toHaveBeenCalled()
      })

      it('also recognizes "ninguna" as a declining answer', async () => {
        const session = buildSession('svc-1')

        await handleRequestingServiceMessage(
          session as any,
          textMessage('ninguna'),
          mockSendMessage
        )

        expect(ServiceRepository.appendComment).not.toHaveBeenCalled()
        expect(mockSendMessage).not.toHaveBeenCalled()
      })

      it('does not treat a question as a note, but still sends the waiting prompt', async () => {
        const session = buildSession('svc-1')

        await handleRequestingServiceMessage(
          session as any,
          textMessage('¿cuánto se demora?'),
          mockSendMessage
        )

        expect(ServiceRepository.appendComment).not.toHaveBeenCalled()
        expect(mockSendMessage).toHaveBeenCalledTimes(1)
      })

      it('does not treat courtesy chatter as a note, but still sends the waiting prompt', async () => {
        const session = buildSession('svc-1')

        await handleRequestingServiceMessage(
          session as any,
          textMessage('gracias'),
          mockSendMessage
        )

        expect(ServiceRepository.appendComment).not.toHaveBeenCalled()
        expect(mockSendMessage).toHaveBeenCalledTimes(1)
      })

      // Design D10: "A second pin while a service is active is ignored."
      it('ignores a second pin entirely: no note, no reply', async () => {
        const session = buildSession('svc-1')
        const location: WpMessage = {
          created_at: 0,
          id: 'msg-2',
          type: MessageTypes.LOCATION,
          msg: '',
          processed: false,
          location: { name: '', lat: 2.44, lng: -76.6 },
          interactiveReply: null,
          interactive: null,
          fromMe: false,
        }

        await handleRequestingServiceMessage(session as any, location, mockSendMessage)

        expect(ServiceRepository.appendComment).not.toHaveBeenCalled()
        expect(mockSendMessage).not.toHaveBeenCalled()
      })

      it('does not append a note when the session has no bound service', async () => {
        const session = buildSession(null)

        await handleRequestingServiceMessage(
          session as any,
          textMessage('casa esquinera'),
          mockSendMessage
        )

        expect(ServiceRepository.appendComment).not.toHaveBeenCalled()
        expect(mockSendMessage).toHaveBeenCalledTimes(1)
      })
    })

    describe('Post-creation handling', () => {
      it('sends ASK_FOR_CANCEL_WHILE_FIND_DRIVER for any other text', async () => {
        const session = buildSession('svc-1')

        await handleRequestingServiceMessage(
          session as any,
          textMessage('¿ya viene el conductor?'),
          mockSendMessage
        )

        expect(ServiceRepository.cancelIfActive).not.toHaveBeenCalled()
        expect(mockSendMessage).toHaveBeenCalledTimes(1)
        expect(mockSendMessage.mock.calls[0][0].id).toBe(
          MessagesEnum.ASK_FOR_CANCEL_WHILE_FIND_DRIVER
        )
      })

      // Design D10/spec "Other text with the message disabled": this function passes
      // the catalog message through unconditionally, same as the rest of this file
      // (see askForCancelWhileFindDriver above) — the `enabled` gate that actually
      // swallows the send lives in TurnSupport.sendGatedMessage (and is tested there),
      // not here.
      it('still requests the catalog message when it is disabled, leaving the enabled gate to the caller', async () => {
        ;(Messages.getSingleMessage as jest.Mock).mockImplementationOnce((id: string) => ({
          id,
          name: id,
          description: '',
          message: id,
          enabled: false,
          interactive: null,
        }))
        const session = buildSession('svc-1')

        await handleRequestingServiceMessage(
          session as any,
          textMessage('¿ya viene?'),
          mockSendMessage
        )

        expect(mockSendMessage).toHaveBeenCalledTimes(1)
        expect(mockSendMessage.mock.calls[0][0]).toEqual(
          expect.objectContaining({
            id: MessagesEnum.ASK_FOR_CANCEL_WHILE_FIND_DRIVER,
            enabled: false,
          })
        )
      })
    })
  })

  describe('handleInTripMessage (in-trip cancel-only)', () => {
    it('cancels on "cancelar"', async () => {
      const session = buildSession('svc-1')

      await handleInTripMessage(session as any, textMessage('cancelar'))

      expect(ServiceRepository.cancelIfActive).toHaveBeenCalledWith('svc-1')
      expect(session.setStatus).toHaveBeenCalledWith('completed')
    })

    it('cancels on the CANCEL button', async () => {
      const session = buildSession('svc-1')

      await handleInTripMessage(session as any, buttonMessage('CANCEL'))

      expect(ServiceRepository.cancelIfActive).toHaveBeenCalledWith('svc-1')
    })

    it('produces no reply and no side effect for any other message', async () => {
      const session = buildSession('svc-1')

      await handleInTripMessage(session as any, textMessage('ya viene?'))

      expect(ServiceRepository.cancelIfActive).not.toHaveBeenCalled()
      expect(session.setStatus).not.toHaveBeenCalled()
      expect(mockSendMessage).not.toHaveBeenCalled()
    })
  })
})
