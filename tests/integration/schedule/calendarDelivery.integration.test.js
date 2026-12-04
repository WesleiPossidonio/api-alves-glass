import test from 'node:test'
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'

test('T043 GOOGLE_REMOTE fake with isolated SQL claims and RabbitMQ delivery', {
  skip: process.env.RUN_POSTGRES_SCHEDULE_DELIVERY !== '1',
}, async () => {
  const env = { NODE_ENV: 'test', SCHEDULE_DELIVERY_MODE: 'google-remote',
    SCHEDULE_GOOGLE_REMOTE_ENABLED: '1', SCHEDULE_GOOGLE_REMOTE_APPROVED: '1',
    DB_DATABASE: 'feature006_test', DB_HOST: '127.0.0.1', DB_PORT: '5433',
    RABBITMQ_URL: process.env.RABBITMQ_URL }
  for (const key of ['NODE_ENV', 'DB_DATABASE', 'DB_HOST', 'DB_PORT', 'RABBITMQ_URL'])
    assert.equal(process.env[key], env[key])
  assert.equal(process.env.SCHEDULE_GOOGLE_SIMULATION_APPROVED, '0')
  assert.equal(process.env.SCHEDULE_GOOGLE_CAMPAIGN_APPROVED, '0')
  assert.equal(new URL(env.RABBITMQ_URL).host, '127.0.0.1:55672')
  const { default: database } = await import('../../../src/database/index.js')
  const { createCqrsConnections } = await import('../../../src/config/cqrs.js')
  const { ScheduleGoogleCalendarAdapter } = await import('../../../src/app/services/ScheduleGoogleCalendarAdapter.js')
  const { ScheduleGoogleRemoteFakeClient } = await import('../../../src/app/services/ScheduleGoogleRemoteFakeClient.js')
  const { ScheduleGoogleRemotePublisher, ScheduleGoogleRemoteWorker, remoteTestConfig } =
    await import('../../../src/app/services/ScheduleGoogleRemoteDeliveryService.js')
  const { scheduleSectorCalendarMappingService: mapping } =
    await import('../../../src/app/services/ScheduleSectorCalendarMappingService.js')
  const m = database.models
  const id = randomUUID(), calendarId = `t043-${id}@example.test`
  env.SCHEDULE_GOOGLE_ALLOWED_CALENDARS = calendarId
  const config = remoteTestConfig(env)
  const fake = new ScheduleGoogleRemoteFakeClient()
  const adapter = new ScheduleGoogleCalendarAdapter({ events: fake.events,
    calendars: fake.calendars, allowedCalendarIds: [calendarId] })
  adapter.remoteTestClient = fake
  const connections = createCqrsConnections()
  let scope, channel, consumer
  try {
    const sector = await m.Sector.create({ code: `F${id.slice(0, 8)}`, name: id })
    const actor = await m.User.create({ name: id, email: `${id}@example.test`, password: id, role: 'admin' })
    const client = await m.Client.create({ name: id, email: `client-${id}@example.test`, phone: '123',
      cep: '00000', rua: 'Rua', number_house: '1', bairro: 'Centro', cidade: 'SP', uf: 'SP' })
    await mapping.put({ actorId: actor.id, sectorId: sector.id, calendarId, version: 0 })
    const makeIntent = async () => database.connection.transaction(async transaction => {
      const row = await m.Appointment.create({ sector_id: sector.id, client_id: client.id,
        type: 'VISIT', status: 'CONFIRMED', starts_at: new Date(Date.now() + 86400000),
        ends_at: new Date(Date.now() + 90000000), address_snapshot: { street: 'Rua' },
        address_source: 'DIRECT', creator_user_id: actor.id, version: 1 }, { transaction })
      const eventId = randomUUID().replaceAll('-', '')
      await m.CalendarLink.create({ appointment_id: row.id, sector_id: sector.id,
        calendar_id: calendarId, google_event_id: eventId, provider: 'GOOGLE', sync_state: 'PENDING' }, { transaction })
      const op = await m.CalendarOperation.create({ appointment_id: row.id, provider: 'GOOGLE',
        delivery_mode: 'GOOGLE_REMOTE', appointment_version: 1, action: 'CREATE', actor_user_id: actor.id,
        state: 'PENDING', rendered_payload: { title: 'T043', description: id, colorId: '1',
          startsAt: row.starts_at.toISOString(), endsAt: row.ends_at.toISOString(),
          status: 'CONFIRMED', calendarId, eventId } }, { transaction })
      const out = await m.ScheduleOutbox.create({ message_event_id: randomUUID(), operation_id: op.id,
        provider: 'GOOGLE', delivery_mode: 'GOOGLE_REMOTE', status: 'PENDING', attempts: 0,
        available_at: new Date() }, { transaction })
      return { op, out, envelope: { provider: 'GOOGLE', deliveryMode: 'GOOGLE_REMOTE',
        operationId: op.id, messageEventId: out.message_event_id } }
    })
    const failed = await makeIntent(), healthy = await makeIntent(), excluded = await makeIntent()
    const ids = [failed.op.id, healthy.op.id]
    const publisher = new ScheduleGoogleRemotePublisher({ config, env, adapter, connections, testOperationIds: ids })
    scope = publisher.scope
    assert.ok(scope.queue.includes(failed.op.id))
    assert.notEqual(scope.queue, 'alves.schedule.delivery.google.remote.v1')
    assert.throws(() => new ScheduleGoogleRemotePublisher({ config, env, adapter,
      testOperationIds: [excluded.op.id, excluded.op.id] }), /GOOGLE_REMOTE_TEST_SCOPE_DENIED/)
    assert.equal(await publisher.publishBatch(), 2)
    assert.equal((await m.ScheduleOutbox.findByPk(excluded.out.message_event_id)).status, 'PENDING')
    channel = await (await connections.getRabbitConnection()).createChannel()
    assert.equal((await channel.checkQueue(scope.queue)).messageCount, 2)
    const worker = options => new ScheduleGoogleRemoteWorker({ config, env, adapter, connections,
      testOperationIds: ids, ...options })
    await assert.rejects(() => worker().process(excluded.envelope), /GOOGLE_REMOTE_TEST_SCOPE_DENIED/)

    // Fake inserts once, then loses its response before SQL receipt; another item is unaffected.
    const effectFailed = worker({ afterEffect: () => { throw new Error('fake timeout after effect') } })
    assert.equal(await effectFailed.process(failed.envelope), 'REPAIR_NEEDED')
    const attempt = await m.ScheduleGoogleRemoteAttempt.findOne({ where: { operation_id: failed.op.id } })
    assert.equal(attempt.state, 'UNCERTAIN')
    assert.equal((await m.CalendarOperation.findByPk(failed.op.id)).state, 'UNCERTAIN')
    assert.equal((await m.ScheduleOutbox.findByPk(failed.out.message_event_id)).status, 'PENDING')
    assert.equal(await m.ScheduleDeliveryReceipt.count({ where: { message_event_id: failed.out.message_event_id } }), 0)
    assert.equal(fake.counts.insert, 1)
    fake.failGet = 503
    assert.equal(await worker().process(healthy.envelope), 'REPAIR_NEEDED')
    assert.equal((await m.CalendarOperation.findByPk(healthy.op.id)).state, 'UNCERTAIN')
    assert.equal((await m.ScheduleOutbox.findByPk(healthy.out.message_event_id)).last_error, 'GOOGLE_UNAVAILABLE')
    assert.equal(await m.ScheduleDeliveryReceipt.count({ where: {
      message_event_id: healthy.out.message_event_id } }), 0)
    assert.equal(fake.counts.insert, 1) // the failed GET did not write an external event
    fake.failGet = null
    assert.equal(await worker().process(healthy.envelope), 'SYNCED')
    assert.equal((await m.ScheduleDeliveryReceipt.findOne({ where: {
      message_event_id: healthy.out.message_event_id } })).consumer, 'schedule-google-remote-v1')

    // Real broker message: receipt is committed before ACK; lost ACK causes safe redelivery.
    let receiptBeforeAck = false
    const recovering = worker({ afterReceipt: async () => {
      receiptBeforeAck = (await m.ScheduleDeliveryReceipt.count({ where: {
        message_event_id: failed.out.message_event_id } })) === 1
      throw new Error('injected lost ACK')
    } })
    const messages = [await channel.get(scope.queue, { noAck: false }),
      await channel.get(scope.queue, { noAck: false })]
    assert.ok(messages.every(Boolean))
    const delivery = messages.find(message => JSON.parse(message.content.toString()).operationId === failed.op.id)
    assert.ok(delivery)
    assert.equal(await recovering.handle(channel, delivery), 'RETRY')
    assert.equal(receiptBeforeAck, true)
    assert.equal((await m.ScheduleDeliveryReceipt.findOne({ where: {
      message_event_id: failed.out.message_event_id } })).outcome, 'SYNCED')
    assert.equal(fake.counts.insert, 2) // one insert for each distinct intent
    await channel.close(); channel = null // unacked broker delivery returns to the isolated queue
    let duplicateSeen = false
    consumer = worker({ afterReceipt: () => { duplicateSeen = true } })
    await consumer.start()
    for (let i = 0; i < 100 && !duplicateSeen; i++) await new Promise(resolve => setTimeout(resolve, 100))
    assert.equal(duplicateSeen, true)
    assert.equal(await consumer.process(failed.envelope), 'DUPLICATE')
    assert.equal(fake.counts.insert, 2)
    assert.equal((await m.ScheduleOutbox.findByPk(excluded.out.message_event_id)).status, 'PENDING')
    assert.equal(await m.ScheduleDeliveryReceipt.count({ where: { message_event_id: excluded.out.message_event_id } }), 0)
  } finally {
    await consumer?.stop()
    await channel?.close().catch(() => {})
    try {
      if (scope) {
        const cleanup = await (await connections.getRabbitConnection()).createChannel()
        try { await cleanup.deleteQueue(scope.queue); await cleanup.deleteExchange(scope.exchange) }
        finally { await cleanup.close() }
      }
    } finally { await connections.close(); await database.connection.close() }
  }
})

