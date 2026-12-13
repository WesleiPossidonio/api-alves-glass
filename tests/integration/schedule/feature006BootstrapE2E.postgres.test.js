import test from 'node:test'
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { execFileSync } from 'node:child_process'

test('Feature 006 E2E: bootstrap CLI, admin and collaborator HTTP, schedule and outbox', {
  skip: process.env.RUN_FEATURE006_BOOTSTRAP_E2E !== '1',
}, async () => {
  assert.equal(process.env.NODE_ENV, 'test')
  assert.equal(process.env.DB_HOST, '127.0.0.1')
  assert.equal(process.env.DB_PORT, '5433')
  assert.equal(process.env.DB_DATABASE, 'feature006_test')
  assert.equal(process.env.SCHEDULE_DELIVERY_MODE, 'local')
  assert.equal(process.env.SCHEDULE_GOOGLE_REMOTE_ENABLED, '0')
  const suffix = randomUUID()
  const password = `e2e-${randomUUID()}`
  const adminEmail = `admin-${suffix}@example.test`
  const userEmail = `worker-${suffix}@example.test`
  const clientEmail = `client-${suffix}@example.test`
  const adminEnv = { ...process.env, FEATURE006_BOOTSTRAP_ADMIN_APPROVED: '1',
    FEATURE006_BOOTSTRAP_ADMIN_NAME: `E2E FEATURE 006 admin ${suffix}`,
    FEATURE006_BOOTSTRAP_ADMIN_EMAIL: adminEmail, FEATURE006_BOOTSTRAP_ADMIN_PASSWORD: password }
  const output = execFileSync(process.execPath, ['scripts/feature006-bootstrap-admin.js'], {
    cwd: process.cwd(), env: adminEnv, encoding: 'utf8', timeout: 15000,
  })
  const created = JSON.parse(output.trim().split('\n').at(-1))
  assert.equal(created.role, 'admin')
  assert.match(created.id, /^[0-9a-f-]{36}$/)
  assert.throws(() => execFileSync(process.execPath, ['scripts/feature006-bootstrap-admin.js'], {
    cwd: process.cwd(), env: adminEnv, encoding: 'utf8', timeout: 15000, stdio: 'pipe',
  }), /Command failed/)
  const { default: app } = await import('../../../src/app.js')
  const { default: db } = await import('../../../src/database/index.js')
  const server = app.listen(0, '127.0.0.1')
  try {
    await new Promise((resolve, reject) => { server.once('listening', resolve); server.once('error', reject) })
    const base = `http://127.0.0.1:${server.address().port}`
    const call = (path, { method = 'GET', jar, body, headers = {} } = {}) => fetch(`${base}${path}`, {
      method, headers: { ...(jar ? { cookie: Object.entries(jar).map(([k, v]) => `${k}=${v}`).join('; '),
        origin: 'http://localhost:5173', 'x-csrf-token': jar.csrf_token } : {}),
        ...(body !== undefined ? { 'content-type': 'application/json' } : {}), ...headers },
      ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
    })
    const login = async (email, pass = password) => {
      const r = await call('/session/user', { method: 'POST', body: { email, password: pass } })
      assert.equal(r.status, 200)
      return Object.fromEntries(r.headers.getSetCookie().map(x => x.split(';')[0].split('=')))
    }
    assert.equal((await call('/session/user', { method: 'POST', body: { email: adminEmail, password: 'invalid' } })).status, 401)
    assert.equal((await call('/check-auth')).status, 401)
    assert.equal((await call('/check-auth', { jar: { access_token: 'invalid' } })).status, 401)
    const admin = await login(adminEmail)
    const adminCheck = await call('/check-auth', { jar: admin })
    assert.equal(adminCheck.status, 200)
    const adminIdentity = await adminCheck.json()
    assert.deepEqual({ userId: adminIdentity.userId, role: adminIdentity.role }, { userId: created.id, role: 'admin' })
    const sectors = await call('/sectors', { jar: admin })
    assert.equal(sectors.status, 200)
    const sectorRows = (await sectors.json()).sectors
    const sectorId = sectorRows.find(x => x.code === 'VIDRACARIA')?.id
    assert.ok(sectorId)
    const otherSector = (await db.models.Sector.findOne({ where: { code: 'MARCENARIA' } }))?.id
    assert.ok(otherSector)
    assert.notEqual(sectorId, otherSector)
    const worker = await call('/createUser', { method: 'POST', jar: admin,
      body: { name: `E2E FEATURE 006 worker ${suffix}`, email: userEmail, password, role: 'user' } })
    assert.equal(worker.status, 201)
    const workerId = (await worker.json()).user.id
    const grant = await call(`/users/${workerId}/sectors/${sectorId}`, { method: 'PUT', jar: admin,
      body: { reason: `E2E FEATURE 006 ${suffix}` } })
    assert.equal(grant.status, 201)
    const client = await call('/client', { method: 'POST', jar: admin, body: {
      name: `E2E FEATURE 006 client ${suffix}`, email: clientEmail, password,
      phone: '0000000000', cep: '00000000', rua: 'Rua Teste E2E', number_house: '1',
      bairro: 'Teste', cidade: 'Teste', uf: 'SP',
    } })
    assert.equal(client.status, 200)
    const workerJar = await login(userEmail)
    const workerCheck = await call('/check-auth', { jar: workerJar })
    assert.equal((await workerCheck.json()).role, 'user')
    assert.equal((await call('/createUser', { jar: workerJar, method: 'POST', body: {
      name: 'denied', email: `denied-${suffix}@example.test`, password,
    } })).status, 403)
    const workerSectors = await call('/sectors', { jar: workerJar })
    assert.deepEqual((await workerSectors.json()).sectors.map(x => x.id), [sectorId])
    const m = db.models
    const clientRow = await m.Client.findOne({ where: { email: clientEmail } })
    assert.ok(clientRow)
    const grantRow = await m.UserSector.findOne({ where: { user_id: workerId, sector_id: sectorId } })
    assert.ok(grantRow)
    assert.equal(await m.SectorAuthorizationAudit.count({ where: { affected_user_id: workerId, sector_id: sectorId, action: 'GRANT' } }), 1)
    const day = new Date(Date.now() + 14 * 86400000).toLocaleDateString('en-CA', { timeZone: 'America/Sao_Paulo' })
    const start = `${day}T10:00:00-03:00`, end = `${day}T11:00:00-03:00`
    const query = `?sectorId=${sectorId}&from=${encodeURIComponent(start)}&to=${encodeURIComponent(end)}&participantIds=${workerId}`
    assert.equal((await call('/schedule/vehicles', { jar: workerJar })).status, 200)
    assert.equal((await call(`/schedule/availability${query}`, { jar: workerJar })).status, 200)
    assert.equal((await call(`/schedule/availability${query.replace(sectorId, otherSector)}`, { jar: workerJar })).status, 404)
    const payload = { sectorId, clientId: clientRow.id, type: 'VISIT',
      address: { street: `TESTE E2E FEATURE 006 ${suffix}` }, startsAt: start, endsAt: end,
      participantIds: [workerId], vehicleIds: [] }
    const createdResponse = await call('/schedule/appointments', { method: 'POST', jar: workerJar, body: payload,
      headers: { 'Idempotency-Key': `${suffix}-create` } })
    assert.equal(createdResponse.status, 201, await createdResponse.clone().text())
    const appointmentId = (await createdResponse.json()).appointment.id
    assert.equal((await call(`/schedule/appointments/${appointmentId}`, { jar: workerJar })).status, 200)
    assert.equal((await call(`/schedule/appointments?sectorId=${otherSector}&from=${encodeURIComponent(start)}&to=${encodeURIComponent(end)}`, { jar: workerJar })).status, 404)
    const conflict = await call('/schedule/appointments', { method: 'POST', jar: workerJar,
      body: payload, headers: { 'Idempotency-Key': `${suffix}-conflict` } })
    assert.equal(conflict.status, 409)
    const row = await m.Appointment.findByPk(appointmentId)
    assert.equal(row.sector_id, sectorId)
    assert.equal(row.creator_user_id, workerId)
    assert.equal((await m.ScheduleReservation.count({ where: { appointment_id: appointmentId, state: 'ACTIVE' } })), 1)
    // Only this newly-created operation may be claimed and consumed. Neither the default
    // exchange nor the shared local queue is used by this opt-in test transport.
    const firstOperation = await m.CalendarOperation.findOne({ where: { appointment_id: appointmentId } })
    const firstOutbox = await m.ScheduleOutbox.findOne({ where: { operation_id: firstOperation.id } })
    assert.equal(firstOutbox.status, 'PENDING')
    const older = await m.ScheduleOutbox.findOne({ where: { status: 'PENDING', provider: 'LOCAL',
      delivery_mode: 'LOCAL' }, order: [['created_at', 'ASC']] })
    const olderBefore = older?.operation_id !== firstOperation.id
      ? { status: older.status, attempts: older.attempts } : null
    const { createCqrsConnections } = await import('../../../src/config/cqrs.js')
    const { ScheduleCalendarPublisher, ScheduleCalendarWorker } =
      await import('../../../src/app/services/ScheduleCalendarDeliveryService.js')
    const { ScheduleLocalCalendarAdapter } = await import('../../../src/app/services/ScheduleLocalCalendarAdapter.js')
    const deliver = async operation => {
      assert.equal(operation.delivery_mode, 'LOCAL')
      assert.equal(operation.provider, 'LOCAL')
      const intent = await m.ScheduleOutbox.findOne({ where: { operation_id: operation.id } })
      assert.ok(intent)
      assert.equal(intent.status, 'PENDING')
      const connections = createCqrsConnections()
      const scoped = { connections, testOperationId: operation.id, logger: { info() {}, warn() {} } }
      const publisher = new ScheduleCalendarPublisher(scoped)
      const adapter = new ScheduleLocalCalendarAdapter()
      const consumer = new ScheduleCalendarWorker({ ...scoped, adapter })
      try {
        const channel = await consumer.start()
        assert.equal(await publisher.publishBatch(), 1)
        assert.equal(await publisher.publishBatch(), 0)
        if (olderBefore) {
          const after = await m.ScheduleOutbox.findByPk(older.message_event_id)
          assert.deepEqual({ status: after.status, attempts: after.attempts }, olderBefore)
        }
        for (let i = 0; i < 80 && await m.ScheduleDeliveryReceipt.count({ where: { operation_id: operation.id } }) !== 1; i++)
          await new Promise(resolve => setTimeout(resolve, 100))
        const receipt = await m.ScheduleDeliveryReceipt.findOne({ where: { operation_id: operation.id } })
        assert.ok(receipt, 'scoped RabbitMQ consumer must persist a receipt')
        assert.equal(receipt.message_event_id, intent.message_event_id)
        assert.equal(receipt.outcome, 'SYNCED')
        assert.equal((await channel.checkQueue(`alves.schedule.delivery.local.v1.e2e.${operation.id}`)).messageCount, 0)
        assert.equal(await consumer.process({ messageEventId: intent.message_event_id,
          operationId: operation.id }), 'DUPLICATE')
        assert.equal(await m.ScheduleDeliveryReceipt.count({ where: { operation_id: operation.id } }), 1)
        assert.equal((await m.CalendarOperation.findByPk(operation.id)).state, 'SYNCED')
        const published = await m.ScheduleOutbox.findByPk(intent.message_event_id)
        assert.equal(published.status, 'PUBLISHED')
        assert.equal(published.attempts, 1)
        const link = await m.CalendarLink.findByPk(appointmentId)
        assert.equal(link.last_confirmed_operation_id, operation.id)
        const localEffect = await adapter.get(link.calendar_id, link.google_event_id)
        assert.deepEqual(localEffect, operation.rendered_payload.status === 'CANCELLED' ? null : operation.rendered_payload)
        console.log(JSON.stringify({ event: 'feature006.e2e.rabbit', action: operation.action,
          appointmentId, operationId: operation.id, messageEventId: receipt.message_event_id,
          outcome: receipt.outcome }))
      } finally { await consumer.stop(); await connections.close() }
    }
    assert.equal(firstOutbox.operation_id, firstOperation.id)
    await deliver(firstOperation)
    const patch = await call(`/schedule/appointments/${appointmentId}`, { method: 'PATCH', jar: workerJar,
      headers: { 'If-Match': `"schedule-${appointmentId}-${row.version}"`, 'Idempotency-Key': `${suffix}-patch` },
      body: { address: { street: `TESTE E2E FEATURE 006 atualizado ${suffix}` } } })
    assert.equal(patch.status, 200, await patch.clone().text())
    const updatedOperation = await m.CalendarOperation.findOne({ where: { appointment_id: appointmentId,
      appointment_version: 2 } })
    assert.ok(updatedOperation)
    await deliver(updatedOperation)
    const current = await m.Appointment.findByPk(appointmentId)
    const cancel = await call(`/schedule/appointments/${appointmentId}/cancel`, { method: 'POST', jar: workerJar,
      headers: { 'If-Match': `"schedule-${appointmentId}-${current.version}"`, 'Idempotency-Key': `${suffix}-cancel` }, body: {} })
    assert.equal(cancel.status, 200, await cancel.clone().text())
    const cancelledOperation = await m.CalendarOperation.findOne({ where: { appointment_id: appointmentId,
      appointment_version: 3 } })
    assert.ok(cancelledOperation)
    await deliver(cancelledOperation)
    assert.equal((await m.Appointment.findByPk(appointmentId)).status, 'CANCELLED')
    const ops = await m.CalendarOperation.findAll({ where: { appointment_id: appointmentId }, order: [['appointment_version', 'ASC']] })
    assert.equal(ops.length, 3)
    assert.ok(ops.every(x => x.provider === 'LOCAL' && x.delivery_mode === 'LOCAL'))
    const outbox = await m.ScheduleOutbox.findAll({ where: { operation_id: ops.map(x => x.id) } })
    assert.equal(outbox.length, 3)
    assert.ok(outbox.every(x => x.delivery_mode === 'LOCAL'))
    assert.equal(await m.ScheduleDeliveryReceipt.count({ where: { operation_id: ops.map(x => x.id) } }), 3)
    console.log(JSON.stringify({ event: 'feature006.e2e.result', adminId: created.id, workerId, appointmentId,
      operations: ops.map(x => x.id), outbox: outbox.map(x => x.message_event_id) }))
  } finally {
    await new Promise(resolve => server.close(resolve))
    await db.connection.close()
  }
})