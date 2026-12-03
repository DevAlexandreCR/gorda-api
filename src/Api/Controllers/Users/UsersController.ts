import { Request, Response, Router } from 'express'
import Container from '../../../Container/Container'
import {
  AuthenticatedRequest,
  canManageUsers,
  requireAuth,
  requireStaffToken,
  requireUserAdmin,
  respondForbidden,
} from '../../../Middlewares/Authorization'
import { UserInterface } from '../../../Interfaces/UserInterface'
import Admin from '../../../Services/firebase/Admin'
import { z } from 'zod'

const controller = Router()
const registrationSchema = z.object({
  name: z.string().trim().min(3).max(255),
  email: z.string().trim().email().max(255),
  phone: z.string().trim().min(8).max(30),
  password: z.string().min(6).max(128),
})

controller.post('/register', async (req: Request, res: Response) => {
  const input = registrationSchema.safeParse(req.body)
  if (!input.success) {
    return res.status(400).json({ success: false, message: 'Invalid registration data', data: {} })
  }

  const { name, email, phone, password } = input.data
  const auth = Admin.getInstance().auth
  let uid: string | undefined
  try {
    const account = await auth.createUser({
      displayName: name,
      email,
      password,
      disabled: true,
      ...(/^\+[1-9]\d{7,14}$/.test(phone) ? { phoneNumber: phone } : {}),
    })
    uid = account.uid
    await Container.getUserRecordRepository().store({
      id: uid,
      name,
      email,
      phone,
      enabled_at: 0,
      created_at: Math.floor(Date.now() / 1000),
      roles: { admin: false, operator: false },
    })
    return res.status(201).json({ success: true, data: { id: uid } })
  } catch (error) {
    if (uid) {
      await auth
        .deleteUser(uid)
        .catch(() => console.error('Failed to remove incomplete registration'))
    } else if ((error as { code?: string })?.code === 'auth/email-already-exists') {
      return res.status(409).json({ success: false, message: 'Email already registered', data: {} })
    }
    console.error('Failed to create disabled user registration')
    return res.status(500).json({ success: false, message: 'Failed to register user', data: {} })
  }
})

controller.post(
  '/account-management-access',
  requireStaffToken,
  async (req: AuthenticatedRequest, res: Response) => {
    const target = req.body?.uid
    if (target === undefined || canManageUsers(req)) return res.sendStatus(204)
    if (typeof target !== 'string' || !target.length || target.length > 128)
      return res.sendStatus(400)
    try {
      const [staff, driver] = await Promise.all([
        Container.getUserRecordRepository().findById(target),
        Container.getDriverRecordRepository().findById(target),
      ])
      if (staff || !driver) return respondForbidden(res)
      return res.sendStatus(204)
    } catch {
      console.error('Failed to verify account management access')
      return res.sendStatus(500)
    }
  }
)

controller.use(requireAuth)

controller.get('/', requireUserAdmin, async (_req: Request, res: Response) => {
  try {
    const users = await Container.getUserRecordRepository().index()
    return res.status(200).json({
      success: true,
      data: { users },
    })
  } catch (error) {
    console.error('Error fetching users:', error)
    return res.status(500).json({
      success: false,
      message: 'Internal server error',
      data: {},
    })
  }
})

controller.get('/:id', async (req: Request, res: Response) => {
  try {
    const user = await Container.getUserRecordRepository().findById(req.params.id)
    if (!user) {
      return res.status(404).json({
        success: false,
        message: 'User not found',
        data: {},
      })
    }

    return res.status(200).json({
      success: true,
      data: { user },
    })
  } catch (error) {
    console.error('Error fetching user:', error)
    return res.status(500).json({
      success: false,
      message: 'Internal server error',
      data: {},
    })
  }
})

controller.post('/', requireUserAdmin, async (req: Request, res: Response) => {
  try {
    const user = await Container.getUserRecordRepository().store(req.body as UserInterface)
    return res.status(201).json({
      success: true,
      data: { user },
    })
  } catch (error) {
    console.error('Error creating user:', error)
    return res.status(500).json({
      success: false,
      message: 'Internal server error',
      data: {},
    })
  }
})

controller.put('/:id', requireUserAdmin, async (req: Request, res: Response) => {
  try {
    const user = await Container.getUserRecordRepository().store({
      ...(req.body as UserInterface),
      id: req.params.id,
    })

    return res.status(200).json({
      success: true,
      data: { user },
    })
  } catch (error) {
    console.error('Error updating user:', error)
    return res.status(500).json({
      success: false,
      message: 'Internal server error',
      data: {},
    })
  }
})

controller.patch('/:id/enabled', requireUserAdmin, async (req: Request, res: Response) => {
  try {
    const user = await Container.getUserRecordRepository().setEnabled(
      req.params.id,
      Number(req.body?.enabled_at ?? 0)
    )
    if (!user) {
      return res.status(404).json({
        success: false,
        message: 'User not found',
        data: {},
      })
    }

    return res.status(200).json({
      success: true,
      data: { user },
    })
  } catch (error) {
    console.error('Error updating user enabled state:', error)
    return res.status(500).json({
      success: false,
      message: 'Internal server error',
      data: {},
    })
  }
})

controller.patch('/:id/password', requireUserAdmin, async (req: Request, res: Response) => {
  try {
    const user = await Container.getUserRecordRepository().findById(req.params.id)
    if (!user) {
      return res.status(404).json({
        success: false,
        message: 'User not found',
        data: {},
      })
    }

    return res.status(200).json({
      success: true,
      data: { user },
    })
  } catch (error) {
    console.error('Error fetching user after password update:', error)
    return res.status(500).json({
      success: false,
      message: 'Internal server error',
      data: {},
    })
  }
})

export default controller
