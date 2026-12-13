import test from 'node:test'
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'

test('remote protocol with injected fake HTTP: receipt, uncertainty, revocation and mode isolation', {
  skip: process.env.RUN_POSTGRES_SCHEDULE_DELIVERY !== '1',
}, async () => {
  const env = { NODE_ENV: 'test', SCHEDULE_DELIVERY_MODE: 'google-remote',
    SCHEDULE_GOOGLE_REMOTE_ENABLED: '1', SCHEDULE_GOOGLE_REMOTE_APPROVED: '1',
    DB_DATABASE: 'feature006_test', DB_HOST: '127.0.0.1', DB_PORT: '5433',
    RABBITMQ_URL: 'amqp://guest:guest@127.0.0.1:55672' }
  assert.equal(process.env.DB_DATABASE, env.DB_DATABASE)
  assert.equal(process.env.DB_HOST, env.DB_HOST)
  assert.equal(process.env.DB_PORT, env.DB_PORT)
  assert.equal(process.env.RABBITMQ_URL, env.RABBITMQ_URL)
  const { default: Database } = await import('../../../src/database/index.js')
  const { ScheduleGoogleCalendarAdapter } = await import('../../../src/app/services/ScheduleGoogleCalendarAdapter.js')
  const { ScheduleGoogleRemoteFakeClient } = await import('../../../src/app/services/ScheduleGoogleRemoteFakeClient.js')
  const { ScheduleGoogleRemoteWorker, ScheduleGoogleRemotePublisher, remoteTestConfig } =
    await import('../../../src/app/services/ScheduleGoogleRemoteDeliveryService.js')
  const { ScheduleGoogleWorker, ScheduleGooglePublisher } = await import('../../../src/app/services/ScheduleGoogleDeliveryService.js')
  const { ScheduleGoogleSimulatedAdapter } = await import('../../../src/app/services/ScheduleGoogleSimulatedAdapter.js')
  const { scheduleSectorCalendarMappingService: mapping } =
    await import('../../../src/app/services/ScheduleSectorCalendarMappingService.js')
  const { createCqrsConnections } = await import('../../../src/config/cqrs.js')
  const m = Database.models
  const id = randomUUID(), calendarId = `remote-${id}@example.test`, eventId = randomUUID().replaceAll('-', '')
  env.SCHEDULE_GOOGLE_ALLOWED_CALENDARS = calendarId
  const config = remoteTestConfig(env)
  const fake = new ScheduleGoogleRemoteFakeClient()
  const { events: api, counts, records: events } = fake
  const adapter = new ScheduleGoogleCalendarAdapter({ events: api, calendars: fake.calendars,
    allowedCalendarIds: [calendarId] })
  adapter.remoteTestClient = fake
  const sector = await m.Sector.create({ code: `R${id.slice(0, 8)}`, name: id })
  const actor = await m.User.create({ name: id, email: `${id}@example.test`, password: id, role: 'admin' })
  const client = await m.Client.create({ name: id, email: `client-${id}@example.test`, phone: '123',
    cep: '00000', rua: 'Rua', number_house: '1', bairro: 'Centro', cidade: 'SP', uf: 'SP' })
  await mapping.put({ actorId: actor.id, sectorId: sector.id, calendarId, version: 0 })
  const row = await m.Appointment.create({ sector_id: sector.id, client_id: client.id,
    type: 'VISIT', status: 'CONFIRMED', starts_at: new Date(Date.now() + 86400000),
    ends_at: new Date(Date.now() + 90000000), address_snapshot: { street: 'remote' },
    address_source: 'DIRECT', creator_user_id: actor.id, version: 1 })
  const link = await m.CalendarLink.create({ appointment_id: row.id, sector_id: sector.id,
    provider: 'GOOGLE', calendar_id: calendarId, google_event_id: eventId, sync_state: 'PENDING' })
  const makeIntent = async (version, status = 'CONFIRMED') => {
    const payload = { title: 'Captured', description: `version ${version}`, colorId: '1',
      startsAt: row.starts_at.toISOString(), endsAt: row.ends_at.toISOString(),
      status, calendarId, eventId }
    const op = await m.CalendarOperation.create({ appointment_id: row.id, provider: 'GOOGLE',
      delivery_mode: 'GOOGLE_REMOTE', appointment_version: version, action: status === 'CANCELLED' ? 'DELETE' : 'UPDATE',
      rendered_payload: payload, actor_user_id: actor.id, state: 'PENDING' })
    const out = await m.ScheduleOutbox.create({ message_event_id: randomUUID(), operation_id: op.id, provider: 'GOOGLE', delivery_mode: 'GOOGLE_REMOTE',
      status: 'PENDING', attempts: 0, available_at: new Date() })
    return { op, out, envelope: { provider: 'GOOGLE', deliveryMode: 'GOOGLE_REMOTE',
      operationId: op.id, messageEventId: out.message_event_id } }
  }
  const connections = createCqrsConnections()
  try {
    const worker = options => new ScheduleGoogleRemoteWorker({ config, env, adapter, connections, ...options })
    assert.throws(() => new ScheduleGoogleRemoteWorker({ config, env: { ...env,
      SCHEDULE_GOOGLE_SIMULATION_APPROVED: '1' }, adapter }), /GOOGLE_REMOTE_TEST_GATE_CLOSED/)
    assert.throws(() => new ScheduleGoogleWorker({ adapter }), /GOOGLE_REMOTE_DELIVERY_BLOCKED/)
    const first = await makeIntent(1)
    assert.equal(await new ScheduleGooglePublisher({ connections }).publishBatch(), 0)
    assert.ok(await new ScheduleGoogleRemotePublisher({ config, env, adapter, connections }).publishBatch() >= 1)
    assert.equal(await worker({ afterEffect: () => { throw new Error('lost HTTP response') } })
      .process(first.envelope), 'REPAIR_NEEDED')
    // A lost response leaves a durable recoverable state; repeat uses GET and the same event ID.
    assert.equal((await m.CalendarOperation.findByPk(first.op.id)).state, 'UNCERTAIN')
    assert.equal(await worker().process(first.envelope), 'SYNCED')
    assert.equal(counts.insert, 1)
    assert.equal(await worker().process(first.envelope), 'DUPLICATE')
    assert.equal((await m.ScheduleDeliveryReceipt.findOne({ where: { message_event_id: first.out.message_event_id } })).outcome, 'SYNCED')
    assert.equal((await m.CalendarLink.findByPk(link.appointment_id)).sync_state, 'SYNCED')
    const second = await makeIntent(2)
    assert.equal(await worker().process(second.envelope), 'SYNCED')
    assert.equal(counts.update, 1)
    const cancel = await makeIntent(3, 'CANCELLED')
    assert.equal(await worker().process(cancel.envelope), 'SYNCED')
    assert.equal(counts.delete, 1)
    const cancelledAgain = await makeIntent(4, 'CANCELLED')
    assert.equal(await worker().process(cancelledAgain.envelope), 'REPAIR_NEEDED')
    assert.equal((await m.CalendarOperation.findByPk(cancelledAgain.op.id)).last_error_code, 'GOOGLE_CANCEL_UNPROVEN')
    assert.equal(await m.ScheduleDeliveryReceipt.count({ where: { message_event_id: cancelledAgain.out.message_event_id } }), 0)
    const pending = await makeIntent(5)
    await mapping.revoke({ actorId: actor.id, sectorId: sector.id, version: 1 })
    assert.equal(await worker().process(pending.envelope), 'SUSPENDED')
    assert.equal((await m.ScheduleOutbox.findByPk(pending.out.message_event_id)).status, 'SUSPENDED')
    assert.equal(await new ScheduleGoogleRemotePublisher({ config, env, adapter, connections }).publishBatch(), 0)
    assert.equal(await new ScheduleGoogleSimulatedAdapter().get(calendarId, eventId), null)
    assert.equal((await m.Appointment.findByPk(row.id)).status, 'CONFIRMED')
    // A newly authorized mapping permits a new attempt, but revocation between authorization
    // and HTTP must prevent any network call.
    await mapping.put({ actorId: actor.id, sectorId: sector.id, calendarId, version: 2 })
    const beforeSend = await makeIntent(6)
    const callsBefore = counts.insert + counts.update + counts.delete
    assert.equal(await worker({ afterAuthorization: async () => {
      await mapping.revoke({ actorId: actor.id, sectorId: sector.id, version: 3 })
    } }).process(beforeSend.envelope), 'REVOKED')
    assert.equal(counts.insert + counts.update + counts.delete, callsBefore)
    assert.equal((await m.ScheduleDeliveryReceipt.count({ where: { message_event_id: beforeSend.out.message_event_id } })), 0)
    await mapping.put({ actorId: actor.id, sectorId: sector.id, calendarId, version: 4 })
    const duringSend = await makeIntent(7)
    assert.equal(await worker({ afterEffect: async () => {
      await mapping.revoke({ actorId: actor.id, sectorId: sector.id, version: 5 })
    } }).process(duringSend.envelope), 'REPAIR_NEEDED')
    assert.equal((await m.ScheduleDeliveryReceipt.count({ where: { message_event_id: duringSend.out.message_event_id } })), 0)
    assert.equal((await m.CalendarOperation.findByPk(duringSend.op.id)).state, 'REPAIR_NEEDED')
    assert.equal(await worker().process(duringSend.envelope), 'REPAIR_NEEDED')
    await mapping.put({ actorId: actor.id, sectorId: sector.id, calendarId, version: 6 })
    const rateLimited = await makeIntent(8)
    fake.failGet = 429
    assert.equal(await worker().process(rateLimited.envelope), 'REPAIR_NEEDED')
    assert.equal((await m.CalendarOperation.findByPk(rateLimited.op.id)).state, 'UNCERTAIN')
    assert.equal((await m.CalendarOperation.findByPk(rateLimited.op.id)).last_error_code, 'GOOGLE_RATE_LIMIT')
    fake.failGet = null
    // A restarted worker verifies the stable ID before applying again; no new remote identity.
    assert.equal(await worker().process(rateLimited.envelope), 'SYNCED')
    assert.equal((await m.CalendarOperation.findByPk(rateLimited.op.id)).state, 'SYNCED')
    const authDenied = await makeIntent(9)
    fake.failGet = 403
    assert.equal(await worker().process(authDenied.envelope), 'REPAIR_NEEDED')
    assert.equal((await m.CalendarOperation.findByPk(authDenied.op.id)).state, 'REPAIR_NEEDED')
    assert.equal((await m.CalendarOperation.findByPk(authDenied.op.id)).last_error_code, 'GOOGLE_ACCESS_DENIED')
    fake.failGet = null
    assert.equal((await m.Appointment.findByPk(row.id)).status, 'CONFIRMED')
    const serverDown = await makeIntent(10)
    fake.failGet = 503
    assert.equal(await worker().process(serverDown.envelope), 'REPAIR_NEEDED')
    assert.equal((await m.CalendarOperation.findByPk(serverDown.op.id)).last_error_code, 'GOOGLE_UNAVAILABLE')
    fake.failGet = null
    assert.equal(await worker().process(serverDown.envelope), 'SYNCED')
    const conflict = await makeIntent(11)
    events.delete(`${calendarId}:${eventId}`)
    fake.failInsert = 409
    assert.equal(await worker().process(conflict.envelope), 'REPAIR_NEEDED')
    assert.equal((await m.CalendarOperation.findByPk(conflict.op.id)).last_error_code, 'GOOGLE_EVENT_CONFLICT')
    assert.equal(await m.ScheduleDeliveryReceipt.count({ where: { message_event_id: conflict.out.message_event_id } }), 0)
    fake.failInsert = null
    assert.equal((await m.Appointment.findByPk(row.id)).status, 'CONFIRMED')
    const concurrent = await makeIntent(12)
    let release, entered
    const gate = new Promise(resolve => { release = resolve })
    const held = new Promise(resolve => { entered = resolve })
    const firstProcess = worker({ afterAuthorization: async () => { entered(); await gate } }).process(concurrent.envelope)
    try {
      await held
      assert.equal(await worker().process(concurrent.envelope), 'BUSY')
    } finally { release() }
    assert.equal(await firstProcess, 'SYNCED')
    const callsAfter = counts.insert + counts.update + counts.delete
    assert.equal(await worker().process(concurrent.envelope), 'DUPLICATE')
    assert.equal(counts.insert + counts.update + counts.delete, callsAfter)
    const receiptLost = await makeIntent(13)
    assert.equal(await worker({ afterVerification: () => { throw new Error('receipt unavailable') } })
      .process(receiptLost.envelope), 'REPAIR_NEEDED')
    assert.equal(await m.ScheduleDeliveryReceipt.count({ where: { message_event_id: receiptLost.out.message_event_id } }), 0)
    const writesBeforeRecovery = counts.insert + counts.update + counts.delete
    assert.equal(await worker().process(receiptLost.envelope), 'SYNCED')
    assert.equal(counts.insert + counts.update + counts.delete, writesBeforeRecovery)
    const unauthorized = await makeIntent(14)
    fake.failGet = 401
    assert.equal(await worker().process(unauthorized.envelope), 'REPAIR_NEEDED')
    assert.equal((await m.CalendarOperation.findByPk(unauthorized.op.id)).last_error_code, 'GOOGLE_AUTH_REQUIRED')
    assert.equal((await m.CalendarOperation.findByPk(unauthorized.op.id)).state, 'REPAIR_NEEDED')
    assert.equal(await m.ScheduleDeliveryReceipt.count({ where: { message_event_id: unauthorized.out.message_event_id } }), 0)
    fake.failGet = null
    const writesBeforeAckReplay = counts.insert + counts.update + counts.delete
    const ackLost = worker({ afterReceipt: () => { throw new Error('lost ACK') } })
    const channel = { connection: { stream: {} }, nack: () => {}, ack: () => assert.fail('ACK lost') }
    assert.equal(await ackLost.handle(channel, { content: Buffer.from(JSON.stringify(concurrent.envelope)),
      properties: { messageId: concurrent.out.message_event_id } }), 'RETRY')
    assert.equal(await worker().process(concurrent.envelope), 'DUPLICATE')
    assert.equal(counts.insert + counts.update + counts.delete, writesBeforeAckReplay)
  } finally { await connections.close() }
})