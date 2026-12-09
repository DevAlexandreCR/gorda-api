import fs from 'fs'
import path from 'path'

jest.mock('../../../../Models/Session', () => ({
  __esModule: true,
  default: { STATUS_COMPLETED: 'completed' },
}))

jest.mock('../../../../Repositories/ServiceRepository', () => ({
  findServiceById: jest.fn(),
  appendComment: jest.fn(),
  // Fix F4: the conditional status update cancelService now goes through
  // instead of an unconditional Service.cancel().
  cancelIfActive: jest.fn(),
  // Fix (validator finding L1): insistService's conditional requeue now goes
  // through this instead of an unconditional Database update.
  requeueIfPending: jest.fn(),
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
    ;(ServiceRepository.appendComment as jest.Mock).mockResolvedValue(true)
    ;(ServiceRepository.cancelIfActive as jest.Mock).mockResolvedValue(true)
    ;(ServiceRepository.requeueIfPending as jest.Mock).mockResolvedValue(true)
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
    it('cancels the active service, completes the session and reports committed', async () => {
      const session = buildSession('svc-1')

      const canceled = await cancelService(session.service_id, session as any)

      expect(canceled).toBe(true)
      expect(ServiceRepository.cancelIfActive).toHaveBeenCalledWith('svc-1')
      expect(session.setStatus).toHaveBeenCalledWith('completed')
    })

    it('does nothing and reports not committed when there is no active service', async () => {
      const session = buildSession(null)

      const canceled = await cancelService(session.service_id, session as any)

      expect(canceled).toBe(false)
      expect(ServiceRepository.cancelIfActive).not.toHaveBeenCalled()
      expect(session.setStatus).not.toHaveBeenCalled()
    })

    // Design D9/D13 (task 7.2): the service-action step (task 7.4) resolves a
    // service id without necessarily having a session to go with it.
    it('cancels the service without a session, and does not try to complete one', async () => {
      const canceled = await cancelService('svc-1')

      expect(canceled).toBe(true)
      expect(ServiceRepository.cancelIfActive).toHaveBeenCalledWith('svc-1')
    })

    // Fix F4: a turn in flight when the service already reached a terminal status
    // (e.g. `terminated`) must not overwrite it with `canceled` — the conditional
    // update's transaction aborts with no commit, and the session must not be
    // completed on its behalf either.
    //
    // Fix (validator finding L2): and the function must report that back
    // (`committed: false`), so a caller keying other turn-ending behavior off it
    // (AgentExecutor's sessionEnded) doesn't act as if the cancellation happened.
    it('does not complete the session and reports not committed when the conditional cancel does not commit (service already terminal)', async () => {
      ;(ServiceRepository.cancelIfActive as jest.Mock).mockResolvedValue(false)
      const session = buildSession('svc-1')

      const canceled = await cancelService(session.service_id, session as any)

      expect(canceled).toBe(false)
      expect(ServiceRepository.cancelIfActive).toHaveBeenCalledWith('svc-1')
      expect(session.setStatus).not.toHaveBeenCalled()
    })
  })

  describe('insistService', () => {
    it('requeues the service, clears the pending timeout and sends INSISTING', async () => {
      const session = buildSession('svc-1')

      const requeued = await insistService(session.service_id, session as any, mockSendMessage)

      expect(requeued).toBe(true)
      expect(ServiceRepository.requeueIfPending).toHaveBeenCalledWith('svc-1', expect.any(Number))
      expect(mockCancelTimeout).toHaveBeenCalledWith('svc-1', session.chat_id)
      expect(mockSendMessage).toHaveBeenCalledTimes(1)
      const sentMessage = mockSendMessage.mock.calls[0][0]
      expect(sentMessage.id).toBe(MessagesEnum.INSISTING)
    })

    it('does nothing when there is no bound service id', async () => {
      const session = buildSession(null)

      const requeued = await insistService(session.service_id, session as any, mockSendMessage)

      expect(requeued).toBe(false)
      expect(ServiceRepository.requeueIfPending).not.toHaveBeenCalled()
      expect(mockCancelTimeout).not.toHaveBeenCalled()
      expect(mockSendMessage).not.toHaveBeenCalled()
    })

    // Fix (validator finding L1): a queued INSIST against a session whose bound
    // service_id is stale (the service already reached a terminal status while the
    // turn was in flight) must not clear any timeout or send INSISTING — the
    // conditional requeue didn't commit, so this is treated exactly like no active
    // service at all.
    it('does not clear the timeout or send INSISTING when the service is no longer pending', async () => {
      ;(ServiceRepository.requeueIfPending as jest.Mock).mockResolvedValue(false)
      const session = buildSession('svc-1')

      const requeued = await insistService(session.service_id, session as any, mockSendMessage)

      expect(requeued).toBe(false)
      expect(mockCancelTimeout).not.toHaveBeenCalled()
      expect(mockSendMessage).not.toHaveBeenCalled()
    })

    // Design D9/D13 (task 7.2): requeues the service without clearing any
    // session-bound timeout (there is no session to read wp_client_id/chat_id
    // from), and still sends INSISTING when a send function is given.
    it('requeues without a session, and skips the timeout clear', async () => {
      const requeued = await insistService('svc-1', undefined, mockSendMessage)

      expect(requeued).toBe(true)
      expect(mockCancelTimeout).not.toHaveBeenCalled()
      expect(mockSendMessage).toHaveBeenCalledTimes(1)
    })

    it('does nothing when no send function is given', async () => {
      const session = buildSession('svc-1')

      const requeued = await insistService(session.service_id, session as any)

      expect(requeued).toBe(true)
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
      // Fix F8: a note (button reply or free text alike) is appended and gets NO
      // reply — the ask-for-cancel-while-searching message used to be sent after
      // every append, which answered a requirement tap or a reference note as if
      // it were a question.
      it('appends a requirement-button reply to the service comment and sends no reply (spec: "Requirement button")', async () => {
        const session = buildSession('svc-1')

        await handleRequestingServiceMessage(
          session as any,
          buttonMessage('Mascota'),
          mockSendMessage
        )

        expect(ServiceRepository.appendComment).toHaveBeenCalledWith('svc-1', 'Mascota')
        expect(mockSendMessage).not.toHaveBeenCalled()
      })

      it('appends free reference text to the service comment and sends no reply (spec: "Reference text")', async () => {
        const session = buildSession('svc-1')

        await handleRequestingServiceMessage(
          session as any,
          textMessage('casa esquinera'),
          mockSendMessage
        )

        expect(ServiceRepository.appendComment).toHaveBeenCalledWith('svc-1', 'casa esquinera')
        expect(mockSendMessage).not.toHaveBeenCalled()
      })

      // Fix F8: appendComment reaching the design D6 bound (max notes / max length)
      // reports `committed: false` — the text is still treated as a note (no reply),
      // not promoted into a question.
      it('still sends no reply when appendComment reports the note was not committed (bound reached)', async () => {
        ;(ServiceRepository.appendComment as jest.Mock).mockResolvedValue(false)
        const session = buildSession('svc-1')

        await handleRequestingServiceMessage(
          session as any,
          textMessage('otra nota mas'),
          mockSendMessage
        )

        expect(ServiceRepository.appendComment).toHaveBeenCalledWith('svc-1', 'otra nota mas')
        expect(mockSendMessage).not.toHaveBeenCalled()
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

      // Fix F8: broadened decline set, matched as a whole message after
      // normalization (case, accents, punctuation, collapsed whitespace).
      it.each([
        'no gracias',
        'Ninguno.',
        'así está bien',
        'así está bien gracias',
        'NADA',
        'no nada',
        'no ninguna',
        'no ninguno',
      ])('also recognizes "%s" as a declining answer (fix F8)', async (text) => {
        const session = buildSession('svc-1')

        await handleRequestingServiceMessage(session as any, textMessage(text), mockSendMessage)

        expect(ServiceRepository.appendComment).not.toHaveBeenCalled()
        expect(mockSendMessage).not.toHaveBeenCalled()
      })

      // Fix F8: a decline is a WHOLE-message match — this text contains "no" as a
      // word but is not itself one of the short declines, so it is still a note.
      it('does not treat a longer sentence merely containing "no" as a declining answer', async () => {
        const session = buildSession('svc-1')

        await handleRequestingServiceMessage(
          session as any,
          textMessage('no, pero gracias por preguntar'),
          mockSendMessage
        )

        expect(ServiceRepository.appendComment).toHaveBeenCalledWith(
          'svc-1',
          'no, pero gracias por preguntar'
        )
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

      // Fix F8: courtesy chatter is neither a note nor a question — it must get NO
      // reply, same as a declining answer. Before this fix it fell into the same
      // "not noteworthy" bucket as a question and incorrectly got the waiting prompt.
      it('does not treat courtesy chatter as a note, and sends no reply (fix F8)', async () => {
        const session = buildSession('svc-1')

        await handleRequestingServiceMessage(
          session as any,
          textMessage('gracias'),
          mockSendMessage
        )

        expect(ServiceRepository.appendComment).not.toHaveBeenCalled()
        expect(mockSendMessage).not.toHaveBeenCalled()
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

      // Fix F8: a note-shaped text still gets no reply even in this defensive
      // edge case (a REQUESTING_SERVICE session always has a bound service id in
      // practice, per this function's own doc comment) — classifying the text as
      // a note is what suppresses the reply, independent of whether appendComment
      // could actually be called.
      it('does not append a note when the session has no bound service, and still sends no reply', async () => {
        const session = buildSession(null)

        await handleRequestingServiceMessage(
          session as any,
          textMessage('casa esquinera'),
          mockSendMessage
        )

        expect(ServiceRepository.appendComment).not.toHaveBeenCalled()
        expect(mockSendMessage).not.toHaveBeenCalled()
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
