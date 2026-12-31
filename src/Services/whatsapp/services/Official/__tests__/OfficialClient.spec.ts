jest.mock('axios')

jest.mock('@sentry/node', () => ({
  captureException: jest.fn(),
  captureMessage: jest.fn(),
}))

jest.mock('../../../../queue/QueueService', () => ({
  __esModule: true,
  default: {
    getInstance: jest.fn().mockReturnValue({
      addQueue: jest.fn(),
      addWorker: jest.fn(),
      add: jest.fn(),
    }),
  },
}))

jest.mock('../../../../store/Store', () => ({
  Store: {
    getInstance: jest.fn().mockReturnValue({
      getChats: jest.fn(),
      findClientById: jest.fn(),
      getChatById: jest.fn(),
    }),
  },
}))

jest.mock('../../../../../Repositories/MessageRepository', () => ({
  __esModule: true,
  default: {
    addMessage: jest.fn(),
  },
}))

const mockOutboundDeliveries = {
  recordAccepted: jest.fn(),
  recordRefused: jest.fn(),
  applyStatus: jest.fn(),
}

jest.mock('../../../../../Repositories/OutboundDeliveryRepository', () => ({
  __esModule: true,
  default: jest.fn().mockImplementation(() => mockOutboundDeliveries),
}))

import axios from 'axios'
import * as Sentry from '@sentry/node'
import { OfficialClient } from '../OfficialClient'
import { WpClient } from '../../../../../Interfaces/WpClient'
import { WpClients } from '../../../constants/WPClients'
import { WpEvents } from '../../../constants/WpEvents'
import config from '../../../../../../config'
import { Store } from '../../../../store/Store'
import MessageRepository from '../../../../../Repositories/MessageRepository'
import { sanitizeInteractiveForOfficial } from '../Constants/InteractiveLimits'
import { Interactive } from '../Constants/Interactive'
import { ChatBotMessage } from '../../../../../Types/ChatBotMessage'
import Container from '../../../../../Container/Container'
import DateHelper from '../../../../../Helpers/DateHelper'

const mockedAxios = axios as jest.Mocked<typeof axios>
const mockedSentry = Sentry as jest.Mocked<typeof Sentry>
const { AxiosError, isAxiosError } = jest.requireActual<typeof import('axios')>('axios')

mockedAxios.isAxiosError.mockImplementation(isAxiosError)

function buildAxiosError(code: string, response?: { status: number; data: unknown }) {
  return new AxiosError(
    'request failed',
    code,
    undefined,
    undefined,
    response as unknown as ConstructorParameters<typeof AxiosError>[4]
  )
}

const flushPromises = () => new Promise((resolve) => setImmediate(resolve))

const wpClient: WpClient = {
  id: 'wp-client-1',
  alias: 'Test Client',
  wpNotifications: false,
  full: false,
  chatBot: true,
  assistant: false,
  agentInTrip: false,
  service: WpClients.OFFICIAL,
}

describe('OfficialClient.sendTypingIndicator (spec: chatbot-typing-indicator)', () => {
  let client: OfficialClient

  beforeEach(() => {
    jest.clearAllMocks()
    client = new OfficialClient(wpClient)
  })

  it('POSTs the exact official payload shape to the client message URL with a 3s timeout', async () => {
    mockedAxios.post.mockResolvedValue({ data: {} })

    await client.sendTypingIndicator('573001234567@c.us', 'wamid.HBgMOTI=')

    expect(mockedAxios.post).toHaveBeenCalledTimes(1)
    const [url, data, options] = mockedAxios.post.mock.calls[0]

    expect(url).toBe(config.WAPI_URL + wpClient.id + '/messages')
    expect(data).toEqual({
      messaging_product: 'whatsapp',
      status: 'read',
      message_id: 'wamid.HBgMOTI=',
      typing_indicator: { type: 'text' },
    })
    expect(options).toMatchObject({ timeout: 3000 })
  })

  it('swallows a WAPI rejection: logs via console.warn and resolves without throwing', async () => {
    const error = { response: { data: { error: { message: 'bad request' } } } }
    mockedAxios.post.mockRejectedValue(error)
    const warnSpy = jest.spyOn(console, 'warn').mockImplementation(() => {})

    await expect(
      client.sendTypingIndicator('573001234567@c.us', 'wamid.HBgMOTI=')
    ).resolves.toBeUndefined()

    expect(warnSpy).toHaveBeenCalledWith('Failed to send typing indicator:', error.response.data)

    warnSpy.mockRestore()
  })

  it('swallows a timeout (no response) via the error message branch', async () => {
    const error = { message: 'timeout of 3000ms exceeded' }
    mockedAxios.post.mockRejectedValue(error)
    const warnSpy = jest.spyOn(console, 'warn').mockImplementation(() => {})

    await expect(
      client.sendTypingIndicator('573001234567@c.us', 'wamid.HBgMOTI=')
    ).resolves.toBeUndefined()

    expect(warnSpy).toHaveBeenCalledWith('Failed to send typing indicator:', error.message)

    warnSpy.mockRestore()
  })
})

