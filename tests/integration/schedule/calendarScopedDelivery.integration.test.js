import test from 'node:test'
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'

test('isolated broker: receipt before ACK, redelivery, expired lease and independent intents', {
  skip: process.env.RUN_POSTGRES_SCHEDULE_DELIVERY !== '1',
}, async () => {
  assert.equal(process.env.NODE_ENV, 'test')
  assert.equal(process.env.DB_HOST, '127.0.0.1')
  assert.equal(process.env.DB_PORT, '5433')
  assert.equal(process.env.DB_DATABASE, 'feature006_test')
  assert.equal(process.env.SCHEDULE_DELIVERY_MODE, 'local')
  assert.equal(process.env.SCHEDULE_GOOGLE_REMOTE_ENABLED, '0')
  const { default: db } = await import('../../../src/database/index.js')
  const { createCqrsConnections } = await import('../../../src/config/cqrs.js')
  const { ScheduleCalendarPublisher, ScheduleCalendarWorker, LocalCalendarAdapter } =
    await import('../../../src/app/services/ScheduleCalendarDeliveryService.js')
  const m = db.models
  const connections = createCqrsConnections()
  const unique = randomUUID()
  const adapter = new LocalCalendarAdapter()
  const queues = []
  let channel
  const wait = async fn => {
    for (let i = 0; i < 100; i++) {
      if (await fn()) return
      await new Promise(resolve => setTimeout(resolve, 100))
    }
    assert.fail('isolated delivery timed out')
  }
  try {
    const sector = await m.Sector.create({ code: `Q${unique.slice(0, 8)}`, name: unique })
    const actor = await m.User.create({ name: `Delivery ${unique}`, email: `${unique}@example.test`,
      password: `test-${unique}`, role: 'admin' })
    const client = await m.Client.create({ name: `Delivery ${unique}`, email: `client-${unique}@example.test`,
      phone: '123', cep: '00000', rua: 'Rua', number_house: '1', bairro: 'Centro', cidade: 'SP', uf: 'SP' })
    const makeIntent = () => db.connection.transaction(async transaction => {
      const row = await m.Appointment.create({ sector_id: sector.id, client_id: client.id,
        type: 'VISIT', status: 'CONFIRMED', starts_at: new Date('2026-12-27T10:00:00-03:00'),
        ends_at: new Date('2026-12-27T11:00:00-03:00'), address_snapshot: { street: 'Rua' },
        address_source: 'DIRECT', creator_user_id: actor.id, version: 1 }, { transaction })
      const calendarId = `local:${sector.id}`
      const eventId = randomUUID().replaceAll('-', '')
      await m.CalendarLink.create({ appointment_id: row.id, sector_id: sector.id, calendar_id: calendarId,
        google_event_id: eventId, provider: 'LOCAL', sync_state: 'PENDING' }, { transaction })
      const operation = await m.CalendarOperation.create({ appointment_id: row.id, provider: 'LOCAL',
        delivery_mode: 'LOCAL', appointment_version: 1, action: 'CREATE', actor_user_id: actor.id,
        state: 'PENDING', rendered_payload: { calendarId, eventId, title: 'Isolated',
          description: 'Rua', status: 'CONFIRMED' } }, { transaction })
      const outbox = await m.ScheduleOutbox.create({ message_event_id: randomUUID(), operation_id: operation.id,
        provider: 'LOCAL', delivery_mode: 'LOCAL', status: 'PENDING', attempts: 0,
        available_at: new Date() }, { transaction })
      return { row, operation, outbox, envelope: { provider: 'LOCAL',
        operationId: operation.id, messageEventId: outbox.message_event_id } }
    })
    const a = await makeIntent()
    const b = await makeIntent()
    const first = new ScheduleCalendarPublisher({ connections, testOperationId: a.operation.id })
    const second = new ScheduleCalendarPublisher({ connections, testOperationId: b.operation.id })
    queues.push(first.scope, second.scope)
    const offline = new ScheduleCalendarPublisher({ testOperationId: a.operation.id,
      connections: { getRabbitConnection: async () => { throw new Error('broker unavailable') } } })
    await assert.rejects(() => offline.publishBatch(), /broker unavailable/)
    assert.equal((await m.ScheduleOutbox.findByPk(a.outbox.message_event_id)).status, 'PENDING')
    assert.equal(await first.publishBatch(), 1)
    assert.equal((await m.ScheduleOutbox.findByPk(a.outbox.message_event_id)).status, 'PUBLISHED')
    assert.equal((await m.ScheduleOutbox.findByPk(b.outbox.message_event_id)).status, 'PENDING')
    const failed = new ScheduleCalendarWorker({ connections, adapter, testOperationId: a.operation.id,
      afterEffect: () => { throw new Error('after effect') } })
    await assert.rejects(() => failed.process(a.envelope), /after effect/)
    assert.equal(await m.ScheduleDeliveryReceipt.count({ where: { operation_id: a.operation.id } }), 0)
    assert.equal(adapter.effects, 1)
    const recovered = new ScheduleCalendarWorker({ connections, adapter, testOperationId: a.operation.id })
    assert.equal(await recovered.process(a.envelope), 'SYNCED')
    assert.equal(adapter.effects, 1)
    assert.equal(await recovered.process(a.envelope), 'DUPLICATE')
    // The already committed receipt makes an expired lease ineligible for a second publication.
    await m.ScheduleOutbox.update({ status: 'LEASED', locked_by: randomUUID(),
      locked_until: new Date(Date.now() - 1000) }, { where: { message_event_id: a.outbox.message_event_id } })
    assert.equal(await first.publishBatch(), 0)
    channel = await (await connections.getRabbitConnection()).createChannel()
    const unacked = await channel.get(first.scope.queue, { noAck: false })
    assert.ok(unacked)
    await channel.close(); channel = null // crash before ACK; same durable message is redelivered
    const restarting = new ScheduleCalendarWorker({ connections, adapter, testOperationId: a.operation.id })
    try {
      await restarting.start()
      await wait(async () => (await (await connections.getRabbitConnection()).createChannel().then(async ch => {
        try { return (await ch.checkQueue(first.scope.queue)).messageCount === 0 } finally { await ch.close() }
      })))
      assert.equal(adapter.effects, 1)
    } finally { await restarting.stop() }
    assert.equal(await second.publishBatch(), 1)
    let receiptObservedBeforeAck = false
    const other = new ScheduleCalendarWorker({ connections, adapter, testOperationId: b.operation.id,
      afterReceipt: async () => {
        receiptObservedBeforeAck = (await m.ScheduleDeliveryReceipt.count({
          where: { operation_id: b.operation.id },
        })) === 1
      } })
    let acknowledged = false
    const message = { content: Buffer.from(JSON.stringify(b.envelope)), properties: { messageId: b.outbox.message_event_id } }
    assert.equal(await other.handle({ ack: received => {
      assert.equal(received, message)
      assert.equal(receiptObservedBeforeAck, true)
      acknowledged = true
    } }, message), 'SYNCED')
    assert.equal(acknowledged, true)
    assert.equal(await m.ScheduleDeliveryReceipt.count({ where: { operation_id: b.operation.id } }), 1)
    assert.equal((await m.CalendarLink.findByPk(b.row.id)).sync_state, 'SYNCED')
  } finally {
    await channel?.close().catch(() => {})
    try {
      const cleanup = await (await connections.getRabbitConnection()).createChannel()
      try {
        for (const scope of queues) {
          await cleanup.deleteQueue(scope.queue)
          await cleanup.deleteQueue(`${scope.queue}.retry`)
          await cleanup.deleteExchange(scope.exchange)
          await cleanup.deleteExchange(`${scope.exchange}.retry`)
        }
      } finally { await cleanup.close() }
    } finally { await connections.close(); await db.connection.close() }
  }
})