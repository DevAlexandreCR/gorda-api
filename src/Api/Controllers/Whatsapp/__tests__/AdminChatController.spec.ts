import http from 'http'
import express from 'express'
import type { AddressInfo } from 'net'

jest.mock('../../../../Middlewares/Authorization', () => ({
  requireAuth: jest.fn(),
  requireStaffToken: jest.fn(),
}))
jest.mock('../../../../Container/Container', () => ({
  __esModule: true,
  default: { getOutboundDeliveryRepository: jest.fn() },
}))
jest.mock('../../../../Repositories/ChatRepository', () => ({ __esModule: true, default: {} }))
jest.mock('../../../../Repositories/MessageRepository', () => ({ __esModule: true, default: {} }))
jest.mock('../../../../Repositories/SessionRepository', () => ({ __esModule: true, default: {} }))
jest.mock('../../../../Services/whatsapp/MetaEmbeddedSignup', () => ({
  completeMetaEmbeddedSignup: jest.fn(),
}))

import controller from '../AdminChatController'

const MockedAuth = jest.requireMock('../../../../Middlewares/Authorization') as {
  requireAuth: jest.Mock
}
const MockedContainer = jest.requireMock('../../../../Container/Container').default as {
  getOutboundDeliveryRepository: jest.Mock
}

const getDeliveryReport = jest.fn()
const getFailureBreakdown = jest.fn()

function get(server: http.Server, path: string): Promise<{ status: number; body: any }> {
  return new Promise((resolve, reject) => {
    const { port } = server.address() as AddressInfo
    const req = http.request({ hostname: '127.0.0.1', port, path, method: 'GET' }, (res) => {
      let data = ''
      res.on('data', (chunk) => {
        data += chunk
      })
      res.on('end', () => {
        try {
          resolve({ status: res.statusCode ?? 0, body: JSON.parse(data) })
        } catch {
          resolve({ status: res.statusCode ?? 0, body: data })
        }
      })
    })
    req.on('error', reject)
    req.end()
  })
}

const report = (query: string) => get(server, `/whatsapp/delivery-report${query}`)

let server: http.Server

beforeAll((done) => {
  const app = express()
  app.use('/whatsapp', controller)
  server = http.createServer(app)
  server.listen(0, '127.0.0.1', done)
})

afterAll((done) => {
  server.close(done)
})

beforeEach(() => {
  jest.resetAllMocks()
  MockedAuth.requireAuth.mockImplementation((_req: any, _res: any, next: any) => next())
  MockedContainer.getOutboundDeliveryRepository.mockReturnValue({
    getDeliveryReport,
    getFailureBreakdown,
  })
  getDeliveryReport.mockResolvedValue([])
  getFailureBreakdown.mockResolvedValue([])
})

describe('GET /whatsapp/delivery-report', () => {
  it('returns 200 with the rows and failures of the range, authenticating once', async () => {
    const rows = [
      {
        date: '2027-01-04',
        wpClientId: 'line-1',
        transport: 'api-official',
        messageKind: 'DRIVER_ARRIVED',
        attempted: 412,
        delivered: 398,
        read: 301,
        failed: 9,
        pending: 5,
        billed: 380,
        free: 12,
        pricingUnknown: 6,
      },
    ]
    const failures = [
      { wpClientId: 'line-1', transport: 'api-official', errorCode: '131047', count: 9 },
    ]
    getDeliveryReport.mockResolvedValue(rows)
    getFailureBreakdown.mockResolvedValue(failures)

    const { status, body } = await report('?startDate=2027-01-01&endDate=2027-01-31')

    expect(status).toBe(200)
    expect(body).toEqual({ success: true, data: { rows, failures } })
    expect(getDeliveryReport).toHaveBeenCalledWith('2027-01-01', '2027-01-31')
    expect(getFailureBreakdown).toHaveBeenCalledWith('2027-01-01', '2027-01-31')
    expect(MockedAuth.requireAuth).toHaveBeenCalledTimes(1)
  })

  it('returns 200 with empty lists for a range without records', async () => {
    const { status, body } = await report('?startDate=2027-01-04&endDate=2027-01-04')

    expect(status).toBe(200)
    expect(body).toEqual({ success: true, data: { rows: [], failures: [] } })
  })

  it.each([
    ['a missing start date', '?endDate=2027-01-31'],
    ['a missing end date', '?startDate=2027-01-01'],
    ['an impossible date', '?startDate=2027-02-01&endDate=2027-02-31'],
    ['a wrong format', '?startDate=2027-1-1&endDate=2027-01-31'],
    ['a repeated parameter', '?startDate=2027-01-01&startDate=2027-01-02&endDate=2027-01-31'],
    ['a nested parameter', '?startDate[day]=2027-01-01&endDate=2027-01-31'],
  ])('returns 400 naming the parameters for %s', async (_case, query) => {
    const { status, body } = await report(query)

    expect(status).toBe(400)
    expect(body.message).toContain('startDate and endDate')
    expect(getDeliveryReport).not.toHaveBeenCalled()
    expect(getFailureBreakdown).not.toHaveBeenCalled()
  })

  it('returns 400 for an inverted range', async () => {
    const { status } = await report('?startDate=2027-01-31&endDate=2027-01-30')

    expect(status).toBe(400)
    expect(getDeliveryReport).not.toHaveBeenCalled()
  })

  it('returns 400 for 93 calendar days', async () => {
    const { status } = await report('?startDate=2027-01-01&endDate=2027-04-03')

    expect(status).toBe(400)
    expect(getDeliveryReport).not.toHaveBeenCalled()
  })

  it('returns 200 for 92 calendar days', async () => {
    const { status } = await report('?startDate=2027-01-01&endDate=2027-04-02')

    expect(status).toBe(200)
  })

  it('returns 401 when authentication rejects the request', async () => {
    MockedAuth.requireAuth.mockImplementation((_req: any, res: any) =>
      res.status(401).json({ success: false })
    )

    const { status } = await report('?startDate=2027-01-01&endDate=2027-01-31')

    expect(status).toBe(401)
    expect(getDeliveryReport).not.toHaveBeenCalled()
  })

  it('returns 500 when the repository fails', async () => {
    getFailureBreakdown.mockRejectedValue(new Error('relation does not exist'))
    jest.spyOn(console, 'error').mockImplementation(() => undefined)

    const { status, body } = await report('?startDate=2027-01-01&endDate=2027-01-31')

    expect(status).toBe(500)
    expect(body).toEqual({ success: false, message: 'Internal server error', data: {} })
  })
})