describe('OfficialClient.on / removeAllListeners (spec: wp-inbound-single-processing, task 1.4)', () => {
  let client: OfficialClient

  beforeEach(() => {
    jest.clearAllMocks()
    client = new OfficialClient(wpClient)
  })

  it('removeAllListeners() detaches previously registered callbacks', () => {
    const callback = jest.fn()
    client.on(WpEvents.MESSAGE_RECEIVED, callback)

    client.removeAllListeners()
    client.triggerEvent(WpEvents.MESSAGE_RECEIVED, 'some-arg')

    expect(callback).not.toHaveBeenCalled()
  })

  it('registers a single callback normally: triggerEvent invokes it exactly once', () => {
    const callback = jest.fn()
    client.on(WpEvents.MESSAGE_RECEIVED, callback)

    client.triggerEvent(WpEvents.MESSAGE_RECEIVED, 'some-arg')

    expect(callback).toHaveBeenCalledTimes(1)
    expect(callback).toHaveBeenCalledWith('some-arg')
  })

  it('logs a warning (and reports to Sentry) when a second callback is registered for the same event, while still registering both', () => {
    const warnSpy = jest.spyOn(console, 'warn').mockImplementation(() => {})
    const firstCallback = jest.fn()
    const secondCallback = jest.fn()

    client.on(WpEvents.MESSAGE_RECEIVED, firstCallback)
    expect(warnSpy).not.toHaveBeenCalled()
    expect(mockedSentry.captureMessage).not.toHaveBeenCalled()

    client.on(WpEvents.MESSAGE_RECEIVED, secondCallback)

    expect(warnSpy).toHaveBeenCalledWith(
      '[OfficialClientDuplicateListener]',
      expect.stringContaining(wpClient.id)
    )
    expect(mockedSentry.captureMessage).toHaveBeenCalledWith(
      'OfficialClient: duplicate event registration',
      expect.objectContaining({
        level: 'warning',
        extra: expect.objectContaining({
          wpClientId: wpClient.id,
          event: WpEvents.MESSAGE_RECEIVED,
          callbackCount: 2,
        }),
      })
    )

    // Registration behavior is unchanged: both callbacks remain registered and fire.
    client.triggerEvent(WpEvents.MESSAGE_RECEIVED, 'payload')
    expect(firstCallback).toHaveBeenCalledWith('payload')
    expect(secondCallback).toHaveBeenCalledWith('payload')

    warnSpy.mockRestore()
  })
})

function buildMessage(interactive: Interactive | null): ChatBotMessage {
  return {
    id: 'msg-1',
    name: 'catalog',
    description: 'test message',
    message: 'body text',
    enabled: true,
    interactive,
  }
}

