export const FEATURE006_ADMIN_EMAIL = 'weslwifranca123@gmail.com'

export function assertFeature006SessionEnvironment(env) {
  let broker
  try { broker = new URL(env.RABBITMQ_URL) } catch { throw new Error('FEATURE006_SESSION_ENV_DENIED') }
  if (env.NODE_ENV !== 'test' || env.DB_HOST !== '127.0.0.1' || env.DB_PORT !== '5433' ||
    env.DB_DATABASE !== 'feature006_test' || broker.protocol !== 'amqp:' ||
    broker.hostname !== '127.0.0.1' || broker.port !== '55672' ||
    env.SCHEDULE_DELIVERY_MODE !== 'local' || env.SCHEDULE_GOOGLE_REMOTE_ENABLED !== '0' ||
    env.SCHEDULE_GOOGLE_REMOTE_APPROVED !== '0' || env.SCHEDULE_GOOGLE_CAMPAIGN_APPROVED !== '0')
    throw new Error('FEATURE006_SESSION_ENV_DENIED')
}

// Cookies stay in the lexical scope of this function. No JWT construction, refresh, or persistence.
export async function withFeature006AdminHttpSession({ base, password, expectedUserId, request = fetch, run = async () => {} }) {
  if (typeof password !== 'string' || !password || !/^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i.test(expectedUserId ?? '') ||
    !/^http:\/\/127\.0\.0\.1:\d+$/.test(base))
    throw new Error('FEATURE006_SESSION_INPUT_DENIED')
  let cookie, csrf
  try {
    const login = await request(`${base}/session/user`, { method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ email: FEATURE006_ADMIN_EMAIL, password }) })
    if (login.status !== 200) throw new Error('FEATURE006_LOGIN_DENIED')
    const jar = Object.fromEntries(login.headers.getSetCookie().map(line => {
      const first = line.split(';', 1)[0]
      return [first.slice(0, first.indexOf('=')), first.slice(first.indexOf('=') + 1)]
    }))
    if (!jar.access_token || !jar.csrf_token) throw new Error('FEATURE006_LOGIN_DENIED')
    cookie = Object.entries(jar).map(([key, value]) => `${key}=${value}`).join('; ')
    csrf = jar.csrf_token
    const check = await request(`${base}/check-auth`, { headers: { cookie } })
    if (check.status !== 200) throw new Error('FEATURE006_LOGIN_DENIED')
    const identity = await check.json()
    if (identity.userId !== expectedUserId || identity.role !== 'admin' || identity.actorType !== 'user')
      throw new Error('FEATURE006_IDENTITY_DENIED')
    // The caller can make official HTTP requests while the session is live, never receives cookies.
    const call = (path, { method = 'GET', body, headers = {} } = {}) => {
      if (typeof path !== 'string' || !path.startsWith('/schedule/') ||
        path.includes('..') || path.includes('\\') || new URL(path, base).pathname.startsWith('/schedule/') === false)
        throw new Error('FEATURE006_HTTP_PATH_DENIED')
      if (Object.keys(headers).some(key => ['cookie', 'origin', 'x-csrf-token', 'authorization']
        .includes(key.toLowerCase()))) throw new Error('FEATURE006_HTTP_HEADERS_DENIED')
      return request(`${base}${path}`, { method,
        headers: { ...headers, cookie, origin: 'http://localhost:5173', 'x-csrf-token': csrf,
          ...(body === undefined ? {} : { 'content-type': 'application/json' }) },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }) })
    }
    return await run({ userId: identity.userId, call })
  } finally {
    if (cookie && csrf) {
      const logout = await request(`${base}/session/logout`, { method: 'POST', headers: {
        cookie, origin: 'http://localhost:5173', 'x-csrf-token': csrf,
      } }).catch(() => null)
      if (logout?.status !== 200) throw new Error('FEATURE006_LOGOUT_UNCONFIRMED')
    }
  }
}