test('T043 scoped recovery: lease, backoff, replay, ordering and independent items', {
  skip: process.env.RUN_POSTGRES_SCHEDULE_DELIVERY !== '1',
}, async () => {
  assert.equal(process.env.NODE_ENV, 'test')
  assert.equal(process.env.DB_HOST, '127.0.0.1')
  assert.equal(process.env.DB_PORT, '5433')
  assert.equal(process.env.DB_DATABASE, 'feature006_test')
  assert.equal(process.env.SCHEDULE_DELIVERY_MODE, 'local')
  assert.equal(process.env.SCHEDULE_GOOGLE_REMOTE_ENABLED, '0')
  assert.equal(new URL(process.env.RABBITMQ_URL).port, '55672')
  const { default: database } = await import('../../../src/database/index.js')
  const { createCqrsConnections } = await import('../../../src/config/cqrs.js')
  const { ScheduleCalendarPublisher, ScheduleCalendarWorker, LocalCalendarAdapter } =
    await import('../../../src/app/services/ScheduleCalendarDeliveryService.js')
  const m = database.models
  const id = randomUUID()
  const connections = createCqrsConnections()
  const adapter = new LocalCalendarAdapter() // controlled remote fake; never calls Google
  const scopes = []
  const silent = { info() {}, warn() {} }
  const publisher = operationId => {
    const value = new ScheduleCalendarPublisher({ connections, testOperationId: operationId, logger: silent })
    scopes.push(value.scope)
    return value
  }
  const worker = (operationId, options = {}) => new ScheduleCalendarWorker({
    connections, adapter, testOperationId: operationId, logger: silent, ...options,
  })
  let channel
  try {
    const sector = await m.Sector.create({ code: `T${id.slice(0, 8)}`, name: id })
    const actor = await m.User.create({ name: id, email: `${id}@example.test`, password: id, role: 'admin' })
    const client = await m.Client.create({ name: id, email: `client-${id}@example.test`, phone: '123',
      cep: '00000', rua: 'Rua', number_house: '1', bairro: 'Centro', cidade: 'SP', uf: 'SP' })
    const makeAppointment = () => m.Appointment.create({ sector_id: sector.id, client_id: client.id,
      type: 'VISIT', status: 'CONFIRMED', starts_at: new Date(Date.now() + 86400000),
      ends_at: new Date(Date.now() + 90000000), address_snapshot: { street: 'Rua' },
      address_source: 'DIRECT', creator_user_id: actor.id, version: 1 })
    const makeIntent = (row, version) => database.connection.transaction(async transaction => {
      const calendarId = `local:${sector.id}`
      let link = await m.CalendarLink.findByPk(row.id, { transaction })
      if (!link) link = await m.CalendarLink.create({ appointment_id: row.id, sector_id: sector.id,
        calendar_id: calendarId, google_event_id: randomUUID().replaceAll('-', ''),
        provider: 'LOCAL', sync_state: 'PENDING' }, { transaction })
      const payload = { calendarId, eventId: link.google_event_id, title: `version ${version}`,
        description: 'Rua', status: 'CONFIRMED' }
      const op = await m.CalendarOperation.create({ appointment_id: row.id, provider: 'LOCAL',
        delivery_mode: 'LOCAL', appointment_version: version, action: version === 1 ? 'CREATE' : 'UPDATE',
        actor_user_id: actor.id, state: 'PENDING', rendered_payload: payload }, { transaction })
      const out = await m.ScheduleOutbox.create({ message_event_id: randomUUID(), operation_id: op.id,
        provider: 'LOCAL', delivery_mode: 'LOCAL', status: 'PENDING', attempts: 0,
        available_at: new Date() }, { transaction })
      return { op, out, payload, envelope: { provider: 'LOCAL', operationId: op.id,
        messageEventId: out.message_event_id } }
    })
    const first = await makeIntent(await makeAppointment(), 1)
    const healthy = await makeIntent(await makeAppointment(), 1)
    const firstPublisher = publisher(first.op.id)
    const healthyPublisher = publisher(healthy.op.id)
    channel = await (await connections.getRabbitConnection()).createChannel()

    // Expired unreceipted lease can be reclaimed; a live lease cannot.
    await first.out.update({ status: 'LEASED', locked_by: randomUUID(),
      locked_until: new Date(Date.now() + 60000) })
    assert.equal(await firstPublisher.publishBatch(), 0)
    await first.out.update({ locked_until: new Date(Date.now() - 1000) })
    assert.equal(await firstPublisher.publishBatch(), 1)
    assert.equal((await m.ScheduleOutbox.findByPk(first.out.message_event_id)).attempts, 1)

    // Failure between remote effect and receipt does not erase a different batch item.
    assert.equal(await healthyPublisher.publishBatch(), 1)
    await assert.rejects(() => worker(first.op.id, { afterEffect: () => { throw new Error('lost receipt') } })
      .process(first.envelope), /lost receipt/)
    assert.equal(await m.ScheduleDeliveryReceipt.count({ where: { message_event_id: first.out.message_event_id } }), 0)
    const healthyMessage = { content: Buffer.from(JSON.stringify(healthy.envelope)),
      properties: { messageId: healthy.out.message_event_id } }
    assert.equal(await worker(healthy.op.id).handle({ ack: () => {}, connection: { stream: {} } }, healthyMessage), 'SYNCED')
    assert.equal(await m.ScheduleDeliveryReceipt.count({ where: { message_event_id: healthy.out.message_event_id } }), 1)
    assert.equal(await worker(first.op.id, { afterEffect: () => assert.fail('effect replayed') })
      .process(first.envelope), 'SYNCED')
    assert.equal(adapter.effects, 2)

    // ACK lost after committed receipt: broker redelivers; dedup is by consumer + messageEventId.
    const delivery = await channel.get(firstPublisher.scope.queue, { noAck: false })
    assert.ok(delivery)
    await channel.close(); channel = null
    let duplicateSeen = false
    const replay = worker(first.op.id, { afterReceipt: () => { duplicateSeen = true } })
    const consumer = await replay.start()
    try {
      for (let attempt = 0; attempt < 100 && !duplicateSeen; attempt++) {
        await new Promise(resolve => setTimeout(resolve, 100))
      }
      assert.equal(duplicateSeen, true)
      assert.equal((await consumer.checkQueue(firstPublisher.scope.queue)).messageCount, 0)
      assert.equal(await replay.process(first.envelope), 'DUPLICATE')
      assert.equal(adapter.effects, 2)
    } finally { await replay.stop() }

    // Publish failure for one scoped item schedules exponential backoff; another remains synced.
    const retry = await makeIntent(await makeAppointment(), 1)
    const realConnection = await connections.getRabbitConnection()
    const broken = { getRabbitConnection: async () => ({ createConfirmChannel: async () => {
      const ch = await realConnection.createConfirmChannel()
      ch.publish = () => { throw new Error('injected confirm failure') }
      return ch
    } }) }
    const failedPublisher = new ScheduleCalendarPublisher({ connections: broken,
      testOperationId: retry.op.id, logger: silent })
    scopes.push(failedPublisher.scope)
    assert.equal(await failedPublisher.publishBatch(), 1)
    const delayed = await m.ScheduleOutbox.findByPk(retry.out.message_event_id)
    assert.equal(delayed.status, 'PENDING')
    assert.equal(delayed.attempts, 1)
    assert.equal(delayed.last_error, 'BROKER_UNAVAILABLE')
    assert.ok(delayed.available_at.getTime() > Date.now())
    const retryPublisher = publisher(retry.op.id)
    assert.equal(await retryPublisher.publishBatch(), 0)
    await delayed.update({ available_at: new Date(Date.now() - 1000) })
    assert.equal(await retryPublisher.publishBatch(), 1)
    assert.equal((await m.ScheduleOutbox.findByPk(retry.out.message_event_id)).attempts, 2)
    assert.equal(await worker(retry.op.id).process(retry.envelope), 'SYNCED')
    const httpKey = await m.ScheduleCommand.create({ actor_user_id: actor.id, channel: 'WEB',
      scope: `test-${id}`, idempotency_key: `http-${id}`, request_hash: id.replaceAll('-', '').repeat(2) })
    const receipt = await m.ScheduleDeliveryReceipt.findOne({ where: { message_event_id: retry.out.message_event_id } })
    assert.equal(receipt.consumer, 'schedule-local-v1')
    assert.notEqual(receipt.message_event_id, httpKey.id)
    assert.notEqual(receipt.message_event_id, httpKey.idempotency_key)

    // Later version wins even when older message arrives after it; obsolete gets its own receipt.
    const orderedRow = await makeAppointment()
    const old = await makeIntent(orderedRow, 1)
    const newer = await makeIntent(orderedRow, 2)
    assert.equal(await publisher(newer.op.id).publishBatch(), 1)
    assert.equal(await publisher(old.op.id).publishBatch(), 1)
    assert.equal(await worker(newer.op.id).process(newer.envelope), 'SYNCED')
    assert.equal(await worker(old.op.id).process(old.envelope), 'OBSOLETE')
    assert.equal((await m.ScheduleDeliveryReceipt.findOne({ where: {
      message_event_id: old.out.message_event_id } })).outcome, 'OBSOLETE')
    assert.deepEqual(await adapter.get(newer.payload.calendarId, newer.payload.eventId), newer.payload)
    assert.equal((await m.CalendarLink.findByPk(orderedRow.id)).last_confirmed_operation_id, newer.op.id)
  } finally {
    await channel?.close().catch(() => {})
    try {
      const cleanup = await (await connections.getRabbitConnection()).createChannel()
      try {
        for (const scope of new Map(scopes.map(scope => [scope.queue, scope])).values()) {
          await cleanup.deleteQueue(scope.queue)
          await cleanup.deleteQueue(`${scope.queue}.retry`)
          await cleanup.deleteExchange(scope.exchange)
          await cleanup.deleteExchange(`${scope.exchange}.retry`)
        }
      } finally { await cleanup.close() }
    } finally { await connections.close(); await database.connection.close() }
  }
})