describe('sanitizeInteractiveForOfficial (spec: official-interactive-length-limits)', () => {
  it('truncates an over-limit list row title with a single ellipsis, leaving description untouched', () => {
    const interactive: Interactive = {
      type: 'list',
      action: {
        button: 'Ver opciones',
        sections: [
          {
            title: 'Resultados',
            rows: [
              {
                id: 'row-1',
                title: 'Campanario Centro Comercial',
                description: 'Bogotá, Colombia',
              },
            ],
          },
        ],
      },
    }

    const sanitized = sanitizeInteractiveForOfficial(interactive)
    const row = sanitized.action.sections![0].rows[0]

    expect(row.title).toBe('Campanario Centro Comer…')
    expect(row.title.length).toBe(24)
    expect(row.description).toBe('Bogotá, Colombia')
  })

  it('truncates action.button, section title, reply.title, header, footer and body when they exceed their limits', () => {
    const interactive: Interactive = {
      type: 'button',
      body: { text: 'x'.repeat(1030) },
      header: { type: 'text', text: 'x'.repeat(65) },
      footer: { text: 'x'.repeat(65) },
      action: {
        button: 'Abrir lista de opciones aquí',
        sections: [{ title: 'Una sección con un título largo', rows: [{ id: 'r1', title: 'ok' }] }],
        buttons: [{ type: 'reply', reply: { id: 'b1', title: 'Una etiqueta muy larga' } }],
      },
    }

    const sanitized = sanitizeInteractiveForOfficial(interactive)

    expect(sanitized.body!.text.length).toBe(1024)
    expect(sanitized.body!.text.endsWith('…')).toBe(true)
    expect(sanitized.header!.text.length).toBe(60)
    expect(sanitized.footer!.text.length).toBe(60)
    expect(sanitized.action.button!.length).toBe(20)
    expect(sanitized.action.sections![0].title!.length).toBe(24)
    expect(sanitized.action.buttons![0].reply!.title.length).toBe(20)
  })

  it('returns a value unchanged (deep-equal) when every field is already inside its limit', () => {
    const interactive: Interactive = {
      type: 'list',
      body: { text: 'Elige una opción' },
      header: { type: 'text', text: 'Encabezado' },
      footer: { text: 'Pie de página' },
      action: {
        button: 'Abrir',
        sections: [
          {
            title: 'Sección',
            rows: [{ id: 'row-1', title: 'Opción corta', description: 'Descripción corta' }],
          },
        ],
        buttons: [{ type: 'reply', reply: { id: 'b1', title: 'Sí' } }],
      },
    }

    const sanitized = sanitizeInteractiveForOfficial(interactive)

    expect(sanitized).toEqual(interactive)
  })

  it('does not mutate the original interactive object', () => {
    const interactive: Interactive = {
      type: 'list',
      action: {
        button: 'Ver opciones',
        sections: [
          {
            title: 'Resultados',
            rows: [{ id: 'row-1', title: 'Campanario Centro Comercial' }],
          },
        ],
      },
    }
    const snapshot = JSON.parse(JSON.stringify(interactive))

    sanitizeInteractiveForOfficial(interactive)

    expect(interactive).toEqual(snapshot)
  })

  it('passes a location_request_message through unchanged', () => {
    const interactive: Interactive = {
      type: 'location_request_message',
      body: { text: 'Comparte tu ubicación' },
      action: { name: 'send_location' },
    }

    const sanitized = sanitizeInteractiveForOfficial(interactive)

    expect(sanitized).toEqual(interactive)
  })
})

describe('OfficialClient.text interactive sanitization (spec: official-interactive-length-limits)', () => {
  let client: OfficialClient
  const mockedStore = Store.getInstance() as unknown as {
    findClientById: jest.Mock
    getChatById: jest.Mock
  }
  const mockedMessageRepository = MessageRepository as jest.Mocked<typeof MessageRepository>

  beforeEach(() => {
    jest.clearAllMocks()
    client = new OfficialClient(wpClient)
    mockedStore.findClientById.mockReturnValue(undefined)
    mockedStore.getChatById.mockResolvedValue({ id: 'chat-1' })
    mockedAxios.post.mockResolvedValue({ data: { messages: [{ id: 'wamid.1' }] } })
  })

  it('sends the sanitized interactive to the Cloud API and persists it, without mutating message.interactive', async () => {
    const interactive: Interactive = {
      type: 'list',
      action: {
        button: 'Ver opciones',
        sections: [
          {
            title: 'Resultados',
            rows: [{ id: 'row-1', title: 'Campanario Centro Comercial' }],
          },
        ],
      },
    }
    const originalSnapshot = JSON.parse(JSON.stringify(interactive))
    const message = buildMessage(interactive)

    await client.text('573001234567@c.us', message)

    const [, postedData] = mockedAxios.post.mock.calls[0]
    const sentInteractive = (postedData as unknown as { interactive: Interactive }).interactive
    expect(sentInteractive.action.sections![0].rows[0].title).toBe('Campanario Centro Comer…')
    expect(mockedMessageRepository.addMessage).toHaveBeenCalledWith(
      wpClient.id,
      'chat-1',
      expect.objectContaining({
        interactive: expect.objectContaining({
          action: expect.objectContaining({
            sections: [
              expect.objectContaining({
                rows: [expect.objectContaining({ title: 'Campanario Centro Comer…' })],
              }),
            ],
          }),
        }),
      })
    )
    expect(message.interactive).toEqual(originalSnapshot)
  })
})

