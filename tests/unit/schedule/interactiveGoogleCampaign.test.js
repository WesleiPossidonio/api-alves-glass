import test from 'node:test'
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { CAMPAIGN_CONFIRMATION, campaignEnvironment,
  runInteractiveGoogleCampaign } from '../../../scripts/feature006-google-calendar-campaign.js'
import { withFeature006AdminHttpSession } from '../../../src/app/services/Feature006InteractiveAdminSession.js'

const sectorId = randomUUID(), actorId = randomUUID(), clientId = randomUUID()
const calendarId = 'glass@example.invalid'
const env = { NODE_ENV: 'test', DB_HOST: '127.0.0.1', DB_PORT: '5433',
  DB_DATABASE: 'feature006_test', RABBITMQ_URL: 'amqp://guest:guest@127.0.0.1:55672',
  SCHEDULE_DELIVERY_MODE: 'local', SCHEDULE_GOOGLE_REMOTE_ENABLED: '0',
  SCHEDULE_GOOGLE_REMOTE_APPROVED: '0', SCHEDULE_GOOGLE_CAMPAIGN_APPROVED: '0',
  SCHEDULE_GOOGLE_SIMULATION_APPROVED: '0', SCHEDULE_GOOGLE_PREPARE_FUTURE: '0',
  GOOGLE_CALENDAR_ID_VIDRACARIA: calendarId,
  GOOGLE_CALENDAR_ID_MARCENARIA: 'wood@example.invalid' }

test('campaign requires the local session gate, exact Vidraçaria allowlist and explicit reference', () => {
  const approved = campaignEnvironment(env, 'authorization-verified')
  assert.equal(approved.SCHEDULE_GOOGLE_TEST_CALENDAR_ID, calendarId)
  assert.equal(approved.SCHEDULE_GOOGLE_ALLOWED_CALENDARS, calendarId)
  assert.equal(env.SCHEDULE_DELIVERY_MODE, 'local')
  for (const change of [{ NODE_ENV: 'production' }, { DB_DATABASE: 'other' }, { DB_PORT: '55417' },
    { SCHEDULE_GOOGLE_REMOTE_ENABLED: '1' }, { SCHEDULE_GOOGLE_SIMULATION_APPROVED: '1' },
    { SCHEDULE_GOOGLE_PREPARE_FUTURE: '1' }, { GOOGLE_CALENDAR_ID_VIDRACARIA: undefined }])
    assert.throws(() => campaignEnvironment({ ...env, ...change }, 'authorized'))
  assert.throws(() => campaignEnvironment(env, ''))
})

function fixture({ oldOutbox = 0, mappedCalendar = calendarId } = {}) {
  const appointmentId = randomUUID(), eventId = 'a'.repeat(32)
  const operations = new Map(), receipts = new Map(), calls = [], runIds = []
  const models = {
    Sector: { findOne: async () => ({ id: sectorId }) },
    User: { findOne: async () => ({ id: actorId, role: 'admin', status_users: 'active' }) },
    Client: { findByPk: async () => ({ name: 'E2E FEATURE 006 fictício', email: 'client@example.test' }) },
    ScheduleSectorCalendarMapping: { findByPk: async () => ({ sector_id: sectorId, state: 'PREPARED', calendar_id: mappedCalendar }) },
    ScheduleOutbox: { count: async () => oldOutbox, findOne: async ({ where }) => {
      const op = [...operations.values()].find(row => row.id === where.operation_id)
      return op && { message_event_id: op.messageId, status: 'PENDING', delivery_mode: 'GOOGLE_REMOTE' }
    } },
    CalendarLink: { findByPk: async () => ({ sector_id: sectorId, calendar_id: calendarId, google_event_id: eventId }) },
    CalendarOperation: { findOne: async ({ where }) => [...operations.values()].find(op =>
      op.appointment_id === where.appointment_id && op.appointment_version === where.appointment_version && op.action === where.action),
    findByPk: async id => operations.get(id) },
    ScheduleDeliveryReceipt: { findOne: async ({ where }) => receipts.get(where.operation_id) },
  }
  let closed = false, disconnected = false, logout = false
  const database = { models, connection: { authenticate: async () => {},
    query: async () => [{ server_version: '17.11' }], close: async () => { closed = true } } }
  const server = { once: (event, callback) => { if (event === 'listening') queueMicrotask(callback) },
    address: () => ({ port: 12345 }), close: callback => callback() }
  const app = { listen: () => server }
  const withSession = async ({ expectedUserId, run }) => {
    assert.equal(expectedUserId, actorId)
    try { return await run({ call: async (path, { method, body, headers }) => {
      assert.equal(process.env.SCHEDULE_GOOGLE_REMOTE_ENABLED, '1')
      assert.equal(headers['Idempotency-Key']?.length > 0, true)
      calls.push({ path, method, body })
      const version = calls.length
      const action = ['CREATE', 'UPDATE', 'DELETE'][version - 1]
      assert.ok(action)
      assert.ok(path.startsWith('/schedule/appointments'))
      assert.equal(body.title, undefined)
      if (version === 1) {
        assert.equal(body.sectorId, sectorId)
        assert.equal(body.clientId, clientId)
        assert.deepEqual(body.participantIds, [])
      } else assert.equal(headers['If-Match'], `"schedule-${appointmentId}-${version - 1}"`)
      const op = { id: randomUUID(), messageId: randomUUID(), appointment_id: appointmentId,
        appointment_version: version, action, provider: 'GOOGLE', delivery_mode: 'GOOGLE_REMOTE',
        actor_user_id: actorId, state: 'PENDING', rendered_payload: { calendarId, eventId } }
      operations.set(op.id, op)
      return { status: version === 1 ? 201 : 200,
        json: async () => ({ appointment: { id: appointmentId, version } }) }
    } }) } finally { logout = true }
  }
  const runCampaign = ({ env: runtime, sectorId: selected, operationIds, signal }) => {
    assert.equal(runtime.SCHEDULE_GOOGLE_ALLOWED_CALENDARS, calendarId)
    assert.equal(selected, sectorId)
    assert.equal(operationIds.length, 1)
    const op = operations.get(operationIds[0]); assert.ok(op)
    runIds.push(op.id)
    op.state = 'SYNCED'
    receipts.set(op.id, { outcome: 'SYNCED' })
    return new Promise(resolve => signal.addEventListener('abort', resolve, { once: true }))
  }
  return { database, app, withSession, runCampaign, calls, runIds,
    connectionsFactory: () => ({ close: async () => { disconnected = true } }),
    checkQueue: async () => {}, completed: () => ({ closed, disconnected, logout }) }
}

