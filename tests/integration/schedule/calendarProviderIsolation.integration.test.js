import test from 'node:test'
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'

test('provider mapping, frozen links, same idempotency key and local-only receipts across real PG/RabbitMQ', {
  skip: process.env.RUN_POSTGRES_SCHEDULE_DELIVERY !== '1',
}, async () => {
  assert.equal(process.env.DB_DATABASE, 'feature006_test')
  assert.equal(process.env.DB_PORT, '5433')
  const { default: db } = await import('../../../src/database/index.js')
  const { createCqrsConnections } = await import('../../../src/config/cqrs.js')
  const { ScheduleCalendarPublisher, ScheduleCalendarWorker, LocalCalendarAdapter, SCHEDULE_QUEUE,
    GOOGLE_SCHEDULE_QUEUE } = await import('../../../src/app/services/ScheduleCalendarDeliveryService.js')
  const { captureCalendarOperation } = await import('../../../src/app/services/ScheduleCalendarOperationService.js')
  const { scheduleSectorCalendarMappingService: mappings, configuredCalendar } =
    await import('../../../src/app/services/ScheduleSectorCalendarMappingService.js')
  const { scheduleCommand } = await import('../../../src/app/services/AppointmentService.js')
  const m = db.models
  const uid = randomUUID()
  const connections = createCqrsConnections()
  const adapter = new LocalCalendarAdapter()
  const publisher = new ScheduleCalendarPublisher({ connections })
  const worker = new ScheduleCalendarWorker({ connections, adapter })
  const calendarA = `a-${uid}@example.test`
  const calendarB = `b-${uid}@example.test`
  let channel
  const createAppointment = (sector, actor, client) => db.connection.transaction(async transaction => {
    const row = await m.Appointment.create({ sector_id: sector.id, client_id: client.id,
      type: 'VISIT', status: 'CONFIRMED', starts_at: new Date(Date.now() + 86400000),
      ends_at: new Date(Date.now() + 90000000), address_snapshot: { street: 'Isolated' },
      address_source: 'DIRECT', creator_user_id: actor.id, version: 1 }, { transaction })
    await captureCalendarOperation(row, actor.id, 'CREATE', transaction)
    return row
  })
  try {
    const sectorA = await m.Sector.create({ code: `A${uid.slice(0, 8)}`, name: `Glass ${uid}` })
    const sectorB = await m.Sector.create({ code: `B${uid.slice(0, 8)}`, name: `Wood ${uid}` })
    const actor = await m.User.create({ name: `Admin ${uid}`, email: `${uid}@example.test`,
      password: `test-${uid}`, role: 'admin' })
    const client = await m.Client.create({ name: `Client ${uid}`, email: `client-${uid}@example.test`,
      phone: '123', cep: '00000', rua: 'Rua', number_house: '1', bairro: 'Centro', cidade: 'SP', uf: 'SP' })
    const local = await createAppointment(sectorA, actor, client)
    assert.equal((await m.CalendarLink.findByPk(local.id)).provider, 'LOCAL')
    await assert.rejects(() => mappings.put({ actorId: client.id, sectorId: sectorA.id, calendarId: calendarA, version: 0 }),
      /forbidden/)
    const a = await mappings.put({ actorId: actor.id, sectorId: sectorA.id, calendarId: calendarA, version: 0 })
    await mappings.put({ actorId: actor.id, sectorId: sectorB.id, calendarId: calendarB, version: 0 })
    assert.equal(a.version, 1)
    await assert.rejects(() => mappings.put({ actorId: actor.id, sectorId: sectorB.id, calendarId: calendarA, version: 1 }))
    assert.equal(await db.connection.transaction(t => configuredCalendar(sectorB.id, t)), calendarB)
    const originalEnv = process.env.SCHEDULE_GOOGLE_PREPARE_FUTURE
    let googleA, googleB
    try {
      process.env.SCHEDULE_GOOGLE_PREPARE_FUTURE = '1'
      googleA = await createAppointment(sectorA, actor, client)
      googleB = await createAppointment(sectorB, actor, client)
      assert.equal((await m.CalendarLink.findByPk(googleA.id)).calendar_id, calendarA)
      assert.equal((await m.CalendarLink.findByPk(googleB.id)).calendar_id, calendarB)
      assert.equal((await m.CalendarLink.findByPk(googleA.id)).provider, 'GOOGLE')
      assert.equal((await m.CalendarLink.findByPk(local.id)).calendar_id, `local:${sectorA.id}`)
      const revised = await mappings.put({ actorId: actor.id, sectorId: sectorA.id,
        calendarId: `next-${uid}@example.test`, version: 1 })
      assert.equal(revised.version, 2)
      await mappings.revoke({ actorId: actor.id, sectorId: sectorA.id, version: 2 })
      assert.equal(await db.connection.transaction(t => configuredCalendar(sectorA.id, t)), null)
      assert.equal((await m.CalendarLink.findByPk(googleA.id)).calendar_id, calendarA)
      const updated = await db.connection.transaction(async transaction => {
        await googleA.update({ version: 2, address_snapshot: { street: 'Revised' } }, { transaction })
        return captureCalendarOperation(googleA, actor.id, 'UPDATE', transaction)
      })
      assert.equal(updated.provider, 'GOOGLE')
      assert.equal(updated.rendered_payload.calendarId, calendarA)
      assert.equal((await m.ScheduleOutbox.findOne({ where: { operation_id: updated.id } })).provider, 'GOOGLE')
      const afterRevoke = await createAppointment(sectorA, actor, client)
      assert.equal((await m.CalendarLink.findByPk(afterRevoke.id)).provider, 'LOCAL')
      assert.ok((await m.ScheduleAudit.count({ where: { action: 'SCHEDULE_CALENDAR_MAPPING_REVOKED', actor_user_id: actor.id } })) > 0)
    } finally {
      if (originalEnv === undefined) delete process.env.SCHEDULE_GOOGLE_PREPARE_FUTURE
      else process.env.SCHEDULE_GOOGLE_PREPARE_FUTURE = originalEnv
    }
    const key = `shared-${uid}`
    const command = (provider) => scheduleCommand(actor.id, `schedule:provider:${provider}`, key, { provider },
      async () => ({ status: 200, body: { provider } }), async () => {})
    assert.deepEqual((await command('LOCAL')).body, { provider: 'LOCAL' })
    assert.deepEqual((await command('GOOGLE')).body, { provider: 'GOOGLE' })
    const googleOp = await m.CalendarOperation.findOne({ where: { appointment_id: googleA.id } })
    const googleOut = await m.ScheduleOutbox.findOne({ where: { operation_id: googleOp.id } })
    const localOp = await m.CalendarOperation.findOne({ where: { appointment_id: local.id } })
    const localOut = await m.ScheduleOutbox.findOne({ where: { operation_id: localOp.id } })
    await assert.rejects(() => m.ScheduleDeliveryReceipt.create({ consumer: 'schedule-local-v1',
      provider: 'LOCAL', message_event_id: googleOut.message_event_id,
      operation_id: googleOp.id, attempt_id: randomUUID(), outcome: 'SYNCED' }))
    await assert.rejects(() => m.ScheduleOutbox.create({ message_event_id: randomUUID(),
      operation_id: googleOp.id, provider: 'LOCAL', status: 'PENDING', attempts: 0,
      available_at: new Date() }))
    assert.equal(googleOp.provider, 'GOOGLE')
    assert.equal(googleOut.provider, 'GOOGLE')
    assert.equal(localOut.provider, 'LOCAL')
    await assert.rejects(() => worker.process({ messageEventId: googleOut.message_event_id, operationId: googleOp.id }),
      /PROVIDER_MISMATCH/)
    await assert.rejects(() => worker.process({ messageEventId: googleOut.message_event_id,
      operationId: localOp.id }), /UNKNOWN_MESSAGE/)
    await assert.rejects(() => worker.process({ provider: 'GOOGLE', messageEventId: localOut.message_event_id,
      operationId: localOp.id }), /INVALID_ENVELOPE/)
    assert.equal(await publisher.publishBatch() >= 1, true)
    const rabbit = await connections.getRabbitConnection()
    channel = await rabbit.createChannel()
    assert.ok(await channel.checkQueue(SCHEDULE_QUEUE))
    // An opt-in simulator may already have declared this queue in the isolated broker.
    // Isolation is proved by provider-scoped Outbox/receipt, not by queue nonexistence.
    assert.equal(typeof GOOGLE_SCHEDULE_QUEUE, 'string')
    await channel.close(); channel = null
    assert.equal((await m.ScheduleOutbox.findByPk(googleOut.message_event_id)).status, 'SUSPENDED')
    assert.equal(await m.ScheduleDeliveryReceipt.count({ where: { operation_id: googleOp.id } }), 0)
    assert.equal(await worker.process({ messageEventId: localOut.message_event_id, operationId: localOp.id }), 'SYNCED')
    assert.equal((await m.ScheduleDeliveryReceipt.findOne({ where: { operation_id: localOp.id } })).provider, 'LOCAL')
    assert.equal((await m.CalendarLink.findByPk(googleA.id)).sync_state, 'PENDING')
    assert.equal(await worker.process({ messageEventId: localOut.message_event_id, operationId: localOp.id }), 'DUPLICATE')
    assert.equal((await m.Appointment.findByPk(googleA.id)).status, 'CONFIRMED')
  } finally {
    await channel?.close().catch(() => {})
    await connections.close()
  }
})