test('PostgreSQL → outbox → RabbitMQ → local worker → durable receipt and recovery', {
  skip: process.env.RUN_POSTGRES_SCHEDULE_DELIVERY !== '1',
}, async () => {
  assert.equal(process.env.DB_DATABASE, 'feature006_test')
  assert.equal(process.env.DB_PORT, '5433')
  const { default: db } = await import('../../../src/database/index.js')
  const { createCqrsConnections } = await import('../../../src/config/cqrs.js')
  const { ScheduleCalendarPublisher, ScheduleCalendarWorker, LocalCalendarAdapter } =
    await import('../../../src/app/services/ScheduleCalendarDeliveryService.js')
  const { captureCalendarOperation } = await import('../../../src/app/services/ScheduleCalendarOperationService.js')
  const { scheduleCalendarTemplateService } = await import('../../../src/app/services/ScheduleCalendarTemplateService.js')
  const m = db.models
  const connections = createCqrsConnections()
  const suffix = randomUUID()
  const adapter = new LocalCalendarAdapter()
  const publisher = new ScheduleCalendarPublisher({ connections })
  const wait = async predicate => {
    for (let i = 0; i < 80; i++) {
      if (await predicate()) return
      await new Promise(resolve => setTimeout(resolve, 100))
    }
    assert.fail('delivery timed out')
  }
  let channel
  try {
    const sector = await m.Sector.create({ code: `C${suffix.slice(0, 8)}`, name: suffix })
    const actor = await m.User.create({ name: `Calendar actor ${suffix}`, email: `${suffix}@example.test`,
      password: `test-${suffix}`, role: 'admin' })
    const client = await m.Client.create({ name: `Calendar client ${suffix}`, email: `client-${suffix}@example.test`,
      phone: '123', cep: '00000', rua: 'Rua', number_house: '1', bairro: 'Centro', cidade: 'SP', uf: 'SP' })
    const template = { name: 'Agenda', titleFormat: '{serviceType} {clientName}',
      descriptionFormat: '{address}\n{participants}\n{vehicle}',
      colors: { VISIT: '1', INSTALLATION: '2', MAINTENANCE: '3' } }
    const current = await scheduleCalendarTemplateService.get(actor.id)
    await scheduleCalendarTemplateService.put(actor.id,
      current ? `"schedule-template-${current.id}-${current.version}"` : '"schedule-template-new-0"', suffix, template)
    const row = await db.connection.transaction(async transaction => {
      const appointment = await m.Appointment.create({ sector_id: sector.id, client_id: client.id,
        type: 'VISIT', status: 'CONFIRMED', starts_at: new Date(Date.now() + 86400000),
        ends_at: new Date(Date.now() + 90000000), address_snapshot: { street: 'Rua' },
        address_source: 'DIRECT', creator_user_id: actor.id, version: 1 }, { transaction })
      await captureCalendarOperation(appointment, actor.id, 'CREATE', transaction)
      return appointment
    })
    const original = await m.CalendarOperation.findOne({ where: { appointment_id: row.id } })
    const outbox = await m.ScheduleOutbox.findOne({ where: { operation_id: original.id } })
    assert.equal(outbox.status, 'PENDING')
    const changed = await scheduleCalendarTemplateService.put(actor.id,
      `"schedule-template-${current?.id ?? (await scheduleCalendarTemplateService.get(actor.id)).id}-${current ? current.version + 1 : 1}"`,
      `${suffix}-new`, { ...template, titleFormat: 'NEW {serviceType} {clientName}' })
    assert.equal(changed.status, 200)
    assert.equal((await m.CalendarOperation.findByPk(original.id)).rendered_payload.title, original.rendered_payload.title)
    // A disconnected broker must not roll back the committed appointment or intent.
    const offline = new ScheduleCalendarPublisher({ connections: { getRabbitConnection: async () => { throw new Error('offline') } } })
    await assert.rejects(() => offline.publishBatch(), /offline/)
    assert.ok(await m.Appointment.findByPk(row.id))
    assert.equal((await m.ScheduleOutbox.findByPk(outbox.message_event_id)).status, 'PENDING')
    // Simulate a confirmed publish followed by a lost local mark: same message id on retry.
    assert.equal(await publisher.publishBatch() >= 1, true)
    const remoteFail = new ScheduleCalendarWorker({ connections, adapter,
      afterEffect: () => { throw new Error('lost receipt') } })
    const envelope = { messageEventId: outbox.message_event_id, operationId: original.id }
    await assert.rejects(() => remoteFail.process(envelope), /lost receipt/)
    assert.equal(await m.ScheduleDeliveryReceipt.count({ where: { message_event_id: outbox.message_event_id } }), 0)
    assert.deepEqual(await adapter.get(original.rendered_payload.calendarId, original.rendered_payload.eventId), original.rendered_payload)
    const worker = new ScheduleCalendarWorker({ connections, adapter })
    channel = await worker.start()
    await wait(async () => await m.ScheduleDeliveryReceipt.count({ where: { message_event_id: outbox.message_event_id } }) === 1)
    const effectKey = `${original.rendered_payload.calendarId}:${original.rendered_payload.eventId}`
    const effectsAfterRecovery = adapter.effectsByEvent.get(effectKey)
    assert.equal(await worker.process(envelope), 'DUPLICATE')
    assert.equal(adapter.effectsByEvent.get(effectKey), effectsAfterRecovery)
    const duplicateChannel = await (await connections.getRabbitConnection()).createConfirmChannel()
    try {
      await new Promise((resolve, reject) => duplicateChannel.publish('alves.schedule.events.v1', 'schedule.operation.v1',
        Buffer.from(JSON.stringify(envelope)), { persistent: true, messageId: outbox.message_event_id },
        error => error ? reject(error) : resolve()))
      await wait(async () => (await duplicateChannel.checkQueue('alves.schedule.delivery.local.v1')).messageCount === 0)
      assert.equal(adapter.effectsByEvent.get(effectKey), effectsAfterRecovery)
    } finally { await duplicateChannel.close() }
    await channel.close(); channel = null
    const updated = await db.connection.transaction(async transaction => {
      await row.update({ version: 2 }, { transaction })
      return captureCalendarOperation(row, actor.id, 'REFRESH_PRESENTATION', transaction)
    })
    assert.match(updated.rendered_payload.title, /^NEW/)
    assert.notEqual(updated.rendered_payload.title, original.rendered_payload.title)
    assert.equal((await m.CalendarOperation.findByPk(original.id)).rendered_payload.title, original.rendered_payload.title)
    await publisher.publishBatch()
    const restarted = new ScheduleCalendarWorker({ connections, adapter })
    const nextMessage = await m.ScheduleOutbox.findOne({ where: { operation_id: updated.id } })
    const nextEnvelope = { messageEventId: nextMessage.message_event_id, operationId: updated.id }
    // Commit succeeded, but ACK was not delivered to the broker.
    assert.equal(await restarted.process(nextEnvelope), 'SYNCED')
    const recovered = new ScheduleCalendarWorker({ connections, adapter })
    channel = await recovered.start()
    await wait(async () => (await channel.checkQueue('alves.schedule.delivery.local.v1')).messageCount === 0)
    assert.equal(await m.ScheduleDeliveryReceipt.count({ where: { operation_id: updated.id } }), 1)
    assert.equal((await m.CalendarLink.findByPk(row.id)).last_confirmed_operation_id, updated.id)
    assert.equal((await adapter.get(`local:${sector.id}`, (await m.CalendarLink.findByPk(row.id)).google_event_id)).title,
      updated.rendered_payload.title)
    assert.equal(await m.ScheduleAudit.count({ where: { action: 'CALENDAR_TEMPLATE_UPDATED', actor_user_id: actor.id } }) >= 2, true)
  } finally {
    await channel?.close().catch(() => {})
    await connections.close()
  }
})