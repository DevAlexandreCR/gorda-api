import Session from '../../../Models/Session'
import ServiceRepository from '../../../Repositories/ServiceRepository'
import { Store } from '../../store/Store'

// Design D9 ("Service actions are a pre-dispatch step"), task 7.2: the
// stateful half of the serviceActions module. Session-independent by design —
// callers (task 7.4's dispatch wiring) resolve the active service before
// deciding whether a session exists at all.
//
// client_id on a service is always the chat id (see ClientResolution.ensureClient,
// which keys Store.findClientById/createClient off session.chat_id, and
// WhatsAppClient.serviceChanged, which looks a session up by `service.client_id`),
// so comparing it against `chatId` directly is correct.

/**
 * Resolves the service id a service action (cancel/insist) should act on:
 * the in-memory session's `service_id` when an active session exists for
 * this chat — even when that is `null`, meaning the session already knows it
 * has no active service — otherwise the most recent pending/in-progress
 * service in RTDB for this client on this line (design D9).
 */
export async function resolveActiveService(
  wpClientId: string,
  chatId: string
): Promise<string | null> {
  const whatsappClient = Store.getInstance().getWhatsAppClient(wpClientId)
  const session: Session | null | undefined = whatsappClient
    ?.getChatBot()
    ?.findSessionByChatId(chatId)

  if (session) {
    return session.service_id
  }

  return ServiceRepository.findActiveServiceId(chatId, wpClientId)
}
