import MessageHelper from '../../Helpers/MessageHelper'
import { STOP_WORDS, NON_PLACE_WORDS } from '../places/PlaceMatcher'
import { MAX_SERVICE_COMMENT_LENGTH } from '../../Repositories/ServiceRepository'

/**
 * Pure helper for design D3 ("GPS location fixes the place without search",
 * task 10.1, added after the 2026-12-09 QA run): the real model sometimes
 * stores no `set_comment` for a legitimate reference sent alongside a pin
 * ("frente a la panadería"), so TurnDispatcher.handleBookingPin keeps the
 * text itself instead of relying on the model to notice it.
 *
 * Fillers specific to a pin turn: the text merged into it is whatever the
 * customer typed just before sharing the location, which is usually a
 * greeting or a ride request ("hola, un servicio por favor") rather than a
 * place reference. Kept separate from PlaceMatcher's STOP_WORDS/
 * NON_PLACE_WORDS (imported, never duplicated here) since those serve a
 * different purpose there.
 */
const REQUEST_FILLERS = new Set([
  'favor',
  'porfa',
  'porfavor',
  'porfis',
  'gracias',
  'necesito',
  'quiero',
  'requiero',
  'solicito',
  'pido',
  'regala',
  'regalame',
  'regalas',
  'envia',
  'enviame',
  'envian',
  'manda',
  'mandame',
  'mandan',
  'puede',
  'pueden',
  'podria',
  'podrian',
  'colabora',
  'colaborame',
  'colaboran',
  'aqui',
  'aca',
  'esta',
  'este',
  'ubicacion',
  'direccion',
  'senor',
  'senora',
  'senorita',
  'amigo',
  'amiga',
  'ya',
  'ahora',
  'si',
  'muy',
  'bien',
  'noche',
  'dia',
  'tarde',
])

// Same folding PlaceMatcher's own (unexported) tokenize applies: accent
// folding, lower case, punctuation turned to spaces (not deleted, unlike
// MessageHelper.normalize, which would merge "noches,un" into one token) and
// whitespace collapsed.
function foldToWords(text: string): string[] {
  return text
    .normalize('NFD')
    .replace(/[̀-ͯ]/g, '')
    .toLowerCase()
    .replace(/[^a-z0-9\s]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .split(' ')
    .filter((word) => word.length > 0)
}

export function pinTextNote(text: string): string | null {
  const collapsed = text.replace(/\s+/g, ' ').trim()
  if (!collapsed) return null
  if (collapsed.includes('?') || collapsed.includes('¿')) return null
  if (MessageHelper.isCourtesyMessage(collapsed)) return null

  const words = foldToWords(collapsed)
  const isFillerOnly =
    words.length > 0 &&
    words.every(
      (word) => STOP_WORDS.has(word) || NON_PLACE_WORDS.has(word) || REQUEST_FILLERS.has(word)
    )
  if (isFillerOnly) return null

  return collapsed.slice(0, MAX_SERVICE_COMMENT_LENGTH)
}
