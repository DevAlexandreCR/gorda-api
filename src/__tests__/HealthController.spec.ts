import { once } from 'events'
import express from 'express'
import { AddressInfo } from 'net'
import HealthController from '../Api/Controllers/Health/HealthController'

test('GET /health returns only the public liveness status', async () => {
  const app = express()
  app.use(HealthController)
  const server = app.listen(0, '127.0.0.1')

  try {
    await once(server, 'listening')
    const { port } = server.address() as AddressInfo
    const response = await fetch(`http://127.0.0.1:${port}/health`)

    expect(response.status).toBe(200)
    expect(await response.json()).toStrictEqual({ status: 'ok' })
  } finally {
    await new Promise<void>((resolve, reject) => {
      server.close((error) => (error ? reject(error) : resolve()))
    })
  }
})
