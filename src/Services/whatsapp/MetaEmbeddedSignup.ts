import config from '../../../config'

type MetaPhone = { id?: string; display_phone_number?: string; phone_number?: string }

async function graphRequest<T>(url: URL, options?: RequestInit): Promise<T> {
  const response = await fetch(url, {
    ...options,
    redirect: 'error',
    signal: AbortSignal.timeout(10000),
  })
  if (!response.ok) throw new Error('Meta Graph API request failed')
  return (await response.json()) as T
}

export async function completeMetaEmbeddedSignup(code: string) {
  const appId: string = config.META_APP_ID
  const appSecret: string = config.META_APP_SECRET
  const version: string = config.META_GRAPH_API_VERSION
  if (!/^\d+$/.test(appId) || !appSecret || !/^v\d+\.\d+$/.test(version)) {
    throw new Error('Meta Embedded Signup is not configured')
  }
  const base = `https://graph.facebook.com/${version}/`

  const exchangeUrl = new URL('oauth/access_token', base)
  exchangeUrl.search = new URLSearchParams({
    client_id: appId,
    client_secret: appSecret,
    code,
  }).toString()
  const { access_token: token } = await graphRequest<{ access_token?: string }>(exchangeUrl)
  if (typeof token !== 'string' || !token) throw new Error('Meta did not issue an access token')

  const debugUrl = new URL('debug_token', base)
  debugUrl.searchParams.set('input_token', token)
  const debug = await graphRequest<{
    data?: {
      app_id?: string
      is_valid?: boolean
      granular_scopes?: Array<{ scope: string; target_ids?: string[] }>
    }
  }>(debugUrl, {
    headers: { Authorization: `Bearer ${appId}|${appSecret}` },
  })
  if (debug.data?.is_valid !== true || debug.data.app_id !== appId) {
    throw new Error('Meta issued an invalid token for this application')
  }
  const scopes = debug.data.granular_scopes ?? []
  const wabaId = scopes.find(
    ({ scope }) =>
      scope === 'whatsapp_business_management' || scope === 'whatsapp_business_messaging'
  )?.target_ids?.[0]
  if (!wabaId || !/^\d+$/.test(wabaId)) throw new Error('Meta did not provide a valid WABA ID')

  const headers = { Authorization: `Bearer ${token}` }
  const subscription = await graphRequest<{ success?: boolean }>(
    new URL(`${wabaId}/subscribed_apps`, base),
    {
      method: 'POST',
      headers,
      body: new URLSearchParams({ subscribed_fields: JSON.stringify(['messages']) }),
    }
  )
  if (subscription.success !== true)
    throw new Error('Meta did not confirm the webhook subscription')
  const phones = await graphRequest<{ data?: MetaPhone[] }>(
    new URL(`${wabaId}/phone_numbers`, base),
    { headers }
  )
  const phone = phones.data?.[phones.data.length - 1]
  if (!phone?.id || !/^\d+$/.test(phone.id)) throw new Error('Meta returned no valid phone number')

  const displayPhoneNumber = phone.display_phone_number || phone.phone_number || ''
  const alias = displayPhoneNumber.replace(/\D/g, '') || phone.id.slice(-4)
  return { id: phone.id, alias, displayPhoneNumber }
}