describe('OfficialClient.text candidate list numbering (spec: chatbot-candidate-list)', () => {
  let client: OfficialClient
  const mockedStore = Store.getInstance() as unknown as {
    findClientById: jest.Mock
    getChatById: jest.Mock
  }
  const mockedMessageRepository = MessageRepository as jest.Mocked<typeof MessageRepository>

  beforeEach(() => {
    jest.clearAllMocks()
    client = new OfficialClient(wpClient)
    mockedStore.findClientById.mockReturnValue(undefined)
    mockedStore.getChatById.mockResolvedValue({ id: 'chat-1' })
    mockedAxios.post.mockResolvedValue({ data: { messages: [{ id: 'wamid.1' }] } })
  })

  function buildListInteractive(bodyText: string, rowTitles: string[]): Interactive {
    return {
      type: 'list',
      body: { text: bodyText },
      action: {
        button: 'Ver opciones',
        sections: [
          {
            rows: rowTitles.map((title, index) => ({ id: `row-${index + 1}`, title })),
          },
        ],
      },
    }
  }

  it('appends the numbered candidate names to the body without mutating the original interactive', async () => {
    const interactive = buildListInteractive('¿Cuál de estas opciones es la correcta?', [
      'A',
      'B',
      'C',
      'Ninguno de estos',
    ])
    const originalSnapshot = JSON.parse(JSON.stringify(interactive))
    const message = buildMessage(interactive)

    await client.text('573001234567@c.us', message)

    const [, postedData] = mockedAxios.post.mock.calls[0]
    const sentInteractive = (postedData as unknown as { interactive: Interactive }).interactive
    expect(sentInteractive.body!.text.endsWith('1. A\n2. B\n3. C\n4. Ninguno de estos')).toBe(true)
    expect(mockedMessageRepository.addMessage).toHaveBeenCalledTimes(1)
    expect(message.interactive).toEqual(originalSnapshot)
  })

  it('truncates a body that would exceed 1024 chars (after appending the numbered names) with an ellipsis', async () => {
    const interactive = buildListInteractive('x'.repeat(1020), ['A', 'B'])
    const message = buildMessage(interactive)

    await client.text('573001234567@c.us', message)

    const [, postedData] = mockedAxios.post.mock.calls[0]
    const sentInteractive = (postedData as unknown as { interactive: Interactive }).interactive
    expect(sentInteractive.body!.text.length).toBe(1024)
    expect(sentInteractive.body!.text.endsWith('…')).toBe(true)
  })
})

describe('OfficialClient.text outboundId convergence (fix-wp-notification-double-send)', () => {
  let client: OfficialClient
  const mockedStore = Store.getInstance() as unknown as {
    findClientById: jest.Mock
    getChatById: jest.Mock
  }
  const mockedMessageRepository = MessageRepository as jest.Mocked<typeof MessageRepository>

  beforeEach(() => {
    jest.clearAllMocks()
    client = new OfficialClient(wpClient)
    mockedStore.findClientById.mockReturnValue(undefined)
    mockedStore.getChatById.mockResolvedValue({ id: 'chat-1' })
    mockedAxios.post.mockResolvedValue({ data: { messages: [{ id: 'wamid.1' }] } })
  })

  it('persists the row under message.outboundId when set, not the wamid', async () => {
    const message = buildMessage(null)
    message.outboundId = 'turn-outbound-id-1'

    await client.text('573001234567@c.us', message)

    expect(mockedMessageRepository.addMessage).toHaveBeenCalledWith(
      wpClient.id,
      'chat-1',
      expect.objectContaining({ id: 'turn-outbound-id-1' })
    )
  })

  it('falls back to the Cloud API wamid when outboundId is absent (existing behaviour)', async () => {
    const message = buildMessage(null)

    await client.text('573001234567@c.us', message)

    expect(mockedMessageRepository.addMessage).toHaveBeenCalledWith(
      wpClient.id,
      'chat-1',
      expect.objectContaining({ id: 'wamid.1' })
    )
  })
})

