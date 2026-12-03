import { completeMetaEmbeddedSignup } from '../MetaEmbeddedSignup'

jest.mock('../../../../config', () => ({
  META_APP_ID: '12345',
  META_APP_SECRET: 'test-server-app-secret',
  META_GRAPH_API_VERSION: 'v23.0',
}))

describe('Meta Embedded Signup', () => {
  afterEach(() => jest.restoreAllMocks())

  it('completes Meta calls on the server and returns only phone metadata', async () => {
    const fetch = jest
      .spyOn(global, 'fetch')
      .mockResolvedValueOnce(Response.json({ access_token: 'test-provider-token' }))
      .mockResolvedValueOnce(
        Response.json({
          data: {
            app_id: '12345',
            is_valid: true,
            granular_scopes: [{ scope: 'whatsapp_business_management', target_ids: ['67890'] }],
          },
        })
      )
      .mockResolvedValueOnce(Response.json({ success: true }))
      .mockResolvedValueOnce(
        Response.json({ data: [{ id: '78901', display_phone_number: '+57 300 1234567' }] })
      )

    const result = await completeMetaEmbeddedSignup('test-code')

    expect(fetch).toHaveBeenCalledTimes(4)
    expect(result).toEqual({
      id: '78901',
      alias: '573001234567',
      displayPhoneNumber: '+57 300 1234567',
    })
  })

  it('stops before changing subscriptions when the token is for another app', async () => {
    const fetch = jest
      .spyOn(global, 'fetch')
      .mockResolvedValueOnce(Response.json({ access_token: 'test-provider-token' }))
      .mockResolvedValueOnce(Response.json({ data: { app_id: '99999', is_valid: true } }))

    await expect(completeMetaEmbeddedSignup('test-code')).rejects.toThrow('invalid token')
    expect(fetch).toHaveBeenCalledTimes(2)
  })
})
