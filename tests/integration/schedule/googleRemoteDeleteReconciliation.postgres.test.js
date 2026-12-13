import test from 'node:test'
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'

test('isolated HTTP reconciliation: PostgreSQL locks, receipt, audit and fail-closed evidence', {
  skip: process.env.RUN_POSTGRES_GOOGLE_REMOTE_RECONCILIATION !== '1',
}, async () => {
  assert.equal(process.env.NODE_ENV, 'test')
  assert.equal(process.env.DB_HOST, '127.0.0.1')
  assert.equal(process.env.DB_PORT, '5433')
  assert.equal(process.env.DB_DATABASE, 'feature006_test')
  const { default: db } = await import('../../../src/database/index.js')
  const { default: app } = await import('../../../src/app.js')
  const { default: express } = await import('express')
  const { default: cookieParser } = await import('cookie-parser')
  const { default: auth } = await import('../../../src/app/meddleawares/auth.js')
  const { requireAdmin } = await import('../../../src/app/meddleawares/authorize.js')
  const { createGoogleRemoteDeleteReconciliationController } = await import('../../../src/app/controllers/ScheduleGoogleRemoteDeleteReconciliationController.js')
  const { createRemoteDeleteReconciliation } = await import('../../../src/app/services/ScheduleGoogleRemoteDeleteReconciliation.js')
  const { ScheduleGoogleCalendarAdapter } = await import('../../../src/app/services/ScheduleGoogleCalendarAdapter.js')
  const { QueryTypes } = await import('sequelize')
  const m = db.models, suffix = randomUUID(), original = '40465f86-5a64-4b43-aa80-f3a77db10ba1'
  const originalSnapshot = async () => db.connection.query(`SELECT op.state, op.last_error_code, o.status, o.last_error,
    a.state AS attempt_state, a.reason, (SELECT count(*)::int FROM schedule_delivery_receipts r
    WHERE r.operation_id=op.id) AS receipts FROM schedule_calendar_operations op
    JOIN schedule_outbox o ON o.operation_id=op.id JOIN schedule_google_remote_attempts a ON a.operation_id=op.id
    WHERE op.id=:id`, { replacements: { id: original }, type: QueryTypes.SELECT })
  const before = await originalSnapshot()
  assert.equal(before.length, 1)
  const created = [], password = `integration-${suffix}`
  const remember = async (model, data) => {
    const row = await model.create(data); created.push([model, row]); return row
  }
  let server, authServer
  try {
    const sector = await remember(m.Sector, { code: `R${suffix.slice(0, 8)}`, name: suffix })
    const admin = await remember(m.User, { name: `Reconcile test admin ${suffix}`, email: `reconcile-admin-${suffix}@example.test`, password, role: 'admin' })
    const user = await remember(m.User, { name: `Reconcile test user ${suffix}`, email: `reconcile-user-${suffix}@example.test`, password, role: 'user' })
    const client = await remember(m.Client, { name: `Reconcile test client ${suffix}`, email: `reconcile-client-${suffix}@example.test`,
      phone: '123', cep: '00000', rua: 'Rua', number_house: '1', bairro: 'Centro', cidade: 'SP', uf: 'SP' })
    const calendarId = `fixture-${suffix}@group.calendar.google.com`
    const mapping = await remember(m.ScheduleSectorCalendarMapping, { sector_id: sector.id, calendar_id: calendarId,
      state: 'PREPARED', version: 1, updated_by: admin.id })
    const fixture = async () => {
      const appointment = await remember(m.Appointment, { sector_id: sector.id, client_id: client.id,
        type: 'VISIT', status: 'CANCELLED', starts_at: new Date('2027-01-15T13:00:00Z'),
        ends_at: new Date('2027-01-15T14:00:00Z'), address_snapshot: { street: 'Fixture' },
        address_source: 'DIRECT', creator_user_id: admin.id, version: 3, cancelled_at: new Date() })
      const eventId = randomUUID().replaceAll('-', '')
      const link = await remember(m.CalendarLink, { appointment_id: appointment.id, sector_id: sector.id,
        calendar_id: calendarId, google_event_id: eventId, provider: 'GOOGLE',
        sync_state: 'SYNCED', last_confirmed_operation_id: randomUUID() })
      const operation = await remember(m.CalendarOperation, { appointment_id: appointment.id, provider: 'GOOGLE',
        delivery_mode: 'GOOGLE_REMOTE', appointment_version: 3, action: 'DELETE',
        actor_user_id: admin.id, rendered_payload: { status: 'CANCELLED', calendarId, eventId },
        state: 'REPAIR_NEEDED', last_error_code: 'GOOGLE_UNVERIFIED_RESULT' })
      const outbox = await remember(m.ScheduleOutbox, { message_event_id: randomUUID(), operation_id: operation.id, provider: 'GOOGLE',
        delivery_mode: 'GOOGLE_REMOTE', status: 'REPAIR_NEEDED', last_error: 'GOOGLE_UNVERIFIED_RESULT' })
      const attempt = await remember(m.ScheduleGoogleRemoteAttempt, { operation_id: operation.id,
        message_event_id: outbox.message_event_id, mapping_version: 1, calendar_id: calendarId,
        event_id: eventId, state: 'UNCERTAIN', reason: 'GOOGLE_UNVERIFIED_RESULT' })
      return { appointment, link, operation, outbox, attempt, eventId }
    }
    const rows = await Promise.all(Array.from({ length: 11 }, () => fixture()))
    const modes = new Map(rows.map((row, index) => [row.operation.id, ['cancelled', 'active', 'recurring',
      'calendar', 'event', 'correlation', 'network', 'later', 'receipt', 'race', 'lock'][index]]))
    let gets = 0, writes = 0
    let releaseLock, blocker
    const held = new Promise(resolve => { releaseLock = resolve })
    let lockAcquired
    const acquired = new Promise(resolve => { lockAcquired = resolve })
    const handlers = new Map()
    const harness = express()
    harness.use(express.json(), cookieParser(), auth)
    for (const row of rows) {
      const { operation, eventId } = row
      const mode = modes.get(operation.id)
      const events = { get: async ({ calendarId: requested, eventId: requestedEvent }) => {
        gets++
        if (mode === 'network') throw new Error('network')
        assert.equal(requested, calendarId)
        assert.equal(requestedEvent, eventId)
        return { data: { id: mode === 'event' ? 'b'.repeat(32) : eventId,
          status: mode === 'active' ? 'confirmed' : 'cancelled',
          ...(mode === 'recurring' ? { recurringEventId: 'parent' } : {}),
          extendedProperties: { private: { scheduleEventId: mode === 'correlation' ? 'b'.repeat(32) : eventId } } } }
      }, delete: () => { writes++; throw Error('write forbidden') },
      update: () => { writes++; throw Error('write forbidden') },
      insert: () => { writes++; throw Error('write forbidden') } }
      const adapter = new ScheduleGoogleCalendarAdapter({ events,
        calendars: { get: async () => ({ data: { id: calendarId } }) }, allowedCalendarIds: [calendarId] })
      const reconcileService = createRemoteDeleteReconciliation({ operationId: operation.id,
        authorizeAdapter: () => ({ calendarId }) })
      const reconcile = options => reconcileService({ ...options, ...(mode === 'lock' ? { afterRead: async () => {
        blocker = db.connection.transaction(async transaction => {
          await m.CalendarOperation.findByPk(operation.id, { transaction, lock: transaction.LOCK.UPDATE })
          lockAcquired()
          await held
        })
        await acquired
      } } : {}) })
      handlers.set(operation.id, createGoogleRemoteDeleteReconciliationController({ operationId: operation.id,
        configFactory: () => ({}), adapterFactory: async () => adapter, reconcile }))
    }
    harness.post('/schedule/google-remote/operations/:operationId/reconcile-delete', requireAdmin,
      (req, res, next) => (handlers.get(req.params.operationId) ?? ((_, response) => response.sendStatus(404)))(req, res, next))
    harness.use((error, _req, res, _next) => res.status(500).json({ error: error.message }))
    server = harness.listen(0, '127.0.0.1')
    authServer = app.listen(0, '127.0.0.1')
    await Promise.all([server, authServer].map(s => new Promise(resolve => s.once('listening', resolve))))
    const base = `http://127.0.0.1:${server.address().port}`
    const login = async email => {
      const result = await fetch(`http://127.0.0.1:${authServer.address().port}/session/user`, {
        method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ email, password }) })
      assert.equal(result.status, 200, await result.clone().text())
      return Object.fromEntries(result.headers.getSetCookie().map(line => line.split(';')[0].split('=')))
    }
    const adminJar = await login(admin.email), userJar = await login(user.email)
    const request = (row, jar = adminJar, confirmation = `CONFIRMO DELETE GOOGLE_REMOTE ${row.operation.id}`) =>
      fetch(`${base}/schedule/google-remote/operations/${row.operation.id}/reconcile-delete`, {
        method: 'POST', headers: { 'content-type': 'application/json', origin: 'http://localhost:5173',
          ...(jar ? { cookie: Object.entries(jar).map(([k, v]) => `${k}=${v}`).join('; '),
            'x-csrf-token': jar.csrf_token } : {}) }, body: JSON.stringify({ confirmation }) })
    assert.equal((await request(rows[0], null)).status, 401)
    assert.equal((await request(rows[0], userJar)).status, 403)
    assert.equal((await request(rows[0], adminJar, 'wrong')).status, 403)
    assert.equal(gets, 0)
    const success = await request(rows[0]); assert.equal(success.status, 200, await success.clone().text())
    assert.equal((await success.json()).state, 'SYNCED')
    assert.equal((await request(rows[0])).status, 200)
    const receipt = await m.ScheduleDeliveryReceipt.findOne({ where: { operation_id: rows[0].operation.id } })
    assert.deepEqual([receipt.consumer, receipt.attempt_id, receipt.outcome],
      ['schedule-google-remote-v1', rows[0].attempt.id, 'SYNCED'])
    const audit = await m.ScheduleAudit.findAll({ where: { actor_user_id: admin.id,
      action: 'SCHEDULE_GOOGLE_REMOTE_DELETE_RECONCILED' } })
    assert.equal(audit.length, 1)
    assert.equal(audit[0].metadata.operationId, rows[0].operation.id)
    assert.deepEqual([(await rows[0].operation.reload()).state, (await rows[0].outbox.reload()).status,
      (await rows[0].attempt.reload()).state, (await rows[0].link.reload()).last_confirmed_operation_id],
    ['SYNCED', 'PUBLISHED', 'CONFIRMED', rows[0].operation.id])
    await rows[3].attempt.update({ calendar_id: 'wrong@example.test' })
    await rows[7].appointment.update({ version: 4 })
    await remember(m.CalendarOperation, { appointment_id: rows[7].appointment.id, provider: 'GOOGLE',
      delivery_mode: 'GOOGLE_REMOTE', appointment_version: 4, action: 'UPDATE', actor_user_id: admin.id,
      rendered_payload: { calendarId, eventId: rows[7].eventId, status: 'CONFIRMED' }, state: 'PENDING' })
    await remember(m.ScheduleDeliveryReceipt, { consumer: 'other-consumer',
      message_event_id: rows[8].outbox.message_event_id, operation_id: rows[8].operation.id,
      provider: 'GOOGLE', attempt_id: rows[8].attempt.id, outcome: 'SYNCED' })
    for (const row of rows.slice(1, 9)) {
      const result = await request(row)
      assert.equal(result.status, 409, `${modes.get(row.operation.id)}: ${await result.clone().text()}`)
      assert.equal((await row.operation.reload()).state, 'REPAIR_NEEDED')
      assert.equal(await m.ScheduleDeliveryReceipt.count({ where: { operation_id: row.operation.id } }),
        row === rows[8] ? 1 : 0)
    }
    const concurrent = await Promise.all([request(rows[9]), request(rows[9])])
    assert.deepEqual(concurrent.map(r => r.status), [200, 200])
    assert.equal(await m.ScheduleDeliveryReceipt.count({ where: { operation_id: rows[9].operation.id } }), 1)
    assert.equal(await m.ScheduleAudit.count({ where: { action: 'SCHEDULE_GOOGLE_REMOTE_DELETE_RECONCILED',
      actor_user_id: admin.id } }), 2)
    // Alter the captured destination after phase 1, before the second transaction.
    const { createRemoteDeleteReconciliation: createService } = await import('../../../src/app/services/ScheduleGoogleRemoteDeleteReconciliation.js')
    const changed = await fixture()
    const changedAdapter = new ScheduleGoogleCalendarAdapter({ events: {
      get: async () => ({ data: { id: changed.eventId, status: 'cancelled',
        extendedProperties: { private: { scheduleEventId: changed.eventId } } } }),
      delete: () => { writes++; throw Error('write forbidden') },
    }, calendars: { get: async () => ({ data: { id: calendarId } }) }, allowedCalendarIds: [calendarId] })
    const changedService = createService({ operationId: changed.operation.id,
      authorizeAdapter: () => ({ calendarId }) })
    await assert.rejects(changedService({ actorId: admin.id, operationId: changed.operation.id,
      confirmation: `CONFIRMO DELETE GOOGLE_REMOTE ${changed.operation.id}`, adapter: changedAdapter,
      afterRead: () => changed.link.update({ calendar_id: 'changed@example.test' }) }),
    { code: 'googleDestinationMismatch' })
    assert.equal(await m.ScheduleDeliveryReceipt.count({ where: { operation_id: changed.operation.id } }), 0)
    assert.equal((await changed.operation.reload()).state, 'REPAIR_NEEDED')
    // afterRead holds the actual operation row; phase 1 has already ended.
    try {
      const pending = request(rows[10])
      await acquired
      await new Promise(resolve => setTimeout(resolve, 200))
      assert.equal(await m.ScheduleDeliveryReceipt.count({ where: { operation_id: rows[10].operation.id } }), 0)
      const waiting = await db.connection.query(`SELECT count(*)::int AS blocked FROM pg_stat_activity
        WHERE datname=current_database() AND wait_event_type='Lock' AND state='active'`, { type: QueryTypes.SELECT })
      assert.ok(waiting[0].blocked >= 1, 'finalization must wait for PostgreSQL lock')
      releaseLock(); await blocker
      const result = await pending
      assert.equal(result.status, 200, await result.clone().text())
    } finally { releaseLock(); await blocker }
    assert.equal(await m.ScheduleDeliveryReceipt.count({ where: { operation_id: rows[10].operation.id } }), 1)
    assert.equal(writes, 0)
    assert.deepEqual(await originalSnapshot(), before)
    console.log(JSON.stringify({ event: 'feature006.reconcile.pg', fixtures: rows.length + 1,
      receipts: 3, audits: 3, remoteWrites: writes, originalUntouched: true }))
  } finally {
    if (server) await new Promise(resolve => server.close(resolve))
    if (authServer) await new Promise(resolve => authServer.close(resolve))
    assert.deepEqual(await originalSnapshot(), before)
    await db.connection.close()
  }
})