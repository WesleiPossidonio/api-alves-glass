import assert from 'node:assert/strict'
import test from 'node:test'
import { randomUUID } from 'node:crypto'

test('pending resource remains occupied after injected Google delivery failure, without remote I/O', {
  skip: process.env.RUN_POSTGRES_SCHEDULE_INTEGRATION !== '1',
}, async () => {
  assert.equal(process.env.NODE_ENV, 'test')
  assert.equal(process.env.DB_HOST, '127.0.0.1')
  assert.equal(process.env.DB_PORT, '5433')
  assert.equal(process.env.DB_DATABASE, 'feature006_test')
  assert.equal(process.env.SCHEDULE_DELIVERY_MODE, 'local')
  assert.equal(process.env.SCHEDULE_GOOGLE_REMOTE_ENABLED, '0')
  assert.equal(process.env.SCHEDULE_GOOGLE_PREPARE_FUTURE, '0')
  const { default: db } = await import('../../../src/database/index.js')
  const { ScheduleGoogleCalendarAdapter } = await import('../../../src/app/services/ScheduleGoogleCalendarAdapter.js')
  const { ScheduleGoogleRemoteFakeClient } = await import('../../../src/app/services/ScheduleGoogleRemoteFakeClient.js')
  const { ScheduleGoogleRemoteWorker, remoteTestConfig } =
    await import('../../../src/app/services/ScheduleGoogleRemoteDeliveryService.js')
  const { scheduleSectorCalendarMappingService: mapping } =
    await import('../../../src/app/services/ScheduleSectorCalendarMappingService.js')
  const m = db.models
  const key = randomUUID()
  const calendarId = `fake-${key}@example.test`
  const mockEnv = { NODE_ENV: 'test', DB_HOST: '127.0.0.1', DB_PORT: '5433',
    DB_DATABASE: 'feature006_test', RABBITMQ_URL: 'amqp://test:test@127.0.0.1:55672',
    SCHEDULE_DELIVERY_MODE: 'google-remote', SCHEDULE_GOOGLE_REMOTE_ENABLED: '1',
    SCHEDULE_GOOGLE_REMOTE_APPROVED: '1', SCHEDULE_GOOGLE_ALLOWED_CALENDARS: calendarId,
    SCHEDULE_GOOGLE_SIMULATION_APPROVED: '0' }
  const scopedKeys = Object.keys(mockEnv)
  const previous = Object.fromEntries(scopedKeys.map(name => [name, process.env[name]]))
  try {
    const sector = await m.Sector.create({ code: `G${key.slice(0, 8)}`, name: key })
    const actor = await m.User.create({ name: key, email: `${key}@example.test`, password: key, role: 'admin' })
    const worker = await m.User.create({ name: `Worker ${key}`, email: `worker-${key}@example.test`, password: key, role: 'user' })
    await m.UserSector.create({ user_id: worker.id, sector_id: sector.id, granted_by: actor.id })
    const client = await m.Client.create({ name: key, email: `client-${key}@example.test`,
      phone: '123', cep: '00000', rua: 'Rua', number_house: '1', bairro: 'Centro', cidade: 'SP', uf: 'SP' })
    await mapping.put({ actorId: actor.id, sectorId: sector.id, calendarId, version: 0 })
    const eventId = randomUUID().replaceAll('-', '')
    const start = new Date('2026-12-25T10:00:00-03:00')
    const end = new Date('2026-12-25T11:00:00-03:00')
    const data = await db.connection.transaction(async transaction => {
      const appointment = await m.Appointment.create({ sector_id: sector.id, client_id: client.id,
        type: 'VISIT', status: 'CONFIRMED', starts_at: start, ends_at: end,
        address_snapshot: { street: 'Rua própria' }, address_source: 'DIRECT',
        creator_user_id: actor.id, version: 1 }, { transaction })
      await db.connection.query(`INSERT INTO schedule_resource_guards (resource_kind,resource_id,user_id,vehicle_id)
        VALUES ('USER',:id,:id,NULL) ON CONFLICT DO NOTHING`, { replacements: { id: worker.id }, transaction })
      await m.AppointmentParticipant.create({ appointment_id: appointment.id, user_id: worker.id }, { transaction })
      await m.ScheduleReservation.create({ appointment_id: appointment.id, resource_kind: 'USER',
        resource_id: worker.id, starts_at: start, ends_at: end, state: 'ACTIVE' }, { transaction })
      await m.CalendarLink.create({ appointment_id: appointment.id, sector_id: sector.id, provider: 'GOOGLE',
        calendar_id: calendarId, google_event_id: eventId, sync_state: 'PENDING' }, { transaction })
      const operation = await m.CalendarOperation.create({ appointment_id: appointment.id, provider: 'GOOGLE',
        delivery_mode: 'GOOGLE_REMOTE', appointment_version: 1, action: 'CREATE', actor_user_id: actor.id,
        state: 'PENDING', rendered_payload: { title: `Visit ${key}`, description: 'Rua própria', colorId: '1',
          startsAt: start.toISOString(), endsAt: end.toISOString(), status: 'CONFIRMED', calendarId, eventId } }, { transaction })
      const out = await m.ScheduleOutbox.create({ message_event_id: randomUUID(), operation_id: operation.id,
        provider: 'GOOGLE', delivery_mode: 'GOOGLE_REMOTE', status: 'PENDING', attempts: 0,
        available_at: new Date() }, { transaction })
      return { appointment, operation, out }
    })
    const fake = new ScheduleGoogleRemoteFakeClient()
    fake.failGet = 503
    const adapter = new ScheduleGoogleCalendarAdapter({ events: fake.events, calendars: fake.calendars,
      allowedCalendarIds: [calendarId] })
    adapter.remoteTestClient = fake
    for (const [name, value] of Object.entries(mockEnv)) process.env[name] = value
    const remote = new ScheduleGoogleRemoteWorker({ config: remoteTestConfig(), adapter,
      connections: { getRabbitConnection: () => { throw new Error('BROKER_MUST_NOT_BE_USED') } } })
    const outcome = await remote.process({ provider: 'GOOGLE', deliveryMode: 'GOOGLE_REMOTE',
      operationId: data.operation.id, messageEventId: data.out.message_event_id })
    assert.equal(outcome, 'REPAIR_NEEDED')
    assert.equal(fake.counts.insert + fake.counts.update + fake.counts.delete, 0)
    assert.equal((await m.Appointment.findByPk(data.appointment.id)).status, 'CONFIRMED')
    assert.equal(await m.ScheduleReservation.count({ where: { appointment_id: data.appointment.id,
      resource_id: worker.id, state: 'ACTIVE' } }), 1)
    assert.equal((await m.CalendarOperation.findByPk(data.operation.id)).state, 'UNCERTAIN')
    assert.equal((await m.ScheduleOutbox.findByPk(data.out.message_event_id)).status, 'PENDING')
    assert.notEqual((await m.CalendarLink.findByPk(data.appointment.id)).sync_state, 'SYNCED')
    assert.equal(await m.ScheduleDeliveryReceipt.count({ where: { operation_id: data.operation.id } }), 0)
  } finally {
    for (const [name, value] of Object.entries(previous)) {
      if (value === undefined) delete process.env[name]
      else process.env[name] = value
    }
    await db.connection.close()
  }
})