describe('OfficialClient.initialize (fix: boot-time Graph API check hang/timeout)', () => {
  let client: OfficialClient

  beforeEach(() => {
    jest.clearAllMocks()
    jest.useFakeTimers()
    client = new OfficialClient(wpClient)
  })

  afterEach(() => {
    jest.useRealTimers()
  })

  function listenersFor(c: OfficialClient) {
    const authenticated = jest.fn()
    const ready = jest.fn()
    const disconnected = jest.fn()
    c.on(WpEvents.AUTHENTICATED, authenticated)
    c.on(WpEvents.READY, ready)
    c.on(WpEvents.DISCONNECTED, disconnected)
    return { authenticated, ready, disconnected }
  }

  it('succeeds on the first try: one GET, AUTHENTICATED and READY once each, no Sentry, no DISCONNECTED', async () => {
    mockedAxios.get.mockResolvedValue({ data: { id: 'phone-id' } })
    const { authenticated, ready, disconnected } = listenersFor(client)

    const initializePromise = client.initialize()
    await jest.runAllTimersAsync()
    await initializePromise

    expect(mockedAxios.get).toHaveBeenCalledTimes(1)
    expect(authenticated).toHaveBeenCalledTimes(1)
    expect(ready).toHaveBeenCalledTimes(1)
    expect(disconnected).not.toHaveBeenCalled()
    expect(mockedSentry.captureException).not.toHaveBeenCalled()
  })

  it('retries after two failures and succeeds on the third attempt: 3 GETs, READY once, no Sentry', async () => {
    mockedAxios.get
      .mockRejectedValueOnce({ message: 'timeout of 10000ms exceeded' })
      .mockRejectedValueOnce({ message: 'timeout of 10000ms exceeded' })
      .mockResolvedValueOnce({ data: { id: 'phone-id' } })
    const { authenticated, ready, disconnected } = listenersFor(client)

    const initializePromise = client.initialize()
    await jest.runAllTimersAsync()
    await initializePromise

    expect(mockedAxios.get).toHaveBeenCalledTimes(3)
    expect(authenticated).toHaveBeenCalledTimes(1)
    expect(ready).toHaveBeenCalledTimes(1)
    expect(disconnected).not.toHaveBeenCalled()
    expect(mockedSentry.captureException).not.toHaveBeenCalled()
  })

  it('fails open after three failures: 3 GETs, AUTHENTICATED/READY still fire once, Sentry reports it, DISCONNECTED never fires, and initialize() resolves', async () => {
    const error = { message: 'timeout of 10000ms exceeded' }
    mockedAxios.get.mockRejectedValue(error)
    const { authenticated, ready, disconnected } = listenersFor(client)

    const initializePromise = client.initialize()
    await jest.runAllTimersAsync()

    await expect(initializePromise).resolves.toBeUndefined()
    expect(mockedAxios.get).toHaveBeenCalledTimes(3)
    expect(authenticated).toHaveBeenCalledTimes(1)
    expect(ready).toHaveBeenCalledTimes(1)
    expect(disconnected).not.toHaveBeenCalled()
    expect(mockedSentry.captureException).toHaveBeenCalledWith(error)
  })

  it('shares a single run across concurrent initialize() calls: one run worth of GETs, READY fires once', async () => {
    mockedAxios.get.mockResolvedValue({ data: { id: 'phone-id' } })
    const { ready } = listenersFor(client)

    const first = client.initialize()
    const second = client.initialize()
    await jest.runAllTimersAsync()
    await Promise.all([first, second])

    expect(mockedAxios.get).toHaveBeenCalledTimes(1)
    expect(ready).toHaveBeenCalledTimes(1)
  })

  it('runs a fresh check on a later call once the previous run has settled', async () => {
    mockedAxios.get.mockResolvedValue({ data: { id: 'phone-id' } })

    const first = client.initialize()
    await jest.runAllTimersAsync()
    await first

    const second = client.initialize()
    await jest.runAllTimersAsync()
    await second

    expect(mockedAxios.get).toHaveBeenCalledTimes(2)
  })

  it('uses a 10 000ms timeout for the connection check GET', async () => {
    mockedAxios.get.mockResolvedValue({ data: { id: 'phone-id' } })

    const initializePromise = client.initialize()
    await jest.runAllTimersAsync()
    await initializePromise

    const [, options] = mockedAxios.get.mock.calls[0]
    expect(options).toMatchObject({ timeout: 10000 })
  })

  it('a READY listener throwing does not retry the connection check: GET called once, READY invoked once', async () => {
    mockedAxios.get.mockResolvedValue({ data: { id: 'phone-id' } })
    const readyError = new Error('listener boom')
    const ready = jest.fn(() => {
      throw readyError
    })
    client.on(WpEvents.READY, ready)

    const initializePromise = client.initialize()
    // Attach a handler immediately so the rejection that surfaces while
    // draining fake timers below is never briefly unhandled.
    const settled = initializePromise.then(
      () => ({ status: 'resolved' as const }),
      (error) => ({ status: 'rejected' as const, error })
    )
    await jest.runAllTimersAsync()

    const result = await settled
    expect(result).toEqual({ status: 'rejected', error: readyError })
    expect(mockedAxios.get).toHaveBeenCalledTimes(1)
    expect(ready).toHaveBeenCalledTimes(1)
  })
})

