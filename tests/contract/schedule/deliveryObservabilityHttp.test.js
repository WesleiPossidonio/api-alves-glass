import test from 'node:test'
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'

test('T058 admin-only delivery observability correlates backlog, expired lease, repair and receipt without PII', {
  skip: process.env.RUN_POSTGRES_SCHEDULE_DELIVERY !== '1',
}, async () => {
  assert.equal(process.env.NODE_ENV, 'test')
  assert.equal(process.env.DB_HOST, '127.0.0.1')
  assert.equal(process.env.DB_PORT, '5433')
  assert.equal(process.env.DB_DATABASE, 'feature006_test')
  const { default: app } = await import('../../../src/app.js')
  const { default: db } = await import('../../../src/database/index.js')
  const m = db.models
  const suffix = randomUUID(), password = `t058-${suffix}`
  let server
  try {
    const sector = await m.Sector.create({ code: `O${suffix.slice(0, 8)}`, name: suffix })
    const admin = await m.User.create({ name: `admin-${suffix}`, email: `admin-${suffix}@example.test`, password, role: 'admin' })
    const member = await m.User.create({ name: `member-${suffix}`, email: `member-${suffix}@example.test`, password, role: 'user' })
    const client = await m.Client.create({ name: suffix, email: `private-${suffix}@example.test`, phone: '123',
      cep: '00000', rua: 'SECRET_ADDRESS', number_house: '1', bairro: 'Centro', cidade: 'SP', uf: 'SP' })
    const row = await m.Appointment.create({ sector_id: sector.id, client_id: client.id,
      type: 'VISIT', status: 'CONFIRMED', starts_at: new Date(Date.now() + 86400000),
      ends_at: new Date(Date.now() + 90000000), address_snapshot: { street: 'SECRET_ADDRESS' },
      address_source: 'DIRECT', creator_user_id: admin.id, version: 1 })
    await m.CalendarLink.create({ appointment_id: row.id, sector_id: sector.id, calendar_id: `local:${sector.id}`,
      google_event_id: randomUUID().replaceAll('-', ''), provider: 'LOCAL', sync_state: 'ERROR',
      last_error_code: 'DIVERGENCE' })
    const make = async (version, state, status, attempts, lastError = null) => {
      const op = await m.CalendarOperation.create({ appointment_id: row.id, provider: 'LOCAL',
        delivery_mode: 'LOCAL', appointment_version: version, action: 'UPDATE', actor_user_id: admin.id,
        state, attempts, last_error_code: lastError, rendered_payload: { title: 'SECRET_TITLE' },
        created_at: new Date(Date.now() - 7200000) })
      const out = await m.ScheduleOutbox.create({ message_event_id: randomUUID(), operation_id: op.id,
        provider: 'LOCAL', delivery_mode: 'LOCAL', status, attempts,
        available_at: new Date(Date.now() - 3600000), locked_until: status === 'LEASED' ? new Date(Date.now() - 60000) : null,
        locked_by: status === 'LEASED' ? randomUUID() : null, last_error: lastError })
      return { op, out }
    }
    const stale = await make(1, 'PENDING', 'LEASED', 2)
    const repair = await make(2, 'REPAIR_NEEDED', 'REPAIR_NEEDED', 4, 'GOOGLE_UNAVAILABLE')
    const synced = await make(3, 'SYNCED', 'PUBLISHED', 1)
    const published = await make(4, 'PENDING', 'PUBLISHED', 0)
    await repair.out.update({ last_error: `secret: ${client.email}` })
    await m.ScheduleDeliveryReceipt.create({ consumer: 'schedule-local-v1', provider: 'LOCAL',
      message_event_id: synced.out.message_event_id, operation_id: synced.op.id,
      attempt_id: randomUUID(), outcome: 'SYNCED' })
    server = app.listen(0, '127.0.0.1')
    await new Promise(resolve => server.once('listening', resolve))
    const base = `http://127.0.0.1:${server.address().port}`
    const path = `/schedule/delivery/observability?appointmentId=${row.id}`
    assert.equal((await fetch(`${base}${path}`)).status, 401)
    assert.equal((await fetch(`${base}/schedule/delivery/observability?appointmentId=bad`)).status, 401)
    const login = async user => {
      const response = await fetch(`${base}/session/user`, { method: 'POST', headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ email: user.email, password }) })
      assert.equal(response.status, 200)
      return response.headers.getSetCookie().map(cookie => cookie.split(';')[0]).join('; ')
    }
    assert.equal((await fetch(`${base}${path}`, { headers: { cookie: await login(member) } })).status, 403)
    const cookie = await login(admin)
    assert.equal((await fetch(`${base}/schedule/delivery/observability?appointmentId=bad`, { headers: { cookie } })).status, 400)
    const response = await fetch(`${base}${path}`, { headers: { cookie } })
    assert.equal(response.status, 200, await response.clone().text())
    const body = await response.json()
    assert.equal(body.summary.pendingOperations, 2)
    assert.ok(body.summary.oldestPendingAgeSeconds >= 7000)
    assert.equal(body.summary.expiredLeases, 1)
    assert.equal(body.summary.persistentFailures, 1)
    assert.equal(body.summary.repairNeeded, 1)
    assert.equal(body.summary.publicationAttempts, 7)
    assert.equal(body.summary.consumerFailures, 7)
    assert.equal(body.summary.brokerPublished, 2)
    assert.equal(body.summary.receipted, 1)
    assert.equal(body.operations.length, 4)
    const find = op => body.operations.find(item => item.operationId === op.id)
    assert.equal(find(stale.op).messageEventId, stale.out.message_event_id)
    assert.equal(find(stale.op).delivery, 'AWAITING_PUBLICATION')
    assert.equal(find(repair.op).delivery, 'INTERVENTION_REQUIRED')
    assert.equal(find(synced.op).delivery, 'RECEIPTED')
    assert.equal(find(published.op).delivery, 'BROKER_PUBLISHED')
    assert.equal(find(repair.op).outboxError, null)
    assert.equal(find(synced.op).consumer, 'schedule-local-v1')
    assert.equal(find(synced.op).receiptOutcome, 'SYNCED')
    assert.equal(find(repair.op).operationError, 'GOOGLE_UNAVAILABLE')
    for (const secret of ['SECRET_ADDRESS', 'SECRET_TITLE', client.email, password, 'rendered_payload', 'locked_by'])
      assert.equal(JSON.stringify(body).includes(secret), false)
    assert.equal((await m.CalendarOperation.findByPk(repair.op.id)).state, 'REPAIR_NEEDED')
    assert.equal((await m.ScheduleOutbox.findByPk(stale.out.message_event_id)).status, 'LEASED')
  } finally {
    if (server) await new Promise(resolve => server.close(resolve))
    await db.connection.close()
  }
})