import test from 'node:test'
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'

test('T044/T046: isolated remote retry and confirmed-event reconciliation', {
  skip: process.env.SCHEDULE_REMOTE_EPHEMERAL_APPROVED !== '1',
}, async () => {
  assert.equal(process.env.NODE_ENV, 'test')
  assert.equal(process.env.DB_HOST, '127.0.0.1')
  assert.equal(process.env.DB_PORT, '55444')
  assert.equal(process.env.DB_DATABASE, 'feature006_t044_t046_ephemeral')
  assert.equal(new URL(process.env.RABBITMQ_URL).host, '127.0.0.1:55673')
  const { default: database } = await import('../../../src/database/index.js')
  const { createCqrsConnections } = await import('../../../src/config/cqrs.js')
  const { ScheduleGoogleCalendarAdapter } = await import('../../../src/app/services/ScheduleGoogleCalendarAdapter.js')
  const { ScheduleGoogleRemoteFakeClient } = await import('../../../src/app/services/ScheduleGoogleRemoteFakeClient.js')
  const { ScheduleGoogleRemotePublisher, ScheduleGoogleRemoteWorker, remoteTestConfig } =
    await import('../../../src/app/services/ScheduleGoogleRemoteDeliveryService.js')
  const { createScheduleCalendarReconciliationService } =
    await import('../../../src/app/services/ScheduleCalendarReconciliationService.js')
  const { scheduleSectorCalendarMappingService: mapping } =
    await import('../../../src/app/services/ScheduleSectorCalendarMappingService.js')
  const id = randomUUID(), calendarId = `t046-${id}@example.test`
  const env = { ...process.env, SCHEDULE_GOOGLE_ALLOWED_CALENDARS: calendarId }
  const config = remoteTestConfig(env)
  const fake = new ScheduleGoogleRemoteFakeClient()
  let refuseUpdate = false
  const originalUpdate = fake.events.update
  const fakeEvents = { ...fake.events, update: async input => {
    if (refuseUpdate) throw Object.assign(new Error('unavailable'), { code: 503 })
    return originalUpdate(input)
  } }
  const adapter = new ScheduleGoogleCalendarAdapter({ events: fakeEvents, calendars: fake.calendars,
    allowedCalendarIds: [calendarId] })
  // The test gate requires the exact explicitly injected fake; keep its event
  // identity while wrapping only the update method for the failure scenario.
  Object.defineProperty(fake, 'events', { value: fakeEvents })
  adapter.remoteTestClient = fake
  const connections = createCqrsConnections()
  let channel, scope, restarted
  try {
    const m = database.models
    const sector = await m.Sector.create({ code: `R${id.slice(0, 8)}`, name: id })
    const actor = await m.User.create({ name: id, email: `${id}@example.test`, password: id, role: 'admin' })
    const client = await m.Client.create({ name: id, email: `client-${id}@example.test`, phone: '123',
      cep: '00000', rua: 'Rua', number_house: '1', bairro: 'Centro', cidade: 'SP', uf: 'SP' })
    await mapping.put({ actorId: actor.id, sectorId: sector.id, calendarId, version: 0 })
    const row = await m.Appointment.create({ sector_id: sector.id, client_id: client.id,
      type: 'VISIT', status: 'CONFIRMED', starts_at: new Date(Date.now() + 86400000),
      ends_at: new Date(Date.now() + 90000000), address_snapshot: { street: 'Rua' },
      address_source: 'DIRECT', creator_user_id: actor.id, version: 1 })
    const eventId = randomUUID().replaceAll('-', '')
    await m.CalendarLink.create({ appointment_id: row.id, sector_id: sector.id,
      calendar_id: calendarId, google_event_id: eventId, provider: 'GOOGLE', sync_state: 'PENDING' })
    const payload = { title: 'Visit', description: 'Address', colorId: '1',
      startsAt: row.starts_at.toISOString(), endsAt: row.ends_at.toISOString(),
      status: 'CONFIRMED', calendarId, eventId }
    const op = await m.CalendarOperation.create({ appointment_id: row.id, provider: 'GOOGLE',
      delivery_mode: 'GOOGLE_REMOTE', appointment_version: 1, action: 'CREATE', actor_user_id: actor.id,
      state: 'PENDING', rendered_payload: payload })
    const out = await m.ScheduleOutbox.create({ message_event_id: randomUUID(), operation_id: op.id,
      provider: 'GOOGLE', delivery_mode: 'GOOGLE_REMOTE', status: 'PENDING', available_at: new Date() })
    const envelope = { provider: 'GOOGLE', deliveryMode: 'GOOGLE_REMOTE', operationId: op.id,
      messageEventId: out.message_event_id }
    const publisher = new ScheduleGoogleRemotePublisher({ config, env, adapter, connections,
      testOperationIds: [op.id] })
    scope = publisher.scope
    const preEffect = workerOptions => new ScheduleGoogleRemoteWorker({ config, env, adapter, connections,
      testOperationIds: [op.id], ...workerOptions })
    const crash = preEffect({ afterAuthorization: () => { throw new Error('worker crashed before HTTP') } })
    assert.equal(await crash.process(envelope), 'REPAIR_NEEDED')
    assert.equal(fake.counts.insert, 0)
    assert.equal(await m.ScheduleDeliveryReceipt.count({ where: { operation_id: op.id } }), 0)
    await m.ScheduleOutbox.update({ available_at: new Date(Date.now() - 1000) },
      { where: { message_event_id: out.message_event_id } })
    assert.equal(await publisher.publishBatch(), 1)
    channel = await (await connections.getRabbitConnection()).createChannel()
    const message = await channel.get(scope.queue, { noAck: false })
    assert.ok(message)
    const worker = options => new ScheduleGoogleRemoteWorker({ config, env, adapter, connections,
      testOperationIds: [op.id], ...options })
    fake.failGet = 503
    assert.equal(await worker().handle(channel, message), 'REPAIR_NEEDED')
    assert.equal((await m.CalendarOperation.findByPk(op.id)).state, 'UNCERTAIN')
    assert.equal(await m.ScheduleDeliveryReceipt.count({ where: { operation_id: op.id } }), 0)
    assert.equal((await m.ScheduleOutbox.findByPk(out.message_event_id)).status, 'PENDING')
    assert.equal((await channel.checkQueue(scope.queue)).messageCount, 0)
    await m.ScheduleOutbox.update({ available_at: new Date(Date.now() - 1000) },
      { where: { message_event_id: out.message_event_id } })
    assert.equal(await publisher.publishBatch(), 1, 'SQL backoff republishes an uncertain effect')
    fake.failGet = null
    assert.equal(await worker({ afterEffect: () => { throw new Error('lost response after insert') } })
      .process(envelope), 'REPAIR_NEEDED')
    assert.equal(fake.counts.insert, 1)
    assert.equal(await worker().process(envelope), 'SYNCED')
    assert.equal(await worker().process(envelope), 'DUPLICATE')
    assert.equal(fake.counts.insert, 1)
    const receipt = await m.ScheduleDeliveryReceipt.findOne({ where: { operation_id: op.id } })
    assert.equal(receipt.outcome, 'SYNCED')
    assert.equal((await m.CalendarLink.findByPk(row.id)).last_confirmed_operation_id, op.id)
    // ACK lost after receipt: the channel closes with an unacked message, and
    // another worker sees the receipt rather than repeating the remote effect.
    let lostAckChannel = await (await connections.getRabbitConnection()).createChannel()
    try {
      const duplicate = await lostAckChannel.get(scope.queue, { noAck: false })
      assert.ok(duplicate)
    let receiptBeforeAck = false
    assert.equal(await worker({ afterReceipt: async () => {
      receiptBeforeAck = (await m.ScheduleDeliveryReceipt.count({ where: {
        message_event_id: out.message_event_id, consumer: 'schedule-google-remote-v1', outcome: 'SYNCED',
      } })) === 1
      throw new Error('lost ACK')
    } })
        .handle(lostAckChannel, duplicate), 'RETRY')
    assert.equal(receiptBeforeAck, true, 'SQL receipt was committed before the broker ACK boundary')
    } finally { await lostAckChannel.close().catch(() => {}) }
    assert.equal(await m.ScheduleDeliveryReceipt.count({ where: { operation_id: op.id } }), 1)
    assert.equal(fake.counts.insert, 1)
    const reconcile = createScheduleCalendarReconciliationService()
    const inspect = () => reconcile.inspect({ operationId: op.id, config, adapter, env })
    assert.deepEqual(await inspect(), { state: 'MATCHED' })
    const key = `${calendarId}:${eventId}`
    fake.records.set(key, { ...fake.records.get(key), summary: 'external change' })
    assert.deepEqual(await inspect(), { state: 'REPAIRED' })
    assert.equal(fake.counts.insert, 1)
    assert.equal(fake.counts.update, 1)
    assert.deepEqual(await adapter.get(calendarId, eventId), payload)
    fake.records.delete(key)
    assert.deepEqual(await inspect(), { state: 'REPAIR_NEEDED', code: 'GOOGLE_REMOTE_EVENT_MISSING' })
    assert.equal(fake.counts.insert, 1, 'ambiguous 404 cannot trigger a new insert')
    assert.equal((await m.CalendarLink.findByPk(row.id)).google_event_id, eventId)
    fake.records.set(key, { id: eventId, summary: 'external change', description: payload.description,
      colorId: payload.colorId, start: { dateTime: payload.startsAt }, end: { dateTime: payload.endsAt },
      extendedProperties: { private: { scheduleEventId: eventId, scheduleStatus: 'CONFIRMED' } }, etag: 'etag' })
    assert.deepEqual(await inspect(), { state: 'REPAIRED' })
    // A permanent remote write failure remains visible to the admin; a later
    // explicit inspection can repair the same event without a new link.
    refuseUpdate = true
    fake.records.set(key, { ...fake.records.get(key), summary: 'changed again' })
    assert.equal((await inspect()).state, 'REPAIR_NEEDED')
    assert.equal((await inspect()).code, 'GOOGLE_UNAVAILABLE')
    assert.equal((await m.CalendarLink.findByPk(row.id)).sync_state, 'ERROR')
    refuseUpdate = false
    assert.deepEqual(await inspect(), { state: 'REPAIRED' })
    fake.failGet = 503
    assert.equal((await inspect()).code, 'GOOGLE_UNAVAILABLE')
    assert.equal((await m.CalendarLink.findByPk(row.id)).sync_state, 'ERROR')
    assert.equal((await inspect()).state, 'REPAIR_NEEDED')
    fake.failGet = null
    assert.deepEqual(await inspect(), { state: 'MATCHED' })
    fake.records.set(key, { ...fake.records.get(key), id: 'other' })
    assert.equal((await inspect()).code, 'GOOGLE_AMBIGUOUS_IDENTITY')
    assert.equal(fake.counts.insert, 1)
    assert.equal((await m.Appointment.findByPk(row.id)).version, '1')
    assert.equal((await m.CalendarOperation.findByPk(op.id)).state, 'SYNCED')
    assert.equal((await m.ScheduleDeliveryReceipt.count({ where: { operation_id: op.id } })), 1)
    assert.ok(await m.ScheduleAudit.count({ where: { action: 'SCHEDULE_GOOGLE_DIVERGENCE_ALERT' } }) >= 2)
    // Simulate a publisher crash after broker confirm: a stale PUBLISHED row with
    // a receipt must not publish the same event again after the lease window.
    await out.update({ status: 'PUBLISHED', available_at: new Date(Date.now() - 31000) })
    assert.equal(await publisher.publishBatch(), 0)
    let redeliveryObserved = false
    restarted = worker({ afterReceipt: () => { redeliveryObserved = true } })
    await restarted.start()
    for (let attempt = 0; attempt < 30 && !redeliveryObserved; attempt++)
      await new Promise(resolve => setTimeout(resolve, 100))
    assert.equal(redeliveryObserved, true, 'unacked broker message was redelivered after consumer restart')
    assert.equal(fake.counts.insert, 1, 'broker redelivery is deduplicated after restart')
    assert.equal(await m.ScheduleDeliveryReceipt.count({ where: { operation_id: op.id } }), 1)
    await restarted.stop(); restarted = null
    await row.update({ version: 2 })
    await assert.rejects(inspect, /GOOGLE_RECONCILIATION_DESTINATION_MISMATCH/)
  } finally {
    await restarted?.stop()
    await channel?.close().catch(() => {})
    if (scope) {
      const cleanup = await (await connections.getRabbitConnection()).createChannel()
      try {
        await cleanup.deleteQueue(scope.queue)
        await cleanup.deleteExchange(scope.exchange)
      } finally { await cleanup.close() }
    }
    await connections.close()
    await database.connection.close()
  }
})