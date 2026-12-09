import { WpMessage } from '../../../Types/WpMessage'
import { MessageTypes } from '../../whatsapp/constants/MessageTypes'
import { interactiveReplyId } from '../../whatsapp/interactive/interactiveReplyId'
import MessageHelper from '../../../Helpers/MessageHelper'

// Design D9 ("Service actions are a pre-dispatch step"): the pure half of the
// serviceActions module. classifyServiceAction never touches a session, a
// repository or RTDB — resolveActiveService (task 7.2) and the dispatch wiring
// (task 7.4) own everything stateful.
export enum ServiceAction {
  CANCEL = 'CANCEL',
  CONFIRM_CANCEL = 'CONFIRM_CANCEL',
  INSIST = 'INSIST',
  KEEP = 'KEEP',
}

// The CANCEL/INSIST button ids current catalog messages use, plus the legacy
// "cancelar" id some already-seeded buttons carry (design D9: "button ids
// (case-insensitive, including the legacy `cancelar` id)").
const CANCEL_BUTTON_IDS = new Set(['CANCEL', 'CANCELAR'])

// Interrogative openers that make a cancel-shaped text ambiguous even without
// a question mark (design D9).
const INTERROGATIVE_STARTERS = ['se puede', 'puedo', 'como', 'cuando']

const NEGATION_WORDS = new Set(['no', 'nunca'])

function buttonId(message: WpMessage): string | null {
  if (message.type !== MessageTypes.INTERACTIVE) {
    return null
  }
  const id = interactiveReplyId(message.interactiveReply)
  return id ? id.toUpperCase() : null
}

function classifyButton(id: string): ServiceAction | null {
  if (CANCEL_BUTTON_IDS.has(id)) {
    return ServiceAction.CANCEL
  }
  if (id === 'INSIST') {
    return ServiceAction.INSIST
  }
  if (id === 'KEEP') {
    return ServiceAction.KEEP
  }
  return null
}

// Index of the first token that is some conjugation of "cancelar" (cancele,
// cancelo, cancelame, cancelarlo, cancelar, ...), or -1 when the text carries
// no cancel word at all (design D9 / spec "No cancel word").
function findCancelVerbIndex(tokens: string[]): number {
  return tokens.findIndex((token) => /^cancel[a-z]*$/.test(token))
}

function isAmbiguousCancelText(rawText: string, normalized: string, tokens: string[]): boolean {
  if (/[?¿]/.test(rawText)) {
    return true
  }
  if (INTERROGATIVE_STARTERS.some((starter) => normalized.startsWith(starter))) {
    return true
  }

  const verbIndex = findCancelVerbIndex(tokens)
  const windowStart = Math.max(0, verbIndex - 3)
  return tokens.slice(windowStart, verbIndex).some((word) => NEGATION_WORDS.has(word))
}

/**
 * Classifies one inbound message as a service action, pure and
 * session-independent (design D9). Returns `null` when the message is not a
 * service action at all, in which case the caller MUST let it flow through
 * the ordinary pipeline unchanged.
 */
export function classifyServiceAction(message: WpMessage): ServiceAction | null {
  const id = buttonId(message)
  if (id) {
    return classifyButton(id)
  }

  const normalized = MessageHelper.normalize(message.msg)
  if (!normalized) {
    return null
  }

  const tokens = normalized.split(/\s+/).filter(Boolean)
  if (findCancelVerbIndex(tokens) === -1) {
    return null
  }

  return isAmbiguousCancelText(message.msg, normalized, tokens)
    ? ServiceAction.CONFIRM_CANCEL
    : ServiceAction.CANCEL
}
