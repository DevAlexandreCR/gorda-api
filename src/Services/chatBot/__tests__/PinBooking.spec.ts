jest.mock('../../../Models/Session', () => ({
  __esModule: true,
  default: {
    STATUS_COMPLETED: 'COMPLETED',
    STATUS_REQUESTING_SERVICE: 'REQUESTING_SERVICE',
  },
}))

jest.mock('../Messages', () => ({
  getSingleMessage: jest.fn((id: string) => ({
    id,
    name: id,
    description: '',
    message: id,
    enabled: true,
    interactive: null,
  })),
}))

const mockFindCityById = jest.fn()
jest.mock('../../store/Store', () => ({
  Store: {
    getInstance: jest.fn(() => ({
      findCityById: mockFindCityById,
    })),
  },
}))

const mockResolvePin = jest.fn()
jest.mock('../../places/PinPlaceResolver', () => ({
  __esModule: true,
  default: { resolve: (...args: unknown[]) => mockResolvePin(...args) },
}))

const mockEnsureClient = jest.fn()
jest.mock('../ClientResolution', () => ({
  ensureClient: (...args: unknown[]) => mockEnsureClient(...args),
}))

const mockBookService = jest.fn()
jest.mock('../ServiceBooking', () => ({
  bookService: (...args: unknown[]) => mockBookService(...args),
}))

import { resolvePinPlace, bookPin } from '../PinBooking'
import { PlaceInterface } from '../../../Interfaces/PlaceInterface'
import { ClientInterface } from '../../../Interfaces/ClientInterface'

const PORTERIA_SUR: PlaceInterface = {
  id: '',
  name: 'Portería Sur',
  lat: 2.44,
  lng: -76.6,
  location: null,
  cityId: 'popayan',
}

function buildSession(overrides: Record<string, unknown> = {}) {
  const session: any = {
    id: 'session-1',
    chat_id: '573001234567@c.us',
    status: 'BOOKING',
    place: null as PlaceInterface | null,
    ...overrides,
  }
  session.setPlace = jest.fn((place: PlaceInterface) => {
    session.place = place
    return Promise.resolve()
  })
  session.setStatus = jest.fn((status: string) => {
    session.status = status
    return Promise.resolve()
  })
  return session
}

describe('PinBooking', () => {
  const sendMessage = jest.fn().mockResolvedValue(undefined)

  beforeEach(() => {
    jest.clearAllMocks()
    sendMessage.mockResolvedValue(undefined)
    mockFindCityById.mockReturnValue({ id: 'popayan', name: 'Popayán' })
    mockResolvePin.mockResolvedValue(PORTERIA_SUR)
  })

  describe('resolvePinPlace', () => {
    it('resolves the pin through PinPlaceResolver when the city is covered', async () => {
      const session = buildSession()

      const place = await resolvePinPlace(session, { name: '', lat: 2.44, lng: -76.6 }, sendMessage)

      expect(mockResolvePin).toHaveBeenCalledWith({ name: '', lat: 2.44, lng: -76.6 }, 'popayan')
      expect(place).toEqual(PORTERIA_SUR)
      expect(sendMessage).not.toHaveBeenCalled()
      expect(session.setStatus).not.toHaveBeenCalled()
    })

    it('a pin outside coverage sends NON_COVERED_AREA, completes the session and never calls PinPlaceResolver', async () => {
      mockFindCityById.mockReturnValue(undefined)
      const session = buildSession()

      const place = await resolvePinPlace(session, { name: '', lat: 2.44, lng: -76.6 }, sendMessage)

      expect(place).toBeNull()
      expect(mockResolvePin).not.toHaveBeenCalled()
      expect(sendMessage).toHaveBeenCalledWith(expect.objectContaining({ id: 'NON_COVERED_AREA' }))
      expect(session.setStatus).toHaveBeenCalledWith('COMPLETED')
    })
  })

  describe('bookPin', () => {
    it('resolves the place, ensures the client and books the service', async () => {
      const client: ClientInterface = { id: 'c1', name: 'Ana', phone: '+573', photoUrl: '' }
      mockEnsureClient.mockResolvedValue(client)
      mockBookService.mockResolvedValue('service-1')
      const session = buildSession()

      const place = await bookPin(session, { name: '', lat: 2.44, lng: -76.6 }, sendMessage)

      expect(place).toEqual(PORTERIA_SUR)
      expect(mockEnsureClient).toHaveBeenCalledWith(session)
      expect(session.setPlace).toHaveBeenCalledWith(PORTERIA_SUR)
      expect(mockBookService).toHaveBeenCalledWith(
        session,
        expect.objectContaining({ place: PORTERIA_SUR, client, sendMessage })
      )
    })

    it('a pin outside coverage never ensures the client or books a service', async () => {
      mockFindCityById.mockReturnValue(undefined)
      const session = buildSession()

      const place = await bookPin(session, { name: '', lat: 2.44, lng: -76.6 }, sendMessage)

      expect(place).toBeNull()
      expect(mockEnsureClient).not.toHaveBeenCalled()
      expect(session.setPlace).not.toHaveBeenCalled()
      expect(mockBookService).not.toHaveBeenCalled()
      expect(sendMessage).toHaveBeenCalledWith(expect.objectContaining({ id: 'NON_COVERED_AREA' }))
      expect(session.setStatus).toHaveBeenCalledWith('COMPLETED')
    })
  })
})
