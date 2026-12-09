// Fix F6: Store.findMessageById synthesizes an always-enabled DEFAULT_MESSAGE
// fallback (id comes back as DEFAULT_MESSAGE, not the requested one) when a
// catalog row is missing — e.g. CONFIRM_CANCEL's seed migration hasn't run yet.
// Sending that literal placeholder text to the customer would be worse than
// sending nothing, so executeServiceAction's CONFIRM_CANCEL branch must only
// send a message that really is the CONFIRM_CANCEL row.
const mockCancelService = jest.fn().mockResolvedValue(undefined)
// insistService now reports whether the requeue actually committed (fix, validator
// finding L1); default to `true` here so existing INSIST-with-a-bound-service tests
// keep their original "handled" behavior unless a test overrides it.
const mockInsistService = jest.fn().mockResolvedValue(true)
jest.mock('../../deterministic/DeterministicHandlers', () => ({
  cancelService: (...args: unknown[]) => mockCancelService(...args),
  insistService: (...args: unknown[]) => mockInsistService(...args),
}))

const mockRebookExpiredService = jest.fn().mockResolvedValue(false)
jest.mock('../RebookService', () => ({
  rebookExpiredService: (...args: unknown[]) => mockRebookExpiredService(...args),
}))

const mockGetSingleMessage = jest.fn()
jest.mock('../../Messages', () => ({
  getSingleMessage: (...args: unknown[]) => mockGetSingleMessage(...args),
}))

import { executeServiceAction } from '../ServiceActionExecutor'
import { ServiceAction } from '../ServiceActionClassifier'
import { MessagesEnum } from '../../MessagesEnum'

function buildMessage(overrides: Partial<Record<string, unknown>> = {}) {
  return {
    id: MessagesEnum.CONFIRM_CANCEL,
    name: MessagesEnum.CONFIRM_CANCEL,
    description: '',
    message: '¿Deseas cancelar tu servicio?',
    enabled: true,
    interactive: null,
    ...overrides,
  }
}

describe('executeServiceAction CONFIRM_CANCEL (fix F6)', () => {
  const sendMessage = jest.fn().mockResolvedValue(undefined)
  const logContext = {
    wpClientId: 'wp-1',
    chatId: '573001234567',
    messageId: 'wamid.1',
    hasSession: false,
  }

  beforeEach(() => {
    jest.clearAllMocks()
  })

  it('sends CONFIRM_CANCEL when the catalog row exists and is enabled', async () => {
    mockGetSingleMessage.mockReturnValue(buildMessage())

    await executeServiceAction(
      ServiceAction.CONFIRM_CANCEL,
      'svc-1',
      undefined,
      sendMessage,
      logContext
    )

    expect(sendMessage).toHaveBeenCalledTimes(1)
    expect(sendMessage).toHaveBeenCalledWith(buildMessage())
  })

  it('sends nothing when the CONFIRM_CANCEL row exists but is disabled', async () => {
    mockGetSingleMessage.mockReturnValue(buildMessage({ enabled: false }))

    await executeServiceAction(
      ServiceAction.CONFIRM_CANCEL,
      'svc-1',
      undefined,
      sendMessage,
      logContext
    )

    expect(sendMessage).not.toHaveBeenCalled()
  })

  // The regression this finding fixes: the seed migration hasn't run, so Store
  // returns its generic (always-enabled) DEFAULT_MESSAGE fallback instead of a
  // real CONFIRM_CANCEL row.
  it("sends nothing when the catalog row is missing (Store's DEFAULT_MESSAGE fallback)", async () => {
    mockGetSingleMessage.mockReturnValue({
      id: MessagesEnum.DEFAULT_MESSAGE,
      name: MessagesEnum.DEFAULT_MESSAGE,
      description: MessagesEnum.DEFAULT_MESSAGE,
      message: MessagesEnum.DEFAULT_MESSAGE,
      enabled: true,
      interactive: null,
    })

    await executeServiceAction(
      ServiceAction.CONFIRM_CANCEL,
      'svc-1',
      undefined,
      sendMessage,
      logContext
    )

    expect(sendMessage).not.toHaveBeenCalled()
  })

  it('sends nothing when there is no active service, regardless of the message', async () => {
    mockGetSingleMessage.mockReturnValue(buildMessage())

    await executeServiceAction(
      ServiceAction.CONFIRM_CANCEL,
      null,
      undefined,
      sendMessage,
      logContext
    )

    expect(sendMessage).not.toHaveBeenCalled()
    expect(mockGetSingleMessage).not.toHaveBeenCalled()
  })
})

// Fix F7: executeServiceAction now reports back whether the action actually did
// something, so callers (WhatsAppClient.runServiceActionStep, TurnDispatcher) can let
// an unhandled INSIST tap fall through to ordinary processing instead of swallowing it.
// Spec: chatbot-service-actions, "Late continue re-creates an expired service" —
// scenarios "Continue after expiry" and "Too late".
describe('executeServiceAction return value (fix F7)', () => {
  const sendMessage = jest.fn().mockResolvedValue(undefined)
  const logContext = {
    wpClientId: 'wp-1',
    chatId: '573001234567',
    messageId: 'wamid.1',
    hasSession: false,
  }

  beforeEach(() => {
    jest.clearAllMocks()
  })

  it('INSIST with an active service: handled is true, rebookExpiredService is never consulted', async () => {
    const handled = await executeServiceAction(
      ServiceAction.INSIST,
      'svc-1',
      undefined,
      sendMessage,
      logContext
    )

    expect(handled).toBe(true)
    expect(mockRebookExpiredService).not.toHaveBeenCalled()
  })

  // Fix (validator finding L1): a bound service id no longer guarantees insistService
  // did anything — it only commits while the service is still pending. A stale bound
  // id (already terminal, e.g. the session completed/went to SUPPORT while the turn
  // was in flight) must fall through to the re-book-ticket path exactly like no bound
  // id at all, instead of dead-ending with `handled: true` and nothing actually sent.
  it('INSIST with a bound service that insistService could not requeue: falls through to rebookExpiredService', async () => {
    mockInsistService.mockResolvedValue(false)
    mockRebookExpiredService.mockResolvedValue(true)

    const handled = await executeServiceAction(
      ServiceAction.INSIST,
      'svc-1',
      undefined,
      sendMessage,
      logContext
    )

    expect(handled).toBe(true)
    expect(mockRebookExpiredService).toHaveBeenCalledWith(
      logContext.wpClientId,
      logContext.chatId,
      undefined,
      sendMessage
    )
  })

  it('INSIST with no active service and a live re-book ticket: handled is true (spec "Continue after expiry")', async () => {
    mockRebookExpiredService.mockResolvedValue(true)

    const handled = await executeServiceAction(
      ServiceAction.INSIST,
      null,
      undefined,
      sendMessage,
      logContext
    )

    expect(handled).toBe(true)
    expect(mockRebookExpiredService).toHaveBeenCalledWith(
      logContext.wpClientId,
      logContext.chatId,
      undefined,
      sendMessage
    )
  })

  it('INSIST with no active service and no live re-book ticket: handled is false (spec "Too late")', async () => {
    mockRebookExpiredService.mockResolvedValue(false)

    const handled = await executeServiceAction(
      ServiceAction.INSIST,
      null,
      undefined,
      sendMessage,
      logContext
    )

    expect(handled).toBe(false)
  })

  it('CANCEL is always handled, even with no active service', async () => {
    const handled = await executeServiceAction(
      ServiceAction.CANCEL,
      null,
      undefined,
      sendMessage,
      logContext
    )

    expect(handled).toBe(true)
  })
})
