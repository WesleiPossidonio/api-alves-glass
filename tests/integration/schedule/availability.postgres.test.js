import assert from 'node:assert/strict'
import test from 'node:test'
import { randomUUID } from 'node:crypto'

test('T062: rejected availability survives rollback, preserves actor and hides other sector', {
  skip: process.env.RUN_POSTGRES_SCHEDULE_INTEGRATION !== '1',
}, async () => {
  assert.equal(process.env.NODE_ENV, 'test')
  assert.equal(process.env.DB_HOST, '127.0.0.1')
  assert.equal(process.env.DB_PORT, '5433')
  assert.equal(process.env.DB_DATABASE, 'feature006_test')
  const { default: app } = await import('../../../src/app.js')
  const { default: db } = await import('../../../src/database/index.js')
  const { scheduleRepository: repo } = await import('../../../src/app/services/AppointmentService.js')
  const m = db.models
  const id = randomUUID()
  const password = `audit-${id}`
  const sector = await m.Sector.create({ code: `A${id.slice(0, 8)}`, name: id })
  const otherSector = await m.Sector.create({ code: `X${id.slice(0, 8)}`, name: id })
  const actor = await m.User.create({ name: id, email: `${id}@example.test`, password, role: 'user' })
  const admin = await m.User.create({ name: `Admin ${id}`, email: `admin-${id}@example.test`, password, role: 'admin' })
  const client = await m.Client.create({ name: `Secret-${id}`, email: `client-${id}@example.test`,
    phone: '123', cep: '00000', rua: 'Rua', number_house: '1', bairro: 'Centro', cidade: 'SP', uf: 'SP' })
  await m.UserSector.create({ user_id: actor.id, sector_id: sector.id, granted_by: admin.id })
  const server = app.listen(0, '127.0.0.1')
  try {
    await new Promise(resolve => server.once('listening', resolve))
    const base = `http://127.0.0.1:${server.address().port}`
    const login = await fetch(`${base}/session/user`, { method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ email: actor.email, password }) })
    assert.equal(login.status, 200)
    const jar = Object.fromEntries(login.headers.getSetCookie().map(line => line.split(';')[0].split('=')))
    const request = (path, body) => fetch(`${base}${path}`, { method: 'POST', headers: {
      'content-type': 'application/json', origin: 'http://localhost:5173',
      cookie: Object.entries(jar).map(([k, v]) => `${k}=${v}`).join('; '),
      'x-csrf-token': jar.csrf_token, 'Idempotency-Key': randomUUID(),
    }, body: JSON.stringify(body) })
    const startsAt = '2030-06-12T10:00:00-03:00'
    const endsAt = '2030-06-12T11:00:00-03:00'
    const input = { sectorId: sector.id, clientId: client.id, type: 'VISIT', address: { street: id },
      startsAt, endsAt, participantIds: [], vehicleIds: [] }
    const vehicle = await m.ScheduleVehicle.create({ identifier: id, operational_state: 'AVAILABLE', revision: 1 })
    const secret = await m.Appointment.create({ sector_id: otherSector.id, client_id: client.id,
      type: 'VISIT', status: 'CONFIRMED', starts_at: new Date(startsAt), ends_at: new Date(endsAt),
      address_snapshot: { street: `Private-${id}` }, address_source: 'DIRECT', creator_user_id: admin.id, version: 1 })
    await db.connection.query(`INSERT INTO schedule_resource_guards (resource_kind,resource_id,user_id,vehicle_id)
      VALUES ('VEHICLE',:id,NULL,:id)`, { replacements: { id: vehicle.id } })
    await m.ScheduleReservation.create({ resource_kind: 'VEHICLE', resource_id: vehicle.id,
      appointment_id: secret.id, starts_at: new Date(startsAt), ends_at: new Date(endsAt), state: 'ACTIVE' })
    const before = await m.Appointment.count({ where: { creator_user_id: actor.id } })
    const rejected = await request('/schedule/appointments', { ...input, vehicleIds: [vehicle.id] })
    assert.equal(rejected.status, 409, await rejected.clone().text())
    const response = await rejected.text()
    assert.equal(response.includes(secret.id) || response.includes(client.name), false)
    assert.equal(await m.Appointment.count({ where: { creator_user_id: actor.id } }), before)
    assert.equal(await m.ScheduleReservation.count({ where: { resource_id: vehicle.id, state: 'ACTIVE' } }), 1)
    assert.equal(await m.ScheduleCommand.count({ where: { actor_user_id: actor.id, scope: 'appointment:create' } }), 0)
    const audits = await m.ScheduleAudit.findAll({ where: { actor_user_id: actor.id, action: 'AVAILABILITY_REJECTED' } })
    assert.equal(audits.length, 1)
    assert.deepEqual(audits[0].metadata, { operation: 'CREATE', code: 'resourceConflict' })
    assert.equal(JSON.stringify(audits[0].get()).includes(secret.id), false)
    const original = repo.auditBatch
    try {
      repo.auditBatch = async () => { throw new Error(`audit-private-${id}`) }
      const failedAudit = await request('/schedule/appointments', { ...input, vehicleIds: [vehicle.id] })
      assert.equal(failedAudit.status, 500, await failedAudit.clone().text())
      const body = await failedAudit.text()
      assert.equal(body.includes(id), false)
      assert.match(body, /internalError/)
      assert.equal(await m.Appointment.count({ where: { creator_user_id: actor.id } }), before)
      assert.equal(await m.ScheduleCommand.count({ where: { actor_user_id: actor.id, scope: 'appointment:create' } }), 0)
    } finally { repo.auditBatch = original }
  } finally { await new Promise(resolve => server.close(resolve)) }
})