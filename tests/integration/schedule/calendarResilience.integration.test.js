import test from 'node:test'
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'

test('local delivery survives concurrent workers, lost confirm, restart and graceful shutdown', {
  skip: process.env.RUN_POSTGRES_SCHEDULE_DELIVERY !== '1',
}, async () => {
  assert.equal(process.env.DB_DATABASE, 'feature006_test')
  assert.equal(process.env.DB_PORT, '5433')
  const { default: db } = await import('../../../src/database/index.js')
  const { createCqrsConnections } = await import('../../../src/config/cqrs.js')
  const { ScheduleCalendarPublisher, ScheduleCalendarWorker } =
    await import('../../../src/app/services/ScheduleCalendarDeliveryService.js')
  const { ScheduleLocalCalendarAdapter } = await import('../../../src/app/services/ScheduleLocalCalendarAdapter.js')
  const { captureCalendarOperation } = await import('../../../src/app/services/ScheduleCalendarOperationService.js')
  const { runScheduleWorker, scheduleWorkerConfig } = await import('../../../src/app/services/ScheduleCalendarWorker.js')
  const m = db.models
  const id = randomUUID()
  const sector = await m.Sector.create({ code: `R${id.slice(0, 8)}`, name: id })
  const actor = await m.User.create({ name: `Resilience ${id}`, email: `${id}@example.test`, password: `test-${id}` })
  const client = await m.Client.create({ name: `Resilience client ${id}`, email: `client-${id}@example.test`,
    phone: '123', cep: '00000', rua: 'Rua', number_house: '1', bairro: 'Centro', cidade: 'SP', uf: 'SP' })
  const row = await db.connection.transaction(async transaction => {
    const appointment = await m.Appointment.create({ sector_id: sector.id, client_id: client.id,
      type: 'VISIT', status: 'CONFIRMED', starts_at: new Date(Date.now() + 86400000),
      ends_at: new Date(Date.now() + 90000000), address_snapshot: { street: 'Rua' },
      address_source: 'DIRECT', creator_user_id: actor.id, version: 1 }, { transaction })
    await captureCalendarOperation(appointment, actor.id, 'CREATE', transaction)
    return appointment
  })
  const op = await m.CalendarOperation.findOne({ where: { appointment_id: row.id } })
  const outbox = await m.ScheduleOutbox.findOne({ where: { operation_id: op.id } })
  const envelope = { messageEventId: outbox.message_event_id, operationId: op.id }
  const wait = async predicate => {
    for (let i = 0; i < 100; i++) {
      if (await predicate()) return
      await new Promise(resolve => setTimeout(resolve, 100))
    }
    assert.fail('recovery timed out')
  }
  const connections = createCqrsConnections()
  const adapter = new ScheduleLocalCalendarAdapter()
  const a = new ScheduleCalendarWorker({ connections, adapter })
  const b = new ScheduleCalendarWorker({ connections, adapter })
  let channel
  try {
    // Two workers can race on one intent; SQL advisory lock and receipt are the fence.
    const outcomes = await Promise.all([a.process(envelope), b.process(envelope)])
    assert.deepEqual(outcomes.sort(), ['DUPLICATE', 'SYNCED'])
    assert.equal(await m.ScheduleDeliveryReceipt.count({ where: { message_event_id: outbox.message_event_id } }), 1)
    assert.deepEqual(await new ScheduleLocalCalendarAdapter().get(op.rendered_payload.calendarId,
      op.rendered_payload.eventId), op.rendered_payload) // new adapter instance, same durable effect
    // Broker confirm lost before SQL mark; stale claim reuses the same message ID.
    await m.ScheduleOutbox.update({ status: 'LEASED', locked_by: randomUUID(),
      locked_until: new Date(Date.now() - 1000) }, { where: { message_event_id: outbox.message_event_id } })
    assert.equal(await new ScheduleCalendarPublisher({ connections }).publishBatch(), 0)
    assert.equal(await m.ScheduleDeliveryReceipt.count({ where: { message_event_id: outbox.message_event_id } }), 1)

    // New intent: broker already confirmed, but no consumer receipt after a crash.
    await db.connection.transaction(async transaction => {
      await row.update({ version: 2 }, { transaction })
      await captureCalendarOperation(row, actor.id, 'UPDATE', transaction)
    })
    const op2 = await m.CalendarOperation.findOne({ where: { appointment_id: row.id, appointment_version: 2 } })
    const out2 = await m.ScheduleOutbox.findOne({ where: { operation_id: op2.id } })
    const publisher = new ScheduleCalendarPublisher({ connections })
    await publisher.publishBatch()
    assert.equal((await m.ScheduleOutbox.findByPk(out2.message_event_id)).status, 'PUBLISHED')
    // Advance only this isolated test row, not the broker or any other environment.
    await m.ScheduleOutbox.update({ available_at: new Date(Date.now() - 31000) },
      { where: { message_event_id: out2.message_event_id } })
    assert.equal(await publisher.publishBatch(), 1)
    const publisherConnections = await connections.getRabbitConnection()
    channel = await publisherConnections.createChannel()
    // Receive but close without ACK: quorum queue redelivers after worker restart.
    const delivery = await channel.get('alves.schedule.delivery.local.v1', { noAck: false })
    assert.ok(delivery)
    await channel.close(); channel = null
    const controller = new AbortController()
    const supervised = runScheduleWorker({ signal: controller.signal, config: scheduleWorkerConfig({
      NODE_ENV: 'test', SCHEDULE_DELIVERY_MODE: 'local', RABBITMQ_URL: process.env.RABBITMQ_URL,
    }), intervalMs: 100 })
    try {
      await wait(async () => (await m.ScheduleDeliveryReceipt.count({ where: { operation_id: op2.id } })) === 1)
    } finally { controller.abort(); await supervised }
    assert.equal((await m.CalendarLink.findByPk(row.id)).last_confirmed_operation_id, op2.id)
    assert.equal(await m.ScheduleDeliveryReceipt.count({ where: { operation_id: op2.id } }), 1)
    assert.deepEqual(await adapter.get(op2.rendered_payload.calendarId, op2.rendered_payload.eventId), op2.rendered_payload)
    assert.equal((await m.Appointment.findByPk(row.id)).status, 'CONFIRMED')
    // A live worker must finish its in-flight SQL receipt/ACK before shutdown resolves.
    await db.connection.transaction(async transaction => {
      await row.update({ version: 3, address_snapshot: { street: 'Rua alterada' } }, { transaction })
      await captureCalendarOperation(row, actor.id, 'UPDATE', transaction)
    })
    const op3 = await m.CalendarOperation.findOne({ where: { appointment_id: row.id, appointment_version: 3 } })
    const out3 = await m.ScheduleOutbox.findOne({ where: { operation_id: op3.id } })
    let reachedEffect
    const effectStarted = new Promise(resolve => { reachedEffect = resolve })
    let releaseEffect
    const continueEffect = new Promise(resolve => { releaseEffect = resolve })
    const paused = new ScheduleCalendarWorker({ connections, adapter,
      afterEffect: async () => { reachedEffect(); await continueEffect } })
    try {
      await paused.start()
      await publisher.publishBatch()
      await effectStarted
      let finished = false
      const shutdown = paused.stop().then(() => { finished = true })
      await new Promise(resolve => setTimeout(resolve, 100))
      assert.equal(finished, false)
      assert.equal(await m.ScheduleDeliveryReceipt.count({ where: { message_event_id: out3.message_event_id } }), 0)
      releaseEffect()
      await shutdown
      assert.equal(await m.ScheduleDeliveryReceipt.count({ where: { message_event_id: out3.message_event_id } }), 1)
    } finally { releaseEffect(); await paused.stop() }
    // Temporary broker outage before claim: no loss of SQL intent, next cycle resumes.
    await db.connection.transaction(async transaction => {
      await row.update({ version: 4, address_snapshot: { street: 'Rua retomada' } }, { transaction })
      await captureCalendarOperation(row, actor.id, 'UPDATE', transaction)
    })
    const op4 = await m.CalendarOperation.findOne({ where: { appointment_id: row.id, appointment_version: 4 } })
    const out4 = await m.ScheduleOutbox.findOne({ where: { operation_id: op4.id } })
    const failingConnections = { getRabbitConnection: async () => { throw new Error('BROKER_DOWN') } }
    await assert.rejects(() => new ScheduleCalendarPublisher({ connections: failingConnections }).publishBatch(), /BROKER_DOWN/)
    assert.equal((await m.ScheduleOutbox.findByPk(out4.message_event_id)).status, 'PENDING')
    await publisher.publishBatch()
    const resumed = new ScheduleCalendarWorker({ connections, adapter })
    try {
      await resumed.start()
      await wait(async () => (await m.ScheduleDeliveryReceipt.count({ where: { operation_id: op4.id } })) === 1)
      assert.equal((await m.CalendarLink.findByPk(row.id)).last_confirmed_operation_id, op4.id)
    } finally { await resumed.stop() }
    // The simulated remote effect survives process restart while its SQL receipt rolls back.
    await db.connection.transaction(async transaction => {
      await row.update({ version: 5, address_snapshot: { street: 'Rua sem recibo' } }, { transaction })
      await captureCalendarOperation(row, actor.id, 'UPDATE', transaction)
    })
    const op5 = await m.CalendarOperation.findOne({ where: { appointment_id: row.id, appointment_version: 5 } })
    const out5 = await m.ScheduleOutbox.findOne({ where: { operation_id: op5.id } })
    const lostReceipt = new ScheduleCalendarWorker({ connections, adapter,
      afterEffect: () => { throw new Error('effect committed, receipt lost') } })
    const fifth = { messageEventId: out5.message_event_id, operationId: op5.id }
    await assert.rejects(() => lostReceipt.process(fifth), /receipt lost/)
    assert.equal(await m.ScheduleDeliveryReceipt.count({ where: { message_event_id: out5.message_event_id } }), 0)
    assert.deepEqual(await new ScheduleLocalCalendarAdapter().get(op5.rendered_payload.calendarId,
      op5.rendered_payload.eventId), op5.rendered_payload)
    const recovered = new ScheduleCalendarWorker({ connections, adapter: new ScheduleLocalCalendarAdapter(),
      afterEffect: () => { throw new Error('must not repeat remote effect') } })
    assert.equal(await recovered.process(fifth), 'SYNCED')
    assert.equal(await m.ScheduleDeliveryReceipt.count({ where: { message_event_id: out5.message_event_id } }), 1)
    // Drop the real broker connection: supervisor creates a fresh connection and resumes.
    const reconnectController = new AbortController()
    const instances = []
    let readyCount = 0
    const supervisedReconnect = runScheduleWorker({ signal: reconnectController.signal,
      config: scheduleWorkerConfig({ NODE_ENV: 'test', SCHEDULE_DELIVERY_MODE: 'local',
        RABBITMQ_URL: process.env.RABBITMQ_URL }), intervalMs: 100,
      connectionsFactory: () => {
        const instance = createCqrsConnections()
        instances.push(instance)
        return instance
      },
      logger: { info: line => { if (JSON.parse(line).event === 'schedule.worker.ready') readyCount++ },
        warn: () => {} },
    })
    try {
      await wait(() => readyCount >= 1)
      await (await instances[0].getRabbitConnection()).close()
      await wait(() => readyCount >= 2)
      assert.ok(instances.length >= 2)
    } finally { reconnectController.abort(); await supervisedReconnect }
  } finally { await channel?.close().catch(() => {}); await connections.close() }
})