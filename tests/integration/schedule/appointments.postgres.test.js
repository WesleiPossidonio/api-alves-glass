import assert from 'node:assert/strict'
import test from 'node:test'
import { randomUUID } from 'node:crypto'

test('Feature 006: HTTP, persistence, sector authorization and concurrent reservations on PG17', {
  skip: process.env.RUN_POSTGRES_SCHEDULE_INTEGRATION !== '1',
}, async () => {
  assert.equal(process.env.DB_DATABASE, 'feature006_test')
  assert.equal(process.env.DB_PORT, '5433')
  const { default: app } = await import('../../../src/app.js')
  const { default: Database } = await import('../../../src/database/index.js')
  const m = Database.models
  const suffix = randomUUID()
  const password = `test-${suffix}`
  const created = []
  let server
  const remember = async (model, data) => {
    const row = await model.create(data)
    created.push([model, row])
    return row
  }
  try {
    const sector = await remember(m.Sector, { code: `S${suffix.slice(0, 8)}`, name: suffix })
    const otherSector = await remember(m.Sector, { code: `O${suffix.slice(0, 8)}`, name: suffix })
    const actor = await remember(m.User, { name: `Schedule actor ${suffix}`, email: `${suffix}@example.test`, password, role: 'user' })
    const admin = await remember(m.User, { name: `Schedule admin ${suffix}`, email: `admin-${suffix}@example.test`, password, role: 'admin' })
    const secondActor = await remember(m.User, { name: `Second actor ${suffix}`, email: `second-${suffix}@example.test`, password, role: 'user' })
    const worker = await remember(m.User, { name: `Schedule worker ${suffix}`, email: `worker-${suffix}@example.test`, password, role: 'user' })
    const outsider = await remember(m.User, { name: `Schedule outsider ${suffix}`, email: `outsider-${suffix}@example.test`, password, role: 'user' })
    const client = await remember(m.Client, { name: `Schedule client ${suffix}`, email: `client-${suffix}@example.test`,
      phone: '123', cep: '00000', rua: 'Rua', number_house: '1', bairro: 'Centro', cidade: 'SP', uf: 'SP' })
    await remember(m.UserSector, { user_id: actor.id, sector_id: sector.id, granted_by: actor.id })
    await remember(m.UserSector, { user_id: secondActor.id, sector_id: sector.id, granted_by: actor.id })
    await remember(m.UserSector, { user_id: worker.id, sector_id: sector.id, granted_by: actor.id })
    server = app.listen(0, '127.0.0.1')
    await new Promise(resolve => server.once('listening', resolve))
    const base = `http://127.0.0.1:${server.address().port}`
    const login = await fetch(`${base}/session/user`, { method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ email: actor.email, password }) })
    assert.equal(login.status, 200)
    const jar = Object.fromEntries(login.headers.getSetCookie().map(line => {
      const [name, value] = line.split(';')[0].split('=')
      return [name, value]
    }))
    const session = (await import('jsonwebtoken')).default.decode(jar.access_token).sid
    const secondLogin = await fetch(`${base}/session/user`, { method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ email: secondActor.email, password }) })
    assert.equal(secondLogin.status, 200)
    const secondJar = Object.fromEntries(secondLogin.headers.getSetCookie().map(line => line.split(';')[0].split('=')))
    const secondSession = (await import('jsonwebtoken')).default.decode(secondJar.access_token).sid
    const adminLogin = await fetch(`${base}/session/user`, { method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ email: admin.email, password }) })
    assert.equal(adminLogin.status, 200)
    const adminJar = Object.fromEntries(adminLogin.headers.getSetCookie().map(line => line.split(';')[0].split('=')))
    const adminSession = (await import('jsonwebtoken')).default.decode(adminJar.access_token).sid
    const req = (path, method = 'GET', body, headers = {}) => fetch(`${base}${path}`, { method,
      headers: { cookie: Object.entries(jar).map(([k, v]) => `${k}=${v}`).join('; '),
        origin: 'http://localhost:5173', 'x-csrf-token': jar.csrf_token,
        'content-type': 'application/json', ...headers },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }) })
    const start = '2026-12-10T10:00:00-03:00'
    const end = '2026-12-10T11:00:00-03:00'
    const payload = { sectorId: sector.id, clientId: client.id, type: 'VISIT',
      address: { street: 'Rua do teste' }, startsAt: start, endsAt: end,
      participantIds: [worker.id], vehicleIds: [] }
    assert.equal((await fetch(`${base}/schedule/appointments/${randomUUID()}`)).status, 401)
    const beforeOperations = await m.CalendarOperation.count({ where: { actor_user_id: actor.id } })
    const beforeOutbox = await m.ScheduleOutbox.count()
    const beforeInstallation = await m.Appointment.count({ where: { creator_user_id: actor.id } })
    assert.equal((await req('/schedule/appointments', 'POST', { ...payload, type: 'INSTALLATION', serviceOrderId: randomUUID() },
      { 'Idempotency-Key': `${suffix}-installation` })).status, 409)
    assert.equal(await m.Appointment.count({ where: { creator_user_id: actor.id } }), beforeInstallation)
    assert.equal(await m.ScheduleReservation.count({ where: { resource_id: worker.id, starts_at: new Date(start) } }), 0)
    assert.equal(await m.CalendarOperation.count({ where: { actor_user_id: actor.id } }), beforeOperations)
    assert.equal(await m.ScheduleOutbox.count(), beforeOutbox)
    assert.equal((await req('/schedule/appointments', 'POST', { ...payload, type: 'UNAPPROVED' },
      { 'Idempotency-Key': `${suffix}-type` })).status, 400)
    assert.equal((await req('/schedule/appointments', 'POST', { ...payload, address: undefined },
      { 'Idempotency-Key': `${suffix}-address` })).status, 422)
    assert.equal((await req('/schedule/vehicles')).status, 200)
    assert.equal((await req('/schedule/vehicles', 'POST', { identifier: `V-${suffix}` })).status, 403)
    assert.equal((await req('/schedule/appointments', 'POST', payload, { origin: 'https://untrusted.test' })).status, 403)
    assert.equal((await req('/schedule/appointments', 'POST', payload)).status, 428)
    const first = await req('/schedule/appointments', 'POST', payload, { 'Idempotency-Key': `${suffix}-1` })
    assert.equal(first.status, 201, await first.clone().text())
    const firstBody = await first.json()
    const id = firstBody.appointment.id
    assert.equal(firstBody.appointment.creatorUserId, actor.id)
    assert.deepEqual(firstBody.appointment.participantIds, [worker.id])
    assert.notEqual(firstBody.appointment.sync.state, 'SYNCED')
    assert.equal((await m.CalendarOperation.count({ where: { appointment_id: id } })), 1)
    assert.equal((await m.ScheduleOutbox.count({ where: { operation_id: (await m.CalendarOperation.findOne({ where: { appointment_id: id } })).id } })), 1)
    assert.equal((await m.ScheduleReservation.count({ where: { appointment_id: id, state: 'ACTIVE' } })), 1)
    const adjacent = await req('/schedule/appointments', 'POST', { ...payload,
      startsAt: end, endsAt: '2026-12-10T12:00:00-03:00' },
    { 'Idempotency-Key': `${suffix}-adjacent` })
    assert.equal(adjacent.status, 201, await adjacent.clone().text())
    const replay = await req('/schedule/appointments', 'POST', payload, { 'Idempotency-Key': `${suffix}-1` })
    assert.equal(replay.status, 201)
    assert.equal((await replay.json()).appointment.id, id)
    const reordered = await req('/schedule/appointments', 'POST', Object.fromEntries(Object.entries(payload).reverse()),
      { 'Idempotency-Key': `${suffix}-1` })
    assert.equal(reordered.status, 201)
    assert.equal((await req('/schedule/appointments', 'POST', { ...payload, endsAt: '2026-12-10T12:00:00-03:00' }, { 'Idempotency-Key': `${suffix}-1` })).status, 409)
    const availability = await req(`/schedule/availability?sectorId=${sector.id}&from=${start}&to=${end}&participantIds=${worker.id}`)
    assert.equal((await availability.json()).available, false)
    const races = await Promise.all([2, 3].map(n => req('/schedule/appointments', 'POST', payload, { 'Idempotency-Key': `${suffix}-${n}` })))
    assert.deepEqual(races.map(r => r.status), [409, 409])
    const freePayload = { ...payload, startsAt: '2026-12-11T10:00:00-03:00', endsAt: '2026-12-11T11:00:00-03:00' }
    const secondHeaders = { cookie: Object.entries(secondJar).map(([k, v]) => `${k}=${v}`).join('; '),
      'x-csrf-token': secondJar.csrf_token }
    const adminHeaders = { cookie: Object.entries(adminJar).map(([k, v]) => `${k}=${v}`).join('; '),
      'x-csrf-token': adminJar.csrf_token }
    const otherSectorAppointment = await req('/schedule/appointments', 'POST', { ...payload,
      sectorId: otherSector.id, participantIds: [], startsAt: '2026-12-17T10:00:00-03:00',
      endsAt: '2026-12-17T11:00:00-03:00' }, { ...adminHeaders, 'Idempotency-Key': `${suffix}-other-sector` })
    assert.equal(otherSectorAppointment.status, 201, await otherSectorAppointment.clone().text())
    const otherSectorId = (await otherSectorAppointment.json()).appointment.id
    const hidden = await req(`/schedule/appointments/${otherSectorId}`)
    assert.equal(hidden.status, 404)
    assert.equal((await hidden.text()).includes(client.name), false)
    const parallel = await Promise.all([
      req('/schedule/appointments', 'POST', freePayload, { 'Idempotency-Key': `${suffix}-raceA` }),
      req('/schedule/appointments', 'POST', freePayload, { ...secondHeaders, 'Idempotency-Key': `${suffix}-raceB` }),
    ])
    assert.deepEqual(parallel.map(r => r.status).sort(), [201, 409])
    assert.equal(await m.ScheduleReservation.count({ where: { resource_kind: 'USER', resource_id: worker.id,
      starts_at: new Date(freePayload.startsAt), state: 'ACTIVE' } }), 1)
    const vehicleResponse = await req('/schedule/vehicles', 'POST', { identifier: `V-${suffix}` }, adminHeaders)
    assert.equal(vehicleResponse.status, 201)
    const vehicleId = (await vehicleResponse.json()).vehicle.id
    const withVehicle = await req('/schedule/appointments', 'POST', { ...payload,
      startsAt: '2026-12-15T10:00:00-03:00', endsAt: '2026-12-15T11:00:00-03:00',
      participantIds: [], vehicleIds: [vehicleId] }, { 'Idempotency-Key': `${suffix}-vehicle` })
    assert.equal(withVehicle.status, 201)
    const vehicleAppointmentId = (await withVehicle.json()).appointment.id
    await m.ScheduleReservation.update({ state: 'HELD' }, { where: { appointment_id: vehicleAppointmentId, state: 'ACTIVE' } })
    const heldConflict = await req('/schedule/appointments', 'POST', { ...payload,
      startsAt: '2026-12-15T10:00:00-03:00', endsAt: '2026-12-15T11:00:00-03:00',
      participantIds: [], vehicleIds: [vehicleId] }, { 'Idempotency-Key': `${suffix}-held` })
    assert.equal(heldConflict.status, 409)
    assert.equal(await m.ScheduleReservation.count({ where: { appointment_id: vehicleAppointmentId, state: 'HELD' } }), 1)
    await m.ScheduleReservation.update({ state: 'ACTIVE' }, { where: { appointment_id: vehicleAppointmentId, state: 'HELD' } })
    const vehicleRacePayload = { ...payload, participantIds: [], vehicleIds: [vehicleId],
      startsAt: '2026-12-18T10:00:00-03:00', endsAt: '2026-12-18T11:00:00-03:00' }
    const vehicleRace = await Promise.all([
      req('/schedule/appointments', 'POST', vehicleRacePayload, { 'Idempotency-Key': `${suffix}-vehicle-race-a` }),
      req('/schedule/appointments', 'POST', vehicleRacePayload,
        { ...secondHeaders, 'Idempotency-Key': `${suffix}-vehicle-race-b` }),
    ])
    assert.deepEqual(vehicleRace.map(response => response.status).sort(), [201, 409])
    assert.equal(await m.ScheduleReservation.count({ where: { resource_kind: 'VEHICLE', resource_id: vehicleId,
      starts_at: new Date(vehicleRacePayload.startsAt), state: 'ACTIVE' } }), 1)
    assert.equal((await req(`/schedule/vehicles/${vehicleId}/state`, 'PATCH',
      { operationalState: 'UNAVAILABLE' }, adminHeaders)).status, 409)
    const blockConflict = await req('/schedule/blocks', 'POST', { sectorId: sector.id, resourceKind: 'USER',
      resourceId: worker.id, startsAt: freePayload.startsAt, endsAt: freePayload.endsAt, reason: 'ABSENCE' })
    assert.equal(blockConflict.status, 409)
    const block = await req('/schedule/blocks', 'POST', { sectorId: sector.id, resourceKind: 'USER',
      resourceId: worker.id, startsAt: '2026-12-12T10:00:00-03:00', endsAt: '2026-12-12T11:00:00-03:00', reason: 'ABSENCE' })
    assert.equal(block.status, 201, await block.clone().text())
    const blocks = await req(`/schedule/blocks?sectorId=${sector.id}&resourceKind=USER&resourceId=${worker.id}&from=2026-12-12T10:00:00-03:00&to=2026-12-12T11:00:00-03:00`)
    assert.equal(blocks.status, 200)
    assert.equal((await blocks.json()).items.length, 1)
    assert.equal((await req('/schedule/appointments', 'POST', { ...freePayload, startsAt: '2026-12-12T10:00:00-03:00',
      endsAt: '2026-12-12T11:00:00-03:00' }, { 'Idempotency-Key': `${suffix}-blocked` })).status, 409)
    const raceStart = '2026-12-13T10:00:00-03:00'
    const raceEnd = '2026-12-13T11:00:00-03:00'
    const blockRace = await Promise.all([
      req('/schedule/blocks', 'POST', { sectorId: sector.id, resourceKind: 'USER', resourceId: worker.id,
        startsAt: raceStart, endsAt: raceEnd, reason: 'ABSENCE' }),
      req('/schedule/appointments', 'POST', { ...payload, startsAt: raceStart, endsAt: raceEnd },
        { 'Idempotency-Key': `${suffix}-block-race` }),
    ])
    assert.deepEqual(blockRace.map(r => r.status).sort(), [201, 409],
      await Promise.all(blockRace.map(r => r.clone().text())))
    assert.equal(await m.ScheduleReservation.count({ where: { resource_kind: 'USER', resource_id: worker.id,
      starts_at: new Date(raceStart), state: 'ACTIVE' } }) +
      await m.ScheduleAvailabilityBlock.count({ where: { resource_kind: 'USER', resource_id: worker.id,
        starts_at: new Date(raceStart), status: 'ACTIVE' } }), 1)
    assert.equal((await req(`/schedule/appointments/${id}`)).status, 200)
    const maintenance = await req('/schedule/appointments', 'POST', { ...payload, type: 'MAINTENANCE',
      startsAt: '2026-12-16T10:00:00-03:00', endsAt: '2026-12-16T11:00:00-03:00', participantIds: [] },
    { 'Idempotency-Key': `${suffix}-maintenance` })
    assert.equal(maintenance.status, 201, await maintenance.clone().text())
    const maintenanceId = (await maintenance.json()).appointment.id
    const maintenanceRead = await req(`/schedule/appointments/${maintenanceId}`)
    assert.equal(maintenanceRead.status, 200)
    assert.equal((await maintenanceRead.json()).appointment.type, 'MAINTENANCE')
    assert.equal(await m.CalendarOperation.count({ where: { appointment_id: maintenanceId } }), 1)
    assert.equal((await req(`/schedule/appointments/${randomUUID()}`)).status, 404)
    const stale = await req(`/schedule/appointments/${id}/reschedule`, 'POST', {
      startsAt: '2026-12-10T12:00:00-03:00', endsAt: '2026-12-10T13:00:00-03:00',
    }, { 'Idempotency-Key': `${suffix}-stale`, 'If-Match': `"schedule-${id}-0"` })
    assert.equal(stale.status, 412)
    const rescheduled = await req(`/schedule/appointments/${id}/reschedule`, 'POST', {
      startsAt: '2026-12-10T12:00:00-03:00', endsAt: '2026-12-10T13:00:00-03:00',
    }, { 'Idempotency-Key': `${suffix}-reschedule`, 'If-Match': first.headers.get('etag') })
    assert.equal(rescheduled.status, 200, await rescheduled.clone().text())
    assert.equal((await rescheduled.json()).appointment.version, 2)
    const patch = await req(`/schedule/appointments/${id}`, 'PATCH', { address: { street: 'Updated street' } },
      { 'Idempotency-Key': `${suffix}-patch`, 'If-Match': rescheduled.headers.get('etag') })
    assert.equal(patch.status, 200, await patch.clone().text())
    assert.equal((await patch.json()).appointment.address.street, 'Updated street')
    const wrongSector = await req(`/schedule/appointments?sectorId=${otherSector.id}&from=${start}&to=${end}`)
    assert.equal(wrongSector.status, 404)
    assert.equal((await req(`/schedule/appointments/${id}/cancel`, 'POST', {}, { 'Idempotency-Key': `${suffix}-cancel` })).status, 428)
    const cancel = await req(`/schedule/appointments/${id}/cancel`, 'POST', {},
      { 'Idempotency-Key': `${suffix}-cancel`, 'If-Match': patch.headers.get('etag') })
    assert.equal(cancel.status, 200)
    const cancelled = await cancel.json()
    assert.equal(cancelled.appointment.status, 'CANCELLED')
    const auditCount = await m.ScheduleAudit.count({ where: { appointment_id: id, action: 'CANCEL' } })
    const cancelReplay = await req(`/schedule/appointments/${id}/cancel`, 'POST', {},
      { 'Idempotency-Key': `${suffix}-cancel`, 'If-Match': patch.headers.get('etag') })
    assert.equal(cancelReplay.status, 200)
    assert.deepEqual(await cancelReplay.json(), cancelled)
    assert.equal(await m.ScheduleAudit.count({ where: { appointment_id: id, action: 'CANCEL' } }), auditCount)
    assert.equal(await m.ScheduleReservation.count({ where: { appointment_id: id, state: 'ACTIVE' } }), 0)
    const after = await req('/schedule/appointments', 'POST', payload, { 'Idempotency-Key': `${suffix}-after` })
    assert.equal(after.status, 201)
    const afterId = (await after.json()).appointment.id
    await m.UserSector.destroy({ where: { user_id: actor.id, sector_id: sector.id } })
    assert.equal((await req(`/schedule/appointments/${afterId}`)).status, 404)
    assert.equal((await req('/schedule/appointments', 'POST', payload, { 'Idempotency-Key': `${suffix}-after` })).status, 403)
    await m.AuthSessionRefreshToken.destroy({ where: { session_id: session } })
    await m.AuthSession.destroy({ where: { id: session } })
    await m.AuthSessionRefreshToken.destroy({ where: { session_id: secondSession } })
    await m.AuthSession.destroy({ where: { id: secondSession } })
    await m.AuthSessionRefreshToken.destroy({ where: { session_id: adminSession } })
    await m.AuthSession.destroy({ where: { id: adminSession } })
  } finally {
    if (server) await new Promise(resolve => server.close(resolve))
    // Append-only audit and RESTRICT FKs intentionally retain the test history in this disposable tmpfs database.
    await Database.connection.close()
  }
})