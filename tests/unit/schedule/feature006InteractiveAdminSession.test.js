import test from 'node:test'
import assert from 'node:assert/strict'
import { assertFeature006SessionEnvironment, withFeature006AdminHttpSession } from '../../../src/app/services/Feature006InteractiveAdminSession.js'

const expectedUserId = '204b8fd3-7d66-4820-8bb5-38904add76cf'
const env = { NODE_ENV: 'test', DB_HOST: '127.0.0.1', DB_PORT: '5433',
  DB_DATABASE: 'feature006_test', RABBITMQ_URL: 'amqp://guest:guest@127.0.0.1:55672',
  SCHEDULE_DELIVERY_MODE: 'local', SCHEDULE_GOOGLE_REMOTE_ENABLED: '0',
  SCHEDULE_GOOGLE_REMOTE_APPROVED: '0', SCHEDULE_GOOGLE_CAMPAIGN_APPROVED: '0' }
const base = 'http://127.0.0.1:12345'

test('admin HTTP session requires a known database identity before login', async () => {
  await assert.rejects(withFeature006AdminHttpSession({ base, password: 'secret',
    request: async () => { throw Error('request must not run') } }), /FEATURE006_SESSION_INPUT_DENIED/)
})

test('admin session refuses production, non-isolated DB or broker and remote general flags', () => {
  assert.doesNotThrow(() => assertFeature006SessionEnvironment(env))
  for (const patch of [{ NODE_ENV: 'production' }, { DB_DATABASE: 'production' },
    { DB_PORT: '5432' }, { DB_PORT: '55417' }, { DB_HOST: 'localhost' },
    { RABBITMQ_URL: 'amqp://localhost:5672' }, { SCHEDULE_GOOGLE_REMOTE_ENABLED: '1' }])
    assert.throws(() => assertFeature006SessionEnvironment({ ...env, ...patch }),
      /FEATURE006_SESSION_ENV_DENIED/)
})

test('admin HTTP session uses official login, check-auth and logout without returning cookies', async () => {
  const paths = []
  const request = async (url, options) => {
    const path = new URL(url).pathname
    paths.push(path)
    if (path === '/session/user') {
      assert.deepEqual(JSON.parse(options.body), { email: 'weslwifranca123@gmail.com', password: 'secret' })
      return { status: 200, headers: { getSetCookie: () => [
        'access_token=opaque; HttpOnly', 'csrf_token=csrf; SameSite=Lax'] } }
    }
    if (path === '/check-auth') return { status: 200, json: async () => ({
      userId: expectedUserId, role: 'admin', actorType: 'user' }) }
    if (path === '/schedule/appointments') {
      assert.match(options.headers.cookie, /access_token=opaque/)
      assert.equal(options.headers['x-csrf-token'], 'csrf')
      return { status: 200 }
    }
    if (path === '/session/logout') {
      assert.equal(options.headers['x-csrf-token'], 'csrf')
      return { status: 200 }
    }
    throw Error('unexpected path')
  }
  const result = await withFeature006AdminHttpSession({ base, password: 'secret', expectedUserId, request,
    run: async ({ userId, call }) => {
      assert.equal(userId, expectedUserId)
      assert.throws(() => call('/session/user'), /FEATURE006_HTTP_PATH_DENIED/)
      assert.throws(() => call('/schedule/../session/user'), /FEATURE006_HTTP_PATH_DENIED/)
      assert.throws(() => call('/schedule/appointments', { headers: { Cookie: 'spoofed' } }),
        /FEATURE006_HTTP_HEADERS_DENIED/)
      assert.equal((await call('/schedule/appointments')).status, 200)
      return { userId }
    } })
  assert.deepEqual(result, { userId: expectedUserId })
  assert.deepEqual(paths, ['/session/user', '/check-auth', '/schedule/appointments', '/session/logout'])
  assert.ok(!JSON.stringify(result).includes('opaque'))
})

test('admin session logs out if callback fails and rejects a different principal', async () => {
  let logouts = 0
  const request = async url => {
    const path = new URL(url).pathname
    if (path === '/session/user') return { status: 200, headers: { getSetCookie: () => [
      'access_token=opaque; HttpOnly', 'csrf_token=csrf; SameSite=Lax'] } }
    if (path === '/check-auth') return { status: 200, json: async () => ({
      userId: expectedUserId, role: 'admin', actorType: 'user' }) }
    if (path === '/session/logout') { logouts++; return { status: 200 } }
    throw Error('unexpected path')
  }
  await assert.rejects(withFeature006AdminHttpSession({ base, password: 'secret', expectedUserId, request,
    run: async () => { throw Error('test failure') } }), /test failure/)
  assert.equal(logouts, 1)
  const wrong = async (...args) => {
    const result = await request(...args)
    if (new URL(args[0]).pathname === '/check-auth') result.json = async () => ({
      userId: '00000000-0000-0000-0000-000000000000', role: 'admin', actorType: 'user' })
    return result
  }
  await assert.rejects(withFeature006AdminHttpSession({ base, password: 'secret', expectedUserId, request: wrong }),
    /FEATURE006_IDENTITY_DENIED/)
  assert.equal(logouts, 2)
})