test('authenticated callback dispatches only three new remote operations, one at a time, then logs out', async () => {
  const f = fixture()
  const original = process.env.SCHEDULE_GOOGLE_REMOTE_ENABLED
  try {
    Object.assign(process.env, env)
    const result = await runInteractiveGoogleCampaign({ env, password: 'not-logged',
      confirmation: CAMPAIGN_CONFIRMATION, clientId, authorizationRef: 'authorization-verified', ...f })
    assert.deepEqual(result.results.map(r => r.action), ['CREATE', 'UPDATE', 'DELETE'])
    assert.deepEqual(result.results.map(r => r.outcome), ['SYNCED', 'SYNCED', 'SYNCED'])
    assert.deepEqual(f.runIds, result.results.map(r => r.operationId))
    assert.deepEqual(f.calls.map(c => c.method), ['POST', 'PATCH', 'POST'])
    assert.deepEqual(f.completed(), { closed: true, disconnected: true, logout: true })
    assert.equal(process.env.SCHEDULE_GOOGLE_REMOTE_ENABLED, '0')
  } finally { if (original === undefined) delete process.env.SCHEDULE_GOOGLE_REMOTE_ENABLED
    else process.env.SCHEDULE_GOOGLE_REMOTE_ENABLED = original }
})

test('old remote outbox or wrong mapping prevents any HTTP mutation or runner call', async () => {
  for (const variant of [{ oldOutbox: 1 }, { mappedCalendar: 'other@example.invalid' }]) {
    const f = fixture(variant)
    await assert.rejects(runInteractiveGoogleCampaign({ env, password: 'not-logged',
      confirmation: CAMPAIGN_CONFIRMATION, clientId, authorizationRef: 'authorization-verified', ...f }))
    assert.equal(f.calls.length, 0)
    assert.equal(f.runIds.length, 0)
    assert.equal(f.completed().closed, true)
  }
})

test('real session helper holds login through all three runner calls and logs out', async () => {
  const f = fixture()
  const requests = []
  const original = Object.fromEntries(Object.keys(env).map(key => [key, process.env[key]]))
  try {
    Object.assign(process.env, env)
    const withSession = options => withFeature006AdminHttpSession({ ...options,
      request: async (url, request = {}) => {
        const path = new URL(url).pathname
        requests.push(path)
        if (path === '/session/user') return { status: 200, headers: { getSetCookie: () => [
          'access_token=opaque; HttpOnly', 'csrf_token=csrf; SameSite=Lax'] } }
        if (path === '/check-auth') return { status: 200, json: async () => ({
          userId: actorId, role: 'admin', actorType: 'user' }) }
        if (path === '/session/logout') {
          assert.equal(process.env.SCHEDULE_GOOGLE_REMOTE_ENABLED, '0')
          return { status: 200 }
        }
        assert.match(request.headers.cookie, /access_token=opaque/)
        assert.equal(request.headers['x-csrf-token'], 'csrf')
        return f.withSession({ expectedUserId: actorId, run: ({ call }) =>
          call(path, { method: request.method, body: request.body && JSON.parse(request.body),
            headers: request.headers }) })
      } })
    const result = await runInteractiveGoogleCampaign({ env, password: 'not-logged',
      confirmation: CAMPAIGN_CONFIRMATION, clientId, authorizationRef: 'authorization-verified',
      ...f, withSession })
    assert.equal(result.results.length, 3)
    assert.deepEqual(requests, ['/session/user', '/check-auth', '/schedule/appointments',
      `/schedule/appointments/${result.appointmentId}`,
      `/schedule/appointments/${result.appointmentId}/cancel`, '/session/logout'])
  } finally {
    for (const [key, value] of Object.entries(original)) {
      if (value === undefined) delete process.env[key]
      else process.env[key] = value
    }
  }
})