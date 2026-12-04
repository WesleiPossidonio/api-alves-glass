import test from 'node:test'
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'

test('mapping revocation waits for in-flight simulated effect and suspends remaining intents', {
  skip: process.env.RUN_POSTGRES_SCHEDULE_DELIVERY !== '1',
}, async () => {
  assert.equal(process.env.DB_DATABASE, 'feature006_test')
  assert.equal(process.env.DB_PORT, '5433')
  const { default: Database } = await import('../../../src/database/index.js')
  const { captureCalendarOperation } = await import('../../../src/app/services/ScheduleCalendarOperationService.js')
  const { scheduleSectorCalendarMappingService: mapping, configuredCalendar } =
    await import('../../../src/app/services/ScheduleSectorCalendarMappingService.js')
  const { ScheduleGoogleWorker, ScheduleGooglePublisher } = await import('../../../src/app/services/ScheduleGoogleDeliveryService.js')
  const { ScheduleGoogleSimulatedAdapter } = await import('../../../src/app/services/ScheduleGoogleSimulatedAdapter.js')
  const m = Database.models
  const id = randomUUID()
  const calendarId = `race-${id}@example.test`
  const sector = await m.Sector.create({ code: `X${id.slice(0, 8)}`, name: id })
  const actor = await m.User.create({ name: id, email: `${id}@example.test`, password: id, role: 'admin' })
  const client = await m.Client.create({ name: id, email: `client-${id}@example.test`,
    phone: '123', cep: '00000', rua: 'Rua', number_house: '1', bairro: 'Centro', cidade: 'SP', uf: 'SP' })
  await mapping.put({ actorId: actor.id, sectorId: sector.id, calendarId, version: 0 })
  const old = process.env.SCHEDULE_GOOGLE_PREPARE_FUTURE
  let row
  try {
    process.env.SCHEDULE_GOOGLE_PREPARE_FUTURE = '1'
    row = await Database.connection.transaction(async transaction => {
      const appointment = await m.Appointment.create({ sector_id: sector.id, client_id: client.id,
        type: 'VISIT', status: 'CONFIRMED', starts_at: new Date(Date.now() + 86400000),
        ends_at: new Date(Date.now() + 90000000), address_snapshot: { street: 'race' },
        address_source: 'DIRECT', creator_user_id: actor.id, version: 1 }, { transaction })
      await captureCalendarOperation(appointment, actor.id, 'CREATE', transaction)
      return appointment
    })
  } finally {
    if (old === undefined) delete process.env.SCHEDULE_GOOGLE_PREPARE_FUTURE
    else process.env.SCHEDULE_GOOGLE_PREPARE_FUTURE = old
  }
  const first = await m.CalendarOperation.findOne({ where: { appointment_id: row.id } })
  const out = await m.ScheduleOutbox.findOne({ where: { operation_id: first.id } })
  const envelope = { provider: 'GOOGLE', messageEventId: out.message_event_id, operationId: first.id }
  let entered
  const effectEntered = new Promise(resolve => { entered = resolve })
  let release
  const effectRelease = new Promise(resolve => { release = resolve })
  class HeldAdapter extends ScheduleGoogleSimulatedAdapter {} // constructor guard forbids subclass
  assert.throws(() => new ScheduleGoogleWorker({ adapter: new HeldAdapter() }), /GOOGLE_REMOTE_DELIVERY_BLOCKED/)
  const adapter = new ScheduleGoogleSimulatedAdapter()
  const worker = new ScheduleGoogleWorker({ adapter, afterEffect: async () => { entered(); await effectRelease } })
  const delivery = worker.process(envelope)
  try {
    await effectEntered
    let revoked = false
    const revocation = mapping.revoke({ actorId: actor.id, sectorId: sector.id, version: 1 })
      .then(result => { revoked = true; return result })
    await new Promise(resolve => setTimeout(resolve, 100))
    assert.equal(revoked, false, 'sector lock keeps revocation behind in-flight effect/receipt')
    release()
    assert.equal(await delivery, 'SIMULATED')
    assert.equal((await revocation).state, 'REVOKED')
    assert.equal((await m.CalendarOperation.findByPk(first.id)).state, 'SIMULATED')
    assert.equal(await m.ScheduleDeliveryReceipt.count({ where: { message_event_id: out.message_event_id } }), 1)
    assert.equal((await m.CalendarLink.findByPk(row.id)).calendar_id, calendarId)
    assert.equal(await Database.connection.transaction(t => configuredCalendar(sector.id, t)), null)
    await Database.connection.transaction(async transaction => {
      await row.update({ version: 2 }, { transaction })
      await captureCalendarOperation(row, actor.id, 'UPDATE', transaction)
    })
    const next = await m.CalendarOperation.findOne({ where: { appointment_id: row.id, appointment_version: 2 } })
    const nextOut = await m.ScheduleOutbox.findOne({ where: { operation_id: next.id } })
    assert.equal(await new ScheduleGoogleWorker({ adapter }).process({ provider: 'GOOGLE',
      operationId: next.id, messageEventId: nextOut.message_event_id }), 'SUSPENDED')
    assert.equal((await m.CalendarOperation.findByPk(next.id)).state, 'SUSPENDED')
    assert.ok((await m.CalendarOperation.findByPk(next.id)).suspension_decision_id)
    assert.equal((await m.ScheduleOutbox.findByPk(nextOut.message_event_id)).status, 'SUSPENDED')
    const { createCqrsConnections } = await import('../../../src/config/cqrs.js')
    const connections = createCqrsConnections()
    try { await new ScheduleGooglePublisher({ connections }).publishBatch() }
    finally { await connections.close() }
    assert.equal((await m.ScheduleOutbox.findByPk(nextOut.message_event_id)).status, 'SUSPENDED')
    assert.deepEqual(await adapter.get(calendarId, first.rendered_payload.eventId), first.rendered_payload)
    assert.equal((await m.Appointment.findByPk(row.id)).status, 'CONFIRMED')
  } finally { release() }
})