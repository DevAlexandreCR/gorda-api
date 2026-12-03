import type { Response } from 'express'
import Container from '../../Container/Container'
import Admin from '../../Services/firebase/Admin'
import config from '../../../config'
import {
  AuthenticatedRequest,
  requireAuth,
  requireInternalAuth,
  requireStaffToken,
  requireUserAdmin,
} from '../Authorization'

jest.mock('../../Container/Container', () => ({
  getUserRecordRepository: jest.fn(),
}))
jest.mock('../../Services/firebase/Admin', () => ({
  getInstance: jest.fn(),
}))
jest.mock('../../../config', () => ({
  ADMIN_MIN_VERSION: '2.2.2',
  SERVER_API_KEY: 'services-key',
  SERVER_API_PREVIOUS_KEY: 'previous-services-key',
  LEGACY_ADMIN_API_KEY: 'legacy-browser-key',
}))

describe('authorization boundaries', () => {
  const verifyIdToken = jest.fn()
  const findById = jest.fn()
  const next = jest.fn()
  const response = {
    status: jest.fn().mockReturnThis(),
    json: jest.fn(),
  }
  const res = response as unknown as Response

  function request(token: string): AuthenticatedRequest {
    return {
      headers: {
        authorization: `Bearer ${token}`,
        'x-client-platform': 'admin',
        'x-client-version': '2.2.2',
      },
    } as unknown as AuthenticatedRequest
  }

  beforeEach(() => {
    jest.clearAllMocks()
    verifyIdToken.mockResolvedValue({ uid: 'staff-id' })
    findById.mockResolvedValue({ id: 'staff-id', enabled_at: 1, roles: { operator: true } })
    jest.mocked(Admin.getInstance).mockReturnValue({ auth: { verifyIdToken } } as unknown as Admin)
    jest
      .mocked(Container.getUserRecordRepository)
      .mockReturnValue({ findById } as unknown as ReturnType<
        typeof Container.getUserRecordRepository
      >)
    config.LEGACY_ADMIN_API_KEY = 'legacy-browser-key'
  })

  it('authenticates an enabled operator with a verified and non-revoked Firebase token', async () => {
    const req = request('firebase-token')
    await requireAuth(req, res, next)

    expect(verifyIdToken).toHaveBeenCalledWith('firebase-token', true)
    expect(findById).toHaveBeenCalledWith('staff-id')
    expect(req.staffUser?.id).toBe('staff-id')
    expect(next).toHaveBeenCalledTimes(1)
  })

  it('denies a Firebase user without an enabled staff profile', async () => {
    findById.mockResolvedValue({ id: 'staff-id', enabled_at: 0, roles: { admin: true } })
    await requireStaffToken(request('firebase-token'), res, next)
    expect(response.status).toHaveBeenCalledWith(403)
    expect(next).not.toHaveBeenCalled()
  })

  it('rejects invalid Firebase tokens before looking up a profile', async () => {
    verifyIdToken.mockRejectedValue(new Error('Invalid token'))
    await requireStaffToken(request('invalid-token'), res, next)
    expect(response.status).toHaveBeenCalledWith(401)
    expect(findById).not.toHaveBeenCalled()
  })

  it('keeps the temporary browser key out of internal and Firebase-only routes', async () => {
    await requireAuth(request('legacy-browser-key'), res, next)
    expect(next).toHaveBeenCalledTimes(1)
    next.mockClear()

    verifyIdToken.mockRejectedValue(new Error('Invalid token'))
    await requireStaffToken(request('legacy-browser-key'), res, next)
    requireInternalAuth(request('legacy-browser-key'), res, next)
    expect(response.status).toHaveBeenCalledWith(401)
    expect(next).not.toHaveBeenCalled()
  })

  it('accepts only the current and previous service keys for internal callers', () => {
    requireInternalAuth(request('services-key'), res, next)
    requireInternalAuth(request('previous-services-key'), res, next)
    requireInternalAuth(request('firebase-token'), res, next)
    expect(next).toHaveBeenCalledTimes(2)
    expect(verifyIdToken).not.toHaveBeenCalled()
  })

  it('keeps user administration restricted when the caller is an operator', async () => {
    const req = request('firebase-token')
    await requireStaffToken(req, res, jest.fn())
    requireUserAdmin(req, res, next)
    expect(response.status).toHaveBeenCalledWith(403)
    expect(next).not.toHaveBeenCalled()
  })
})
