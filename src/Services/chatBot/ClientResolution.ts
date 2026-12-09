import Session from '../../Models/Session'
import { ClientInterface } from '../../Interfaces/ClientInterface'
import { Store } from '../store/Store'

// Shared client resolution (design D2, chatbot-agent-conversation /
// chatbot-assistant-location-flow specs): "Usuario" and the `Chat <digits>`
// fallback name (WhatsAppClient.onMessageReceived, Store.getChatById) both
// mean "no real name is known" and must not be surfaced to the customer or
// treated as a name already on file. Imported by both the agent flow
// (AgentContextBuilder, AgentValidator, AgentExecutor) and the assistant flow
// (LocationAssistantFlow).
const PLACEHOLDER_CHAT_NAME = /^Chat \d+$/

export function isPlaceholderClientName(name: string | null | undefined): boolean {
  const trimmed = (name ?? '').trim()
  return trimmed === '' || trimmed === 'Usuario' || PLACEHOLDER_CHAT_NAME.test(trimmed)
}

/**
 * Ensures a client row exists for the session's chat, creating it silently
 * from the WhatsApp contact when it does not (design D2): the contact's
 * profile name when present, else the "Usuario" fallback already applied by
 * `ClientRepository.create` through `Store.createClient`. Never asks the
 * customer anything and never overwrites an existing client, placeholder or
 * not — renaming the placeholder is `set_client_name` (task 4.3), not this.
 */
export async function ensureClient(session: Session): Promise<ClientInterface> {
  const existing = Store.getInstance().findClientById(session.chat_id)
  if (existing) return existing

  const contact = await session.chat.getContact()
  return Store.getInstance().createClient(contact)
}
