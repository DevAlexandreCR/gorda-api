import { Request, Response, NextFunction } from 'express'
import { timingSafeEqual } from 'node:crypto'
import config from '../../config'
import Container from '../Container/Container'
import { UserInterface } from '../Interfaces/UserInterface'
import Admin from '../Services/firebase/Admin'
import {
  getAdminVersionPolicy,
  isAdminVersionSupported,
  VERSION_UNSUPPORTED_CODE,
} from '../Helpers/VersionPolicy'

export interface AuthenticatedRequest extends Request {
  isAuthenticated?: boolean
  staffUser?: UserInterface
  legacyAdmin?: boolean
}

export interface DriverAuthenticatedRequest extends Request {
  driverUid?: string
}

function respondUnauthorized(res: Response, message: string) {
  return res.status(401).json({ success: false, message, data: {} })
}

export function respondForbidden(res: Response) {
  return res.status(403).json({ success: false, message: 'Forbidden', data: {} })
}

function respondServerConfigurationError(res: Response) {
  return res.status(500).json({ success: false, message: 'Server configuration error', data: {} })
}

function respondVersionUnsupported(res: Response) {
  return res.status(426).json({
    success: false,
    message: 'Client version is no longer supported',
    data: { code: VERSION_UNSUPPORTED_CODE, admin: getAdminVersionPolicy() },
  })
}

function bearerToken(req: Request): string | undefined {
  return req.headers.authorization?.match(/^Bearer (\S+)$/i)?.[1]
}

function matchesKey(token: string, key?: string): boolean {
  if (!key) return false
  const encoder = new TextEncoder()
  const received = encoder.encode(token)
  const expected = encoder.encode(key)
  return received.length === expected.length && timingSafeEqual(received, expected)
}

function supportsAdminVersion(req: Request): boolean {
  const platform = String(req.headers['x-client-platform'] ?? '').trim()
  const version = String(req.headers['x-client-version'] ?? '').trim()
  return platform === 'admin' && isAdminVersionSupported(version)
}

async function authorizeStaff(
  req: AuthenticatedRequest,
  res: Response,
  next: NextFunction,
  allowLegacyKey: boolean
) {
  const token = bearerToken(req)
  if (!token) return respondUnauthorized(res, 'Authorization header missing or invalid format')

  if (allowLegacyKey && matchesKey(token, config.LEGACY_ADMIN_API_KEY)) {
    if (!supportsAdminVersion(req)) return respondVersionUnsupported(res)
    req.isAuthenticated = true
    req.legacyAdmin = true
    return next()
  }

  let uid: string
  try {
    const decoded = await Admin.getInstance().auth.verifyIdToken(token, true)
    uid = decoded.uid
  } catch {
    return respondUnauthorized(res, 'Invalid Firebase token')
  }

  if (!supportsAdminVersion(req)) return respondVersionUnsupported(res)

  try {
    const user = await Container.getUserRecordRepository().findById(uid)
    if (
      !user ||
      !(user.enabled_at > 0) ||
      ![user.roles.admin, user.roles.operator, user.roles.superadmin].includes(true)
    ) {
      return respondForbidden(res)
    }
    req.staffUser = user
    req.isAuthenticated = true
    return next()
  } catch {
    console.error('Staff authorization profile lookup failed')
    return respondServerConfigurationError(res)
  }
}

export const requireAuth = (req: AuthenticatedRequest, res: Response, next: NextFunction) => {
  return authorizeStaff(req, res, next, true)
}

export const requireStaffToken = (req: AuthenticatedRequest, res: Response, next: NextFunction) => {
  return authorizeStaff(req, res, next, false)
}

export function canManageUsers(req: AuthenticatedRequest): boolean {
  return req.staffUser?.roles.admin === true || req.staffUser?.roles.superadmin === true
}

export const requireUserAdmin = (req: AuthenticatedRequest, res: Response, next: NextFunction) => {
  if (!canManageUsers(req) && !req.legacyAdmin) return respondForbidden(res)
  return next()
}

export const requireInternalAuth = (
  req: AuthenticatedRequest,
  res: Response,
  next: NextFunction
) => {
  const token = bearerToken(req)
  if (!token) return respondUnauthorized(res, 'Authorization header missing or invalid format')
  if (!config.SERVER_API_KEY) {
    console.error('SERVER_API_KEY environment variable not set')
    return respondServerConfigurationError(res)
  }
  if (
    !matchesKey(token, config.SERVER_API_KEY) &&
    !matchesKey(token, config.SERVER_API_PREVIOUS_KEY)
  ) {
    return respondUnauthorized(res, 'Invalid API key')
  }
  req.isAuthenticated = true
  return next()
}

export const requireDriverAuth = async (
  req: DriverAuthenticatedRequest,
  res: Response,
  next: NextFunction
) => {
  try {
    const authHeader = req.headers.authorization

    if (!authHeader || !authHeader.startsWith('Bearer ')) {
      console.warn(
        `Driver authorization rejected path=${req.method} ${req.originalUrl} reason=missing_or_invalid_authorization_header`
      )
      return res.status(401).json({
        success: false,
        message: 'Authorization header missing or invalid format',
        data: {},
      })
    }

    const token = authHeader.substring(7)
    const decodedToken = await Admin.getInstance().auth.verifyIdToken(token)
    req.driverUid = decodedToken.uid
    next()
  } catch (error) {
    const failureReason = error instanceof Error ? `${error.name}: ${error.message}` : String(error)
    console.error(
      `Driver authorization error path=${req.method} ${req.originalUrl} reason=${failureReason}`,
      error
    )
    return res.status(401).json({
      success: false,
      message: 'Invalid driver token',
      data: {},
    })
  }
}
