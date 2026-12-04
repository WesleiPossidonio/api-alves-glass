import test from 'node:test'
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'

test('official Express route with isolated fixture, official campaign gate and fake Google', {
  skip: process.env.RUN_POSTGRES_GOOGLE_REMOTE_OFFICIAL_ROUTE !== '1',
}, async () => {
  const env = process.env
  assert.equal(env.NODE_ENV, 'test')
  assert.equal(env.DB_HOST, '127.0.0.1')
  assert.equal(env.DB_PORT, '5433')
  assert.equal(env.DB_DATABASE, 'feature006_test')
  assert.equal(env.SCHEDULE_GOOGLE_REMOTE_ENABLED, '0')
  const { default: db } = await import('../../../src/database/index.js')
  const { default: app } = await import('../../../src/app.js')
  const { default: routes } = await import('../../../src/routes.js')
  const { QueryTypes } = await import('sequelize')
  const { createGoogleRemoteDeleteReconciliationController } = await import('../../../src/app/controllers/ScheduleGoogleRemoteDeleteReconciliationController.js')
  const { createRemoteDeleteReconciliation } = await import('../../../src/app/services/ScheduleGoogleRemoteDeleteReconciliation.js')
  const { calendarCampaignConfig, createCampaignCalendarAdapter, CALENDAR_EVENT_SCOPE,
    CALENDAR_PROBE_SCOPE } = await import('../../../src/app/services/ScheduleGoogleCalendarCampaign.js')
  const m = db.models, original = '40465f86-5a64-4b43-aa80-f3a77db10ba1'
  const snapshot = () => db.connection.query(`SELECT op.state, op.last_error_code, o.status,
    o.last_error, a.state AS attempt_state, a.reason,
    (SELECT count(*)::int FROM schedule_delivery_receipts r WHERE r.operation_id=op.id) AS receipts
    FROM schedule_calendar_operations op JOIN schedule_outbox o ON o.operation_id=op.id
    JOIN schedule_google_remote_attempts a ON a.operation_id=op.id WHERE op.id=:id`, {
    replacements: { id: original }, type: QueryTypes.SELECT })
  const before = await snapshot()
  assert.equal(before.length, 1)
  assert.throws(() => calendarCampaignConfig(), /GOOGLE_CALENDAR_CAMPAIGN_GATE_CLOSED/,
    'the default application environment must keep the campaign gate closed')
  const route = routes.stack.find(layer => layer.route?.path ===
    '/schedule/google-remote/operations/:operationId/reconcile-delete')
  assert.ok(route, 'registered in the real API router')
  assert.equal(route.route.stack.length, 2)
  const { requireAdmin } = await import('../../../src/app/meddleawares/authorize.js')
  const { reconcileGoogleRemoteDelete } = await import('../../../src/app/controllers/ScheduleGoogleRemoteDeleteReconciliationController.js')
  assert.equal(route.route.stack[0].handle, requireAdmin)
  assert.equal(route.route.stack[1].handle, reconcileGoogleRemoteDelete)
  const suffix = randomUUID(), password = `official-${suffix}`
  const calendarId = `official-fixture-${suffix}@group.calendar.google.com`
  assert.ok(env.GOOGLE_CALENDAR_ID_VIDRACARIA && env.GOOGLE_CALENDAR_ID_MARCENARIA &&
    env.GOOGLE_CALENDAR_ID_VIDRACARIA !== env.GOOGLE_CALENDAR_ID_MARCENARIA)
  assert.ok(env.CLIENT_ID && env.GOOGLE_CALENDAR_CLIENT_SECRET && env.GOOGLE_CALENDAR_REFRESH_TOKEN,
    'OAuth2 inputs exist; this test never refreshes the real token')
  const saved = Object.fromEntries(['SCHEDULE_DELIVERY_MODE', 'SCHEDULE_GOOGLE_REMOTE_ENABLED',
    'SCHEDULE_GOOGLE_REMOTE_APPROVED', 'SCHEDULE_GOOGLE_CAMPAIGN_APPROVED',
    'SCHEDULE_GOOGLE_CAPTURE_MODE', 'SCHEDULE_GOOGLE_TEST_CALENDAR_ID',
    'SCHEDULE_GOOGLE_ALLOWED_CALENDARS', 'SCHEDULE_GOOGLE_CAMPAIGN_AUTHORIZATION_REF',
    'GOOGLE_CALENDAR_ID_VIDRACARIA']
    .map(key => [key, env[key]]))
  let server, replaced = false, writes = 0, reads = 0, preflight = 0
  try {
    const sector = await m.Sector.create({ code: `T${suffix.slice(0, 8)}`, name: suffix })
    const admin = await m.User.create({ name: `Official admin ${suffix}`,
      email: `official-admin-${suffix}@example.test`, password, role: 'admin' })
    const user = await m.User.create({ name: `Official user ${suffix}`,
      email: `official-user-${suffix}@example.test`, password, role: 'user' })
    const client = await m.Client.create({ name: `Official client ${suffix}`,
      email: `official-client-${suffix}@example.test`, phone: '123', cep: '00000', rua: 'Rua',
      number_house: '1', bairro: 'Centro', cidade: 'SP', uf: 'SP' })
    const mapping = await m.ScheduleSectorCalendarMapping.create({ sector_id: sector.id,
      calendar_id: calendarId, state: 'PREPARED', version: 1, updated_by: admin.id })
    const appointment = await m.Appointment.create({ sector_id: sector.id, client_id: client.id,
      type: 'VISIT', status: 'CANCELLED', starts_at: new Date('2027-01-15T13:00:00Z'),
      ends_at: new Date('2027-01-15T14:00:00Z'), address_snapshot: { street: 'Fixture' },
      address_source: 'DIRECT', creator_user_id: admin.id, version: 3, cancelled_at: new Date() })
    const eventId = randomUUID().replaceAll('-', '')
    const link = await m.CalendarLink.create({ appointment_id: appointment.id, sector_id: sector.id,
      calendar_id: calendarId, google_event_id: eventId, provider: 'GOOGLE',
      sync_state: 'SYNCED', last_confirmed_operation_id: randomUUID() })
    const operation = await m.CalendarOperation.create({ appointment_id: appointment.id,
      provider: 'GOOGLE', delivery_mode: 'GOOGLE_REMOTE', appointment_version: 3,
      action: 'DELETE', actor_user_id: admin.id, rendered_payload: { status: 'CANCELLED', calendarId, eventId },
      state: 'REPAIR_NEEDED', last_error_code: 'GOOGLE_UNVERIFIED_RESULT' })
    assert.notEqual(operation.id, original)
    const outbox = await m.ScheduleOutbox.create({ message_event_id: randomUUID(), operation_id: operation.id,
      provider: 'GOOGLE', delivery_mode: 'GOOGLE_REMOTE', status: 'REPAIR_NEEDED',
      last_error: 'GOOGLE_UNVERIFIED_RESULT' })
    const attempt = await m.ScheduleGoogleRemoteAttempt.create({ operation_id: operation.id,
      message_event_id: outbox.message_event_id, mapping_version: mapping.version,
      calendar_id: calendarId, event_id: eventId, state: 'UNCERTAIN', reason: 'GOOGLE_UNVERIFIED_RESULT' })
    server = app.listen(0, '127.0.0.1')
    await new Promise((resolve, reject) => { server.once('listening', resolve); server.once('error', reject) })
    const base = `http://127.0.0.1:${server.address().port}`
    const login = async account => {
      const response = await fetch(`${base}/session/user`, { method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ email: account.email, password }) })
      assert.equal(response.status, 200, await response.clone().text())
      return Object.fromEntries(response.headers.getSetCookie().map(line => line.split(';')[0].split('=')))
    }
    const adminJar = await login(admin), userJar = await login(user)
    const path = `/schedule/google-remote/operations/${operation.id}/reconcile-delete`
    const request = (jar, confirmation, extra = {}) => fetch(`${base}${path}`, {
      method: 'POST', headers: { 'content-type': 'application/json',
        origin: extra.origin ?? 'http://localhost:5173',
        ...(jar ? { cookie: Object.entries(jar).map(([key, value]) => `${key}=${value}`).join('; '),
          ...(!extra.noCsrf ? { 'x-csrf-token': jar.csrf_token } : {}) } : {}) },
      body: JSON.stringify({ confirmation }),
    })
    const confirm = `CONFIRMO DELETE GOOGLE_REMOTE ${operation.id}`
    // The unmodified official route must reject fixture IDs, even for an administrator.
    assert.equal((await request(adminJar, confirm)).status, 403)
    assert.equal(reads, 0)
    // In-memory replacement of only the terminal handler, never the auth/CSRF/requireAdmin
    // layers or the route registration. The production handler is restored in finally.
    const events = { get: async ({ calendarId: cal, eventId: ev }) => {
      reads++; assert.equal(cal, calendarId); assert.equal(ev, eventId)
      return { data: { id: eventId, status: 'cancelled',
        extendedProperties: { private: { scheduleEventId: eventId } } } }
    }, delete: () => { writes++; throw Error('write forbidden') },
    insert: () => { writes++; throw Error('write forbidden') },
    update: () => { writes++; throw Error('write forbidden') } }
    const calendars = { get: async ({ calendarId: cal }) => {
      preflight++; assert.equal(cal, calendarId); return { data: { id: cal } }
    } }
    const fakeOAuth = { setCredentials: credentials => assert.ok(credentials.refresh_token),
      getAccessToken: async () => ({ token: 'fake-token' }),
      getTokenInfo: async () => ({ scopes: [CALENDAR_EVENT_SCOPE, CALENDAR_PROBE_SCOPE] }) }
    for (const [key, value] of Object.entries({ SCHEDULE_DELIVERY_MODE: 'google-remote',
      SCHEDULE_GOOGLE_REMOTE_ENABLED: '1', SCHEDULE_GOOGLE_REMOTE_APPROVED: '1',
      SCHEDULE_GOOGLE_CAMPAIGN_APPROVED: '1', SCHEDULE_GOOGLE_CAPTURE_MODE: 'remote',
      GOOGLE_CALENDAR_ID_VIDRACARIA: calendarId,
      SCHEDULE_GOOGLE_TEST_CALENDAR_ID: calendarId, SCHEDULE_GOOGLE_ALLOWED_CALENDARS: calendarId,
      SCHEDULE_GOOGLE_CAMPAIGN_AUTHORIZATION_REF: `official-test-${suffix}` })) env[key] = value
    const adapterFactory = config => createCampaignCalendarAdapter(config, {
      oauthFactory: () => fakeOAuth, calendarFactory: () => ({ events, calendars }) })
    const isolatedController = createGoogleRemoteDeleteReconciliationController({
      operationId: operation.id, adapterFactory,
      reconcile: createRemoteDeleteReconciliation({ operationId: operation.id }) })
    route.route.stack[1].handle = isolatedController
    replaced = true
    assert.equal(calendarCampaignConfig().calendarId, calendarId)
    assert.equal((await request(null, confirm)).status, 401)
    assert.equal((await request(userJar, confirm)).status, 403)
    assert.equal((await request(adminJar, confirm, { noCsrf: true })).status, 403)
    assert.equal((await request(adminJar, confirm, { origin: 'https://untrusted.example' })).status, 403)
    assert.equal((await request(adminJar, 'incorrect')).status, 403)
    assert.equal(reads, 0)
    const response = await request(adminJar, confirm)
    assert.equal(response.status, 200, await response.clone().text())
    assert.deepEqual(await response.json(), { state: 'SYNCED', operationId: operation.id })
    assert.equal((await request(adminJar, confirm)).status, 200)
    assert.equal(reads, 1, 'idempotency does not re-read Google')
    assert.equal(writes, 0)
    assert.equal(preflight, 2, 'official adapter factory verifies calendar access on each invocation')
    assert.equal((await operation.reload()).state, 'SYNCED')
    assert.equal((await outbox.reload()).status, 'PUBLISHED')
    assert.equal((await attempt.reload()).state, 'CONFIRMED')
    assert.equal((await link.reload()).last_confirmed_operation_id, operation.id)
    const receipts = await m.ScheduleDeliveryReceipt.findAll({ where: { operation_id: operation.id } })
    assert.equal(receipts.length, 1)
    assert.deepEqual([receipts[0].consumer, receipts[0].attempt_id, receipts[0].outcome],
      ['schedule-google-remote-v1', attempt.id, 'SYNCED'])
    const audit = await m.ScheduleAudit.findAll({ where: { actor_user_id: admin.id,
      action: 'SCHEDULE_GOOGLE_REMOTE_DELETE_RECONCILED' } })
    assert.equal(audit.length, 1)
    assert.equal(audit[0].metadata.operationId, operation.id)
    assert.deepEqual(await snapshot(), before)
    console.log(JSON.stringify({ event: 'feature006.official.route.fixture', operationId: operation.id,
      receipts: receipts.length, audits: audit.length, googleWrites: writes, originalUntouched: true }))
  } finally {
    if (replaced) route.route.stack[1].handle = reconcileGoogleRemoteDelete
    for (const [key, value] of Object.entries(saved)) {
      if (value === undefined) delete env[key]
      else env[key] = value
    }
    if (server) await new Promise(resolve => server.close(resolve))
    assert.deepEqual(await snapshot(), before)
    await db.connection.close()
  }
})