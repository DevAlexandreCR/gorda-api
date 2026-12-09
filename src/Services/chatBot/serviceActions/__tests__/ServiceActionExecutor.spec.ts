// Fix F6: Store.findMessageById synthesizes an always-enabled DEFAULT_MESSAGE
// fallback (id comes back as DEFAULT_MESSAGE, not the requested one) when a
// catalog row is missing — e.g. CONFIRM_CANCEL's seed migration hasn't run yet.
// Sending that literal placeholder text to the customer would be worse than
// sending nothing, so executeServiceAction's CONFIRM_CANCEL branch must only
// send a message that really is the CONFIRM_CANCEL row.
const mockCancelService = jest.fn().mockResolvedValue(undefined)
const mockInsistService = jest.fn().mockResolvedValue(undefined)
jest.mock('../../deterministic/DeterministicHandlers', () => ({
  cancelService: (...args: unknown[]) => mockCancelService(...args),
  insistService: (...args: unknown[]) => mockInsistService(...args),
}))

const mockRebookExpiredService = jest.fn().mockResolvedValue(undefined)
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