describe('OfficialClient.requestContactInfo (design: support-wp-bsuid-phone-request D3)', () => {
  let client: OfficialClient
  const mockedStore = Store.getInstance() as unknown as {
    findClientById: jest.Mock
    getChatById: jest.Mock
  }
  const mockedMessageRepository = MessageRepository as jest.Mocked<typeof MessageRepository>
  const BSUID = 'CO.4510540692592955'

  beforeEach(() => {
    jest.clearAllMocks()
    client = new OfficialClient(wpClient)
  })

  it('POSTs the exact ApiRecipientMessage payload: no `to` key, recipient set to the BSUID, interactive.type is request_contact_info', async () => {
    mockedAxios.post.mockResolvedValue({ data: { messages: [{ id: 'wamid.req-1' }] } })

    await client.requestContactInfo(BSUID, 'Por favor comparte tu número de teléfono.')

    expect(mockedAxios.post).toHaveBeenCalledTimes(1)
    const [url, data, options] = mockedAxios.post.mock.calls[0]

    expect(url).toBe(config.WAPI_URL + wpClient.id + '/messages')
    expect(data).toEqual({
      messaging_product: 'whatsapp',
      recipient_type: 'individual',
      recipient: BSUID,
      type: 'interactive',
      interactive: {
        type: 'request_contact_info',
        body: { text: 'Por favor comparte tu número de teléfono.' },
        action: { name: 'request_contact_info' },
      },
    })
    expect(data).not.toHaveProperty('to')
    expect(options).toMatchObject({ timeout: 5000 })
  })

  it('truncates an over-limit body through the existing truncateBody helper', async () => {
    mockedAxios.post.mockResolvedValue({ data: { messages: [{ id: 'wamid.req-2' }] } })
    const longBody = 'x'.repeat(1030)

    await client.requestContactInfo(BSUID, longBody)

    const [, data] = mockedAxios.post.mock.calls[0]
    const sent = data as unknown as { interactive: { body: { text: string } } }
    expect(sent.interactive.body.text.length).toBe(1024)
    expect(sent.interactive.body.text.endsWith('…')).toBe(true)
  })

  it('never touches the chat/queue path: no getChatById, no addMessage, no queue add', async () => {
    mockedAxios.post.mockResolvedValue({ data: { messages: [{ id: 'wamid.req-3' }] } })

    await client.requestContactInfo(BSUID, 'hola')

    expect(mockedStore.getChatById).not.toHaveBeenCalled()
    expect(mockedMessageRepository.addMessage).not.toHaveBeenCalled()
  })

  it('rethrows and logs error.response.data on a rejected axios call', async () => {
    const error = {
      response: { data: { error: { message: 'Unsupported recipient', code: 131062 } } },
    }
    mockedAxios.post.mockRejectedValue(error)
    const logSpy = jest.spyOn(console, 'log').mockImplementation(() => {})

    await expect(client.requestContactInfo(BSUID, 'hola')).rejects.toBe(error)

    expect(logSpy).toHaveBeenCalledWith(error.response.data)

    logSpy.mockRestore()
  })
})

