import { WpMessage } from '../../../../Types/WpMessage'
import { MessageTypes } from '../../../whatsapp/constants/MessageTypes'
import { classifyServiceAction, ServiceAction } from '../ServiceActionClassifier'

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

describe('classifyServiceAction', () => {
  // Design D9 / spec "Clear cancel requests cancel the service" and "No cancel
  // word": production phrasings, table-driven.
  const cases: Array<[string, ServiceAction | null]> = [
    ['Cancele gracias', ServiceAction.CANCEL],
    ['Cancelo', ServiceAction.CANCEL],
    ['Cancélame el servicio', ServiceAction.CANCEL],
    ['Para cancelarlo por favor', ServiceAction.CANCEL],
    ['¿Se puede cancelar todavía?', ServiceAction.CONFIRM_CANCEL],
    ['no cancele por favor', ServiceAction.CONFIRM_CANCEL],
    ['ya no lo necesito', null],
    // Non-clear conjugations (past, passive/participle, gerund, noun) are
    // ambiguous reports, never a direct cancel request.
    ['me cancelaron el carro', ServiceAction.CONFIRM_CANCEL],
    ['ya está cancelado', ServiceAction.CONFIRM_CANCEL],
    ['la cancelación', ServiceAction.CONFIRM_CANCEL],
    ['cancelando', ServiceAction.CONFIRM_CANCEL],
    ['cancelen el servicio', ServiceAction.CANCEL],
    ['cancelar', ServiceAction.CANCEL],
    ['cancelalo', ServiceAction.CANCEL],
  ]

  it.each(cases)('classifies %p as %p', (msg, expected) => {
    expect(classifyServiceAction(textMessage(msg))).toBe(expected)
  })

  describe('button ids', () => {
    it('classifies the CANCEL button', () => {
      expect(classifyServiceAction(buttonMessage('CANCEL'))).toBe(ServiceAction.CANCEL)
    })

    it('classifies the CANCEL button case-insensitively', () => {
      expect(classifyServiceAction(buttonMessage('cancel'))).toBe(ServiceAction.CANCEL)
    })

    it('classifies the legacy "cancelar" button id', () => {
      expect(classifyServiceAction(buttonMessage('cancelar'))).toBe(ServiceAction.CANCEL)
      expect(classifyServiceAction(buttonMessage('CANCELAR'))).toBe(ServiceAction.CANCEL)
    })

    it('classifies the INSIST button', () => {
      expect(classifyServiceAction(buttonMessage('INSIST'))).toBe(ServiceAction.INSIST)
      expect(classifyServiceAction(buttonMessage('insist'))).toBe(ServiceAction.INSIST)
    })

    it('classifies the KEEP button', () => {
      expect(classifyServiceAction(buttonMessage('KEEP'))).toBe(ServiceAction.KEEP)
      expect(classifyServiceAction(buttonMessage('keep'))).toBe(ServiceAction.KEEP)
    })

    it('returns null for an unrelated button id', () => {
      expect(classifyServiceAction(buttonMessage('NONE_OF_THESE'))).toBeNull()
    })
  })

  describe('ambiguous text beyond the required table', () => {
    it('treats an interrogative opener without a question mark as ambiguous', () => {
      expect(classifyServiceAction(textMessage('puedo cancelar por favor'))).toBe(
        ServiceAction.CONFIRM_CANCEL
      )
      expect(classifyServiceAction(textMessage('como cancelo el servicio'))).toBe(
        ServiceAction.CONFIRM_CANCEL
      )
    })

    it('is accent and case insensitive', () => {
      expect(classifyServiceAction(textMessage('¿CÓMO lo CANCELO?'))).toBe(
        ServiceAction.CONFIRM_CANCEL
      )
    })
  })

  describe('texts with no service action at all', () => {
    it('returns null for ordinary conversation', () => {
      expect(classifyServiceAction(textMessage('Hola, buenas noches'))).toBeNull()
      expect(classifyServiceAction(textMessage(''))).toBeNull()
    })
  })
})
