import test from 'node:test'
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'

test('GOOGLE simulation uses isolated broker and SQL receipts; recovers effects, duplicates and shutdown', {
  skip: process.env.RUN_POSTGRES_SCHEDULE_DELIVERY !== '1',
}, async () => {
  assert.equal(process.env.DB_DATABASE, 'feature006_test')
  assert.equal(process.env.DB_PORT, '5433')
  const { default: Database } = await import('../../../src/database/index.js')
  const { createCqrsConnections } = await import('../../../src/config/cqrs.js')
  const { captureCalendarOperation } = await import('../../../src/app/services/ScheduleCalendarOperationService.js')
  const { scheduleSectorCalendarMappingService: mapping } = await import('../../../src/app/services/ScheduleSectorCalendarMappingService.js')
  const { ScheduleGooglePublisher, ScheduleGoogleWorker } = await import('../../../src/app/services/ScheduleGoogleDeliveryService.js')
  const { ScheduleGoogleSimulatedAdapter } = await import('../../../src/app/services/ScheduleGoogleSimulatedAdapter.js')
  const { ScheduleCalendarPublisher, ScheduleCalendarWorker, GOOGLE_SCHEDULE_QUEUE } =
    await import('../../../src/app/services/ScheduleCalendarDeliveryService.js')
  const { ScheduleLocalCalendarAdapter } = await import('../../../src/app/services/ScheduleLocalCalendarAdapter.js')
  const { runGoogleSimulation, googleSimulationConfig } =
    await import('../../../src/app/services/ScheduleGoogleSimulationWorker.js')
  const db = Database.connection
  const m = Database.models
  const id = randomUUID()
  const calendarId = `google-sim-${id}@example.test`
  const sector = await m.Sector.create({ code: `G${id.slice(0, 8)}`, name: `Sim ${id}` })
  const actor = await m.User.create({ name: `Sim ${id}`, email: `${id}@example.test`,
    password: `test-${id}`, role: 'admin' })
  const client = await m.Client.create({ name: `Sim client ${id}`, email: `client-${id}@example.test`,
    phone: '123', cep: '00000', rua: 'Rua', number_house: '1', bairro: 'Centro', cidade: 'SP', uf: 'SP' })
  const create = () => db.transaction(async transaction => {
    const row = await m.Appointment.create({ sector_id: sector.id, client_id: client.id,
      type: 'VISIT', status: 'CONFIRMED', starts_at: new Date(Date.now() + 86400000),
      ends_at: new Date(Date.now() + 90000000), address_snapshot: { street: 'captured' },
      address_source: 'DIRECT', creator_user_id: actor.id, version: 1 }, { transaction })
    await captureCalendarOperation(row, actor.id, 'CREATE', transaction)
    return row
  })
  await mapping.put({ actorId: actor.id, sectorId: sector.id, calendarId, version: 0 })
  const originalFlag = process.env.SCHEDULE_GOOGLE_PREPARE_FUTURE
  let row
  try { process.env.SCHEDULE_GOOGLE_PREPARE_FUTURE = '1'; row = await create() }
  finally {
    if (originalFlag === undefined) delete process.env.SCHEDULE_GOOGLE_PREPARE_FUTURE
    else process.env.SCHEDULE_GOOGLE_PREPARE_FUTURE = originalFlag
  }
  const op = await m.CalendarOperation.findOne({ where: { appointment_id: row.id } })
  const out = await m.ScheduleOutbox.findOne({ where: { operation_id: op.id } })
  const envelope = { provider: 'GOOGLE', messageEventId: out.message_event_id, operationId: op.id }
  const connections = createCqrsConnections()
  const adapter = new ScheduleGoogleSimulatedAdapter()
  const publisher = new ScheduleGooglePublisher({ connections })
  const makeWorker = options => new ScheduleGoogleWorker({ connections, adapter, ...options })
  const wait = async predicate => {
    for (let i = 0; i < 100; i++) {
      if (await predicate()) return
      await new Promise(resolve => setTimeout(resolve, 100))
    }
    assert.fail('simulation timed out')
  }
  const silent = { info: () => {}, warn: () => {} }
  let worker
  try {
    await assert.rejects(() => makeWorker().process({ ...envelope, provider: 'LOCAL' }), /INVALID_GOOGLE_ENVELOPE/)
    await assert.rejects(() => new ScheduleCalendarWorker({ connections, adapter: new ScheduleLocalCalendarAdapter() })
      .process(envelope), /INVALID_ENVELOPE/)
    const badBroker = { getRabbitConnection: async () => { throw new Error('BROKER_DOWN') } }
    await assert.rejects(() => new ScheduleGooglePublisher({ connections: badBroker }).publishBatch(), /BROKER_DOWN/)
    assert.equal((await m.ScheduleOutbox.findByPk(out.message_event_id)).status, 'PENDING')
    const failAfterEffect = makeWorker({ afterEffect: () => { throw new Error('lost simulation receipt') } })
    await assert.rejects(() => failAfterEffect.process(envelope), /lost simulation receipt/)
    assert.equal(await m.ScheduleDeliveryReceipt.count({ where: { message_event_id: out.message_event_id } }), 0)
    assert.deepEqual(await new ScheduleGoogleSimulatedAdapter().get(calendarId, op.rendered_payload.eventId), op.rendered_payload)
    assert.equal((await m.CalendarOperation.findByPk(op.id)).state, 'REPAIR_NEEDED')
    assert.equal((await m.CalendarOperation.findByPk(op.id)).last_error_code, 'UNCERTAIN_SIMULATED_EFFECT')
    assert.equal(await makeWorker().process(envelope), 'REPAIR_NEEDED')
    assert.equal(await m.ScheduleAudit.count({ where: {
      action: 'SCHEDULE_GOOGLE_SIMULATION_REPAIR_NEEDED', actor_user_id: actor.id } }), 1)
    const { reconcileUncertainGoogleSimulation } = await import('../../../src/app/services/ScheduleGoogleAuthorizationService.js')
    await adapter.apply({ ...op.rendered_payload, title: 'divergent external effect' })
    await assert.rejects(() => reconcileUncertainGoogleSimulation({ actorId: actor.id, operationId: op.id }),
      /googleEffectUncertain/)
    assert.equal((await m.ScheduleOutbox.findByPk(out.message_event_id)).status, 'REPAIR_NEEDED')
    assert.equal(await m.ScheduleDeliveryReceipt.count({ where: { message_event_id: out.message_event_id } }), 0)
    await adapter.apply(op.rendered_payload)
    assert.equal((await reconcileUncertainGoogleSimulation({ actorId: actor.id, operationId: op.id })).state, 'SIMULATED')
    const [first, second] = await Promise.all([makeWorker().process(envelope), makeWorker().process(envelope)])
    assert.deepEqual([first, second].sort(), ['DUPLICATE', 'DUPLICATE'])
    assert.equal((await m.CalendarLink.findByPk(row.id)).sync_state, 'SIMULATED')
    assert.equal((await m.ScheduleDeliveryReceipt.findOne({ where: { message_event_id: out.message_event_id } })).provider, 'GOOGLE')
    assert.equal(await new ScheduleCalendarPublisher({ connections }).publishBatch() >= 0, true)
    await db.transaction(async transaction => {
      await row.update({ version: 2, address_snapshot: { street: 'new immutable snapshot' } }, { transaction })
      await captureCalendarOperation(row, actor.id, 'UPDATE', transaction)
    })
    const op2 = await m.CalendarOperation.findOne({ where: { appointment_id: row.id, appointment_version: 2 } })
    const out2 = await m.ScheduleOutbox.findOne({ where: { operation_id: op2.id } })
    assert.notEqual(op2.rendered_payload.description, op.rendered_payload.description)
    const changed = await mapping.put({ actorId: actor.id, sectorId: sector.id,
      calendarId: `new-${id}@example.test`, version: 1 })
    await mapping.revoke({ actorId: actor.id, sectorId: sector.id, version: changed.version })
    assert.equal((await m.CalendarLink.findByPk(row.id)).calendar_id, calendarId)
    assert.equal((await m.CalendarOperation.findByPk(op2.id)).state, 'SUSPENDED')
    assert.equal((await m.ScheduleOutbox.findByPk(out2.message_event_id)).status, 'SUSPENDED')
    assert.equal(await publisher.publishBatch() >= 0, true)
    assert.equal(await makeWorker().process({ provider: 'GOOGLE', messageEventId: out2.message_event_id,
      operationId: op2.id }), 'SUSPENDED')
    assert.deepEqual(await new ScheduleGoogleSimulatedAdapter().get(calendarId, op.rendered_payload.eventId), op.rendered_payload)
    const { resumeGoogleIntent } = await import('../../../src/app/services/ScheduleGoogleAuthorizationService.js')
    const decisionId = (await m.CalendarOperation.findByPk(op2.id)).suspension_decision_id
    await assert.rejects(() => resumeGoogleIntent({ actorId: actor.id, operationId: op2.id, decisionId }),
      /googleDestinationRevoked/)
    const reenabled = await mapping.put({ actorId: actor.id, sectorId: sector.id, calendarId, version: 3 })
    assert.equal(reenabled.version, 4)
    assert.equal((await resumeGoogleIntent({ actorId: actor.id, operationId: op2.id, decisionId })).state, 'PENDING')
    const resumeAuditCount = await m.ScheduleAudit.count({ where: {
      action: 'SCHEDULE_GOOGLE_INTENT_RESUMED', actor_user_id: actor.id } })
    assert.equal((await resumeGoogleIntent({ actorId: actor.id, operationId: op2.id, decisionId })).state, 'PENDING')
    assert.equal(await m.ScheduleAudit.count({ where: {
      action: 'SCHEDULE_GOOGLE_INTENT_RESUMED', actor_user_id: actor.id } }), resumeAuditCount)
    await assert.rejects(() => resumeGoogleIntent({ actorId: actor.id, operationId: op2.id,
      decisionId: randomUUID() }), /suspensionDecisionMismatch/)
    assert.equal(await publisher.publishBatch() >= 1, true)
    let failAckOnce = true
    worker = makeWorker({ logger: silent, afterReceipt: () => {
      if (failAckOnce) { failAckOnce = false; throw new Error('lost ACK') }
    } })
    await worker.start()
    await wait(async () => (await m.ScheduleDeliveryReceipt.count({ where: { message_event_id: out2.message_event_id } })) === 1)
    assert.equal((await m.CalendarOperation.findByPk(op2.id)).state, 'SIMULATED')
    assert.equal((await m.ScheduleOutbox.findByPk(out2.message_event_id)).provider, 'GOOGLE')
    await worker.stop(); worker = null
    assert.equal(await makeWorker().process({ provider: 'GOOGLE', messageEventId: out2.message_event_id,
      operationId: op2.id }), 'DUPLICATE')
    assert.deepEqual(await new ScheduleGoogleSimulatedAdapter().get(calendarId, op2.rendered_payload.eventId), op2.rendered_payload)
    assert.equal((await m.Appointment.findByPk(row.id)).status, 'CONFIRMED')
    const channel = await (await connections.getRabbitConnection()).createChannel()
    try { assert.ok(await channel.checkQueue(GOOGLE_SCHEDULE_QUEUE)) }
    finally { await channel.close() }
    const controller = new AbortController()
    const instances = []
    let ready = 0
    const config = googleSimulationConfig({ NODE_ENV: 'test', SCHEDULE_DELIVERY_MODE: 'google-simulated',
      SCHEDULE_GOOGLE_SIMULATION_APPROVED: '1', DB_DATABASE: 'feature006_test',
      DB_HOST: '127.0.0.1', DB_PORT: '5433', RABBITMQ_URL: process.env.RABBITMQ_URL })
    const supervised = runGoogleSimulation({ config, signal: controller.signal, adapter, intervalMs: 100,
      connectionsFactory: () => {
        const instance = createCqrsConnections({ config })
        instances.push(instance)
        return instance
      }, logger: { info: line => { if (JSON.parse(line).event === 'schedule.google.simulation.ready') ready++ },
        warn: () => {} } })
    try {
      await wait(() => ready >= 1)
      await (await instances[0].getRabbitConnection()).close()
      await wait(() => ready >= 2)
      assert.ok(instances.length >= 2)
    } finally { controller.abort(); await supervised }
  } finally { await worker?.stop(); await connections.close() }
})