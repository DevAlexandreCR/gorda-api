import { Router } from 'express'

const controller = Router()

controller.get('/health', (_req, res) => {
  res.status(200).json({ status: 'ok' })
})

export default controller