describe('OfficialClient outbound delivery ledger (spec: wp-outbound-delivery-tracking)', () => {
  const NOW = 1798600000
  const PHONE = '573001234567'
  const BSUID = 'CO.4510540692592955'
  const SENSITIVE_SQL = 'INSERT INTO whatsapp_outbound_deliveries'

  const mockedStore = Store.getInstance() as unknown as {
    findClientById: jest.Mock
    getChatById: jest.Mock
  }
  const mockedMessageRepository = MessageRepository as jest.Mocked<typeof MessageRepository>
  const unhandledRejection = jest.fn()

  let client: OfficialClient
  let logSpy: jest.SpyInstance
  let warnSpy: jest.SpyInstance
  let errorSpy: jest.SpyInstance

  beforeEach(() => {
    jest.clearAllMocks()
    mockOutboundDeliveries.recordAccepted.mockReset().mockResolvedValue(undefined)
    mockOutboundDeliveries.recordRefused.mockReset().mockResolvedValue(undefined)
    jest.spyOn(DateHelper, 'unix').mockReturnValue(NOW)
    logSpy = jest.spyOn(console, 'log').mockImplementation(() => {})
    warnSpy = jest.spyOn(console, 'warn').mockImplementation(() => {})
    errorSpy = jest.spyOn(console, 'error').mockImplementation(() => {})
    process.on('unhandledRejection', unhandledRejection)

    client = new OfficialClient(wpClient)
    mockedStore.findClientById.mockReturnValue(undefined)
    mockedStore.getChatById.mockResolvedValue({ id: 'chat-1' })
    mockedAxios.post.mockResolvedValue({ data: { messages: [{ id: 'wamid.1' }] } })
  })

  afterEach(async () => {
    await flushPromises()
    process.off('unhandledRejection', unhandledRejection)
    jest.restoreAllMocks()
    expect(unhandledRejection).not.toHaveBeenCalled()
  })

  function buildKindMessage(outboundId?: string): ChatBotMessage {
    return { ...buildMessage(null), id: 'DRIVER_ARRIVED', outboundId }
  }

  const repositoryFailures: [string, () => void][] = [
    [
      'rejects',
      () => {
        const failure = Object.assign(new Error('db down'), { sql: SENSITIVE_SQL })
        mockOutboundDeliveries.recordAccepted.mockRejectedValue(failure)
        mockOutboundDeliveries.recordRefused.mockRejectedValue(failure)
      },
    ],
    [
      'throws synchronously',
      () => {
        const failure = () => {
          throw Object.assign(new Error('db down'), { sql: SENSITIVE_SQL })
        }
        mockOutboundDeliveries.recordAccepted.mockImplementation(failure)
        mockOutboundDeliveries.recordRefused.mockImplementation(failure)
      },
    ],
    [
      'cannot be resolved',
      () => {
        jest.spyOn(Container, 'getOutboundDeliveryRepository').mockImplementation(() => {
          throw Object.assign(new Error('db down'), { sql: SENSITIVE_SQL })
        })
      },
    ],
  ]

  function expectOnlyFailureMessageLogged() {
    expect(errorSpy.mock.calls).toEqual([['Outbound delivery record failed:', 'db down']])
  }

  describe('text()', () => {
    it('records an accepted send with the wamid, kind, recipient and chat row id', async () => {
      await client.text(`${PHONE}@c.us`, buildKindMessage())

      expect(mockOutboundDeliveries.recordAccepted.mock.calls).toEqual([
        [
          {
            wpClientId: wpClient.id,
            transport: 'api-official',
            recipient: PHONE,
            messageKind: 'DRIVER_ARRIVED',
            providerMessageId: 'wamid.1',
            chatMessageId: 'wamid.1',
            acceptedAt: NOW,
          },
        ],
      ])
      expect(mockOutboundDeliveries.recordRefused).not.toHaveBeenCalled()
    })

    it('keeps the wamid as provider id and the outboundId as chat row id when both exist', async () => {
      await client.text(`${PHONE}@c.us`, buildKindMessage('turn-outbound-id-1'))

      expect(mockOutboundDeliveries.recordAccepted).toHaveBeenCalledWith(
        expect.objectContaining({
          providerMessageId: 'wamid.1',
          chatMessageId: 'turn-outbound-id-1',
        })
      )
      expect(mockedMessageRepository.addMessage).toHaveBeenCalledWith(
        wpClient.id,
        'chat-1',
        expect.objectContaining({ id: 'turn-outbound-id-1' })
      )
    })

    it('records nothing and logs a line when the response carries no provider id', async () => {
      mockedAxios.post.mockResolvedValue({ data: { messages: [] } })

      await expect(client.text(`${PHONE}@c.us`, buildKindMessage())).resolves.toBeUndefined()

      expect(mockOutboundDeliveries.recordAccepted).not.toHaveBeenCalled()
      expect(mockOutboundDeliveries.recordRefused).not.toHaveBeenCalled()
      expect(warnSpy).toHaveBeenCalledTimes(1)
      expect(JSON.stringify(warnSpy.mock.calls)).not.toContain(PHONE)
      expect(mockedMessageRepository.addMessage).toHaveBeenCalledTimes(1)
    })

    it('does not wait for the ledger write: text() resolves while it never settles', async () => {
      mockOutboundDeliveries.recordAccepted.mockReturnValue(new Promise(() => {}))

      await expect(client.text(`${PHONE}@c.us`, buildKindMessage())).resolves.toBeUndefined()
    })

    it('records the provider code and message, and still rejects with the same error', async () => {
      const data = { error: { code: 131056, message: 'Pair rate limit hit' } }
      const error = buildAxiosError('ERR_BAD_REQUEST', { status: 400, data })
      mockedAxios.post.mockRejectedValue(error)

      await expect(client.text(`${PHONE}@c.us`, buildKindMessage())).rejects.toBe(error)

      expect(mockOutboundDeliveries.recordRefused.mock.calls).toEqual([
        [
          {
            wpClientId: wpClient.id,
            transport: 'api-official',
            recipient: PHONE,
            messageKind: 'DRIVER_ARRIVED',
            errorCode: '131056',
            errorTitle: 'Pair rate limit hit',
            failedAt: NOW,
          },
        ],
      ])
      expect(mockOutboundDeliveries.recordAccepted).not.toHaveBeenCalled()
      expect(mockedMessageRepository.addMessage).not.toHaveBeenCalled()
      expect(logSpy).toHaveBeenCalledWith(data)
    })

    it.each([
      [
        'http_502 for an answer without a provider code',
        buildAxiosError('ERR_BAD_RESPONSE', { status: 502, data: '<html>Bad Gateway</html>' }),
        'http_502',
      ],
      [
        'http_504 for an empty answer whose axios code is ETIMEDOUT',
        buildAxiosError('ETIMEDOUT', { status: 504, data: null }),
        'http_504',
      ],
      [
        'the provider code 0, which is a real code',
        buildAxiosError('ERR_BAD_REQUEST', { status: 401, data: { error: { code: 0 } } }),
        '0',
      ],
      ['timeout for ECONNABORTED', buildAxiosError('ECONNABORTED'), 'timeout'],
      ['timeout for ETIMEDOUT', buildAxiosError('ETIMEDOUT'), 'timeout'],
      ['network for any other code without a response', buildAxiosError('ENOTFOUND'), 'network'],
    ])('records %s', async (_name, error, errorCode) => {
      mockedAxios.post.mockRejectedValue(error)

      await expect(client.text(`${PHONE}@c.us`, buildKindMessage())).rejects.toBe(error)

      expect(mockOutboundDeliveries.recordRefused).toHaveBeenCalledTimes(1)
      expect(mockOutboundDeliveries.recordRefused).toHaveBeenCalledWith(
        expect.objectContaining({ errorCode, errorTitle: null })
      )
    })

    it('records nothing for a non-request error that reaches the catch', async () => {
      const error = new Error('chat row failed')
      mockedMessageRepository.addMessage.mockImplementationOnce(() => {
        throw error
      })

      await expect(client.text(`${PHONE}@c.us`, buildKindMessage())).rejects.toBe(error)

      expect(mockOutboundDeliveries.recordAccepted).not.toHaveBeenCalled()
      expect(mockOutboundDeliveries.recordRefused).not.toHaveBeenCalled()
    })

    it.each(repositoryFailures)(
      'an accepted send is unaffected when the repository %s',
      async (_name, breakRepository) => {
        breakRepository()

        await expect(client.text(`${PHONE}@c.us`, buildKindMessage())).resolves.toBeUndefined()
        await flushPromises()

        expect(mockedMessageRepository.addMessage).toHaveBeenCalledTimes(1)
        expect(mockedMessageRepository.addMessage).toHaveBeenCalledWith(
          wpClient.id,
          'chat-1',
          expect.objectContaining({ id: 'wamid.1' })
        )
        expect(mockOutboundDeliveries.recordRefused).not.toHaveBeenCalled()
        expectOnlyFailureMessageLogged()
      }
    )

    it.each(repositoryFailures)(
      'a refused send still rejects with its own error when the repository %s',
      async (_name, breakRepository) => {
        breakRepository()
        const error = buildAxiosError('ECONNABORTED')
        mockedAxios.post.mockRejectedValue(error)

        await expect(client.text(`${PHONE}@c.us`, buildKindMessage())).rejects.toBe(error)
        await flushPromises()

        expect(mockedMessageRepository.addMessage).not.toHaveBeenCalled()
        expectOnlyFailureMessageLogged()
      }
    )
  })

  describe('requestContactInfo()', () => {
    it('records the accepted request with kind ASK_FOR_PHONE_NUMBER and the user id as recipient', async () => {
      await client.requestContactInfo(BSUID, 'hola')

      expect(mockOutboundDeliveries.recordAccepted.mock.calls).toEqual([
        [
          {
            wpClientId: wpClient.id,
            transport: 'api-official',
            recipient: BSUID,
            messageKind: 'ASK_FOR_PHONE_NUMBER',
            providerMessageId: 'wamid.1',
            chatMessageId: null,
            acceptedAt: NOW,
          },
        ],
      ])
      expect(logSpy).toHaveBeenCalledWith('Contact info requested for', BSUID, 'wamid', 'wamid.1')
    })

    it('records nothing when the response carries no provider id', async () => {
      mockedAxios.post.mockResolvedValue({ data: {} })

      await expect(client.requestContactInfo(BSUID, 'hola')).resolves.toBeUndefined()

      expect(mockOutboundDeliveries.recordAccepted).not.toHaveBeenCalled()
      expect(mockOutboundDeliveries.recordRefused).not.toHaveBeenCalled()
    })

    it('records a refused request and still throws the same error', async () => {
      const data = { error: { code: 131062, message: 'Unsupported recipient' } }
      const error = buildAxiosError('ERR_BAD_REQUEST', { status: 400, data })
      mockedAxios.post.mockRejectedValue(error)

      await expect(client.requestContactInfo(BSUID, 'hola')).rejects.toBe(error)

      expect(mockOutboundDeliveries.recordRefused.mock.calls).toEqual([
        [
          {
            wpClientId: wpClient.id,
            transport: 'api-official',
            recipient: BSUID,
            messageKind: 'ASK_FOR_PHONE_NUMBER',
            errorCode: '131062',
            errorTitle: 'Unsupported recipient',
            failedAt: NOW,
          },
        ],
      ])
      expect(logSpy).toHaveBeenCalledWith(data)
    })

    it.each(repositoryFailures)(
      'neither outcome changes when the repository %s',
      async (_name, breakRepository) => {
        breakRepository()

        await expect(client.requestContactInfo(BSUID, 'hola')).resolves.toBeUndefined()
        await flushPromises()
        expectOnlyFailureMessageLogged()
        expect(mockOutboundDeliveries.recordRefused).not.toHaveBeenCalled()

        errorSpy.mockClear()
        const error = buildAxiosError('ECONNABORTED')
        mockedAxios.post.mockRejectedValue(error)

        await expect(client.requestContactInfo(BSUID, 'hola')).rejects.toBe(error)
        await flushPromises()
        expectOnlyFailureMessageLogged()
      }
    )
  })
})
