import { randomUUID } from 'node:crypto'
import { QueryTypes } from 'sequelize'
import { createCqrsConnections } from '../../config/cqrs.js'
import Database from '../../database/index.js'
import { retryDelay } from './InventoryOutboxPublisher.js'
import { ScheduleGoogleCalendarAdapter } from './ScheduleGoogleCalendarAdapter.js'

const db = Database.connection
const m = Database.models
export const SCHEDULE_QUEUE = 'alves.schedule.delivery.local.v1'
export const GOOGLE_SCHEDULE_QUEUE = 'alves.schedule.delivery.google.v1'
const EXCHANGE = 'alves.schedule.events.v1'
const ROUTING = 'schedule.operation.v1'
const CONSUMER = 'schedule-local-v1'
const log = (logger, level, event, fields = {}) => logger[level]?.(JSON.stringify({ event, ...fields }))

// Opt-in test transport: isolates both the SQL claim and RabbitMQ delivery from old work.
function localTestScope(operationId) {
  if (typeof operationId !== 'string' || !/^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i.test(operationId) ||
    process.env.NODE_ENV !== 'test' || process.env.DB_HOST !== '127.0.0.1' ||
    process.env.DB_PORT !== '5433' || process.env.DB_DATABASE !== 'feature006_test' ||
    process.env.SCHEDULE_DELIVERY_MODE !== 'local' || process.env.SCHEDULE_GOOGLE_REMOTE_ENABLED !== '0')
    throw new Error('SCHEDULE_LOCAL_TEST_SCOPE_DENIED')
  return { operationId, exchange: `${EXCHANGE}.e2e.${operationId}`,
    queue: `${SCHEDULE_QUEUE}.e2e.${operationId}` }
}

async function topology(channel, scope) {
  const exchange = scope?.exchange ?? EXCHANGE
  const queue = scope?.queue ?? SCHEDULE_QUEUE
  await channel.assertExchange(exchange, 'topic', { durable: true })
  await channel.assertExchange(`${exchange}.retry`, 'direct', { durable: true })
  await channel.assertQueue(queue, { durable: true, arguments: {
    'x-queue-type': 'quorum', 'x-dead-letter-exchange': `${exchange}.retry`,
    'x-dead-letter-routing-key': 'retry' } })
  await channel.bindQueue(queue, exchange, ROUTING)
  // No Google queue is declared here. It must not receive data before the external gate opens.
  await channel.assertQueue(`${queue}.retry`, { durable: true, arguments: {
    'x-queue-type': 'quorum', 'x-message-ttl': 5000, 'x-dead-letter-exchange': exchange,
    'x-dead-letter-routing-key': ROUTING } })
  await channel.bindQueue(`${queue}.retry`, `${exchange}.retry`, 'retry')
}

// Test-only remote state. Injected into the worker; never imports Google credentials.
export class LocalCalendarAdapter {
  constructor() { this.events = new Map(); this.effects = 0; this.effectsByEvent = new Map() }
  async get(calendarId, eventId) { return this.events.get(`${calendarId}:${eventId}`) ?? null }
  async apply(payload) {
    if (payload.status === 'CANCELLED') this.events.delete(`${payload.calendarId}:${payload.eventId}`)
    else this.events.set(`${payload.calendarId}:${payload.eventId}`, payload)
    this.effects++
    const key = `${payload.calendarId}:${payload.eventId}`
    this.effectsByEvent.set(key, (this.effectsByEvent.get(key) ?? 0) + 1)
  }
}

export class ScheduleCalendarPublisher {
  constructor({ connections = createCqrsConnections(), workerId = randomUUID(), logger = console,
    testOperationId } = {}) {
    this.connections = connections; this.workerId = workerId; this.logger = logger
    this.scope = testOperationId === undefined ? null : localTestScope(testOperationId)
  }
  async publishBatch() {
    let channel
    try {
      channel = await (await this.connections.getRabbitConnection()).createConfirmChannel()
      await topology(channel, this.scope)
      // A confirmed publish is not a delivery receipt. Requeue unreceipted messages after
      // a grace period; a crash between broker confirm and SQL update is also covered by lease expiry.
      await db.query(`UPDATE schedule_outbox o SET status='PENDING', available_at=now()
        WHERE o.provider='LOCAL' AND o.delivery_mode='LOCAL' AND o.status='PUBLISHED' AND o.available_at < now() - interval '30 seconds'
          AND (:operationId IS NULL OR o.operation_id=:operationId)
          AND NOT EXISTS (SELECT 1 FROM schedule_delivery_receipts r
            WHERE r.message_event_id=o.message_event_id AND r.provider='LOCAL' AND r.consumer=:consumer)`,
      { replacements: { consumer: CONSUMER, operationId: this.scope?.operationId ?? null } })
      const rows = await db.transaction(async transaction => db.query(`
        WITH due AS (SELECT message_event_id FROM schedule_outbox
          WHERE provider='LOCAL' AND delivery_mode='LOCAL' AND (:operationId IS NULL OR operation_id=:operationId)
            AND EXISTS (SELECT 1 FROM schedule_calendar_operations op WHERE op.id=schedule_outbox.operation_id AND op.state IN ('PENDING','UNCERTAIN','IN_FLIGHT'))
            AND (status = 'PENDING' OR (status = 'LEASED' AND locked_until < now()))
          AND available_at <= now() AND NOT EXISTS (
            SELECT 1 FROM schedule_delivery_receipts r WHERE r.message_event_id=schedule_outbox.message_event_id
              AND r.provider='LOCAL' AND r.consumer=:consumer)
          ORDER BY available_at LIMIT 20 FOR UPDATE SKIP LOCKED)
        UPDATE schedule_outbox o SET status='LEASED', locked_by=:worker,
          locked_until=now() + interval '30 seconds', attempts=attempts+1
        FROM due WHERE o.message_event_id=due.message_event_id AND o.provider='LOCAL' AND o.delivery_mode='LOCAL' RETURNING o.*`,
      { replacements: { worker: this.workerId, consumer: CONSUMER,
        operationId: this.scope?.operationId ?? null }, type: QueryTypes.SELECT, transaction }))
      for (const row of rows) {
        try {
          await new Promise((resolve, reject) => channel.publish(this.scope?.exchange ?? EXCHANGE, ROUTING,
            Buffer.from(JSON.stringify({ provider: 'LOCAL', messageEventId: row.message_event_id, operationId: row.operation_id })),
            { persistent: true, contentType: 'application/json', messageId: row.message_event_id, mandatory: true },
            error => error ? reject(error) : resolve()))
          await m.ScheduleOutbox.update({ status: 'PUBLISHED', locked_until: null, locked_by: null,
            available_at: new Date() },
            { where: { message_event_id: row.message_event_id, locked_by: this.workerId, status: 'LEASED' } })
          log(this.logger, 'info', 'schedule.outbox.published', { messageEventId: row.message_event_id,
            operationId: row.operation_id, attempt: row.attempts })
        } catch (error) {
          await m.ScheduleOutbox.update({ status: 'PENDING', locked_until: null, locked_by: null,
            available_at: new Date(Date.now() + retryDelay(row.attempts)), last_error: 'BROKER_UNAVAILABLE' },
          { where: { message_event_id: row.message_event_id, locked_by: this.workerId } })
          log(this.logger, 'warn', 'schedule.outbox.retry', { messageEventId: row.message_event_id,
            operationId: row.operation_id, attempt: row.attempts })
        }
      }
      return rows.length
    } finally { await channel?.close().catch(() => {}) }
  }
}

export class ScheduleCalendarWorker {
  constructor({ connections = createCqrsConnections(), adapter, afterEffect, afterReceipt, logger = console,
    testOperationId } = {}) {
    if (!adapter) throw new Error('Schedule adapter required; Google delivery is disabled')
    if (adapter instanceof ScheduleGoogleCalendarAdapter) throw new Error('GOOGLE_DELIVERY_NOT_AUTHORIZED')
    this.connections = connections; this.adapter = adapter
    this.scope = testOperationId === undefined ? null : localTestScope(testOperationId)
    this.afterEffect = afterEffect; this.afterReceipt = afterReceipt
    this.logger = logger; this.inFlight = new Set(); this.stopping = false
  }
  async start() {
    const channel = await (await this.connections.getRabbitConnection()).createChannel()
    try {
      await topology(channel, this.scope)
      await channel.prefetch(1)
      const { consumerTag } = await channel.consume(this.scope?.queue ?? SCHEDULE_QUEUE, message => {
        if (!message) return
        const task = this.handle(channel, message)
        this.inFlight.add(task)
        task.finally(() => this.inFlight.delete(task)).catch(() => {})
      }, { noAck: false })
      this.channel = channel; this.consumerTag = consumerTag; this.stopping = false
      return channel
    } catch (error) { await channel.close().catch(() => {}); throw error }
  }
  async stop() {
    this.stopping = true
    if (this.channel && this.consumerTag) await this.channel.cancel(this.consumerTag).catch(() => {})
    await Promise.allSettled([...this.inFlight])
    await this.channel?.close().catch(() => {})
    this.channel = null; this.consumerTag = null
  }
  async process(envelope, attemptId = randomUUID()) {
    const { messageEventId, operationId } = envelope
    if (this.scope && operationId !== this.scope.operationId) throw new Error('SCHEDULE_LOCAL_TEST_SCOPE_DENIED')
    if (typeof messageEventId !== 'string' || typeof operationId !== 'string' ||
      (envelope.provider !== undefined && envelope.provider !== 'LOCAL')) throw new Error('INVALID_ENVELOPE')
    // Serialize all versions of a single appointment, including across worker instances.
    const op = await m.CalendarOperation.findByPk(operationId)
    if (!op) throw new Error('UNKNOWN_OPERATION')
    if (op.provider !== 'LOCAL' || op.delivery_mode !== 'LOCAL') throw new Error('PROVIDER_MISMATCH')
    return db.transaction(async transaction => {
      await db.query('SELECT pg_advisory_xact_lock(hashtextextended(:key,0))', {
        replacements: { key: `calendar:${op.appointment_id}` }, transaction })
      const outbox = await m.ScheduleOutbox.findByPk(messageEventId, { transaction })
      if (!outbox || outbox.operation_id !== operationId || outbox.provider !== 'LOCAL' ||
        outbox.delivery_mode !== 'LOCAL') throw new Error('UNKNOWN_MESSAGE')
      const receipt = await m.ScheduleDeliveryReceipt.findOne({ where: { consumer: CONSUMER, provider: 'LOCAL', message_event_id: messageEventId }, transaction })
      if (receipt) return 'DUPLICATE'
      if (op.state === 'REPAIR_NEEDED' || outbox.status === 'REPAIR_NEEDED') return 'REPAIR_NEEDED'
      const link = await m.CalendarLink.findByPk(op.appointment_id, { transaction, lock: transaction.LOCK.UPDATE })
      if (!link || link.provider !== 'LOCAL' || !link.calendar_id.startsWith('local:') ||
        op.rendered_payload.calendarId !== link.calendar_id || op.rendered_payload.eventId !== link.google_event_id)
        throw new Error('PROVIDER_MISMATCH')
      const latest = await m.CalendarOperation.findOne({ where: { appointment_id: op.appointment_id, provider: 'LOCAL' },
        order: [['appointment_version', 'DESC']], transaction })
      let outcome = 'OBSOLETE'
      if (latest.id === op.id) {
        const payload = op.rendered_payload
        const remote = await this.adapter.get(link.calendar_id, link.google_event_id)
        const expected = payload.status === 'CANCELLED' ? null : payload
        if (JSON.stringify(remote) !== JSON.stringify(expected)) {
          await this.adapter.apply(payload)
          await this.afterEffect?.()
          if (JSON.stringify(await this.adapter.get(link.calendar_id, link.google_event_id)) !== JSON.stringify(expected)) throw new Error('UNCERTAIN_EFFECT')
        }
        outcome = 'SYNCED'
        await link.update({ sync_state: 'SYNCED', last_confirmed_operation_id: op.id, last_error_code: null }, { transaction })
      }
      await op.update({ state: outcome, attempts: op.attempts + 1, last_error_code: null }, { transaction })
      await m.ScheduleDeliveryReceipt.create({ consumer: CONSUMER, provider: 'LOCAL', message_event_id: messageEventId,
        operation_id: operationId, attempt_id: attemptId, outcome }, { transaction })
      return outcome
    })
  }
  async handle(channel, message) {
    if (!message) return
    const attemptId = randomUUID()
    try {
      const envelope = JSON.parse(message.content.toString())
      const result = await this.process(envelope, attemptId)
      await this.afterReceipt?.()
      channel.ack(message)
      log(this.logger, 'info', 'schedule.delivery.ack', { messageEventId: envelope.messageEventId,
        operationId: envelope.operationId, attemptId, outcome: result })
      return result
    } catch (error) {
      try {
        const envelope = JSON.parse(message.content.toString())
        if (envelope.operationId && envelope.messageEventId) await db.transaction(async transaction => {
          const receipt = await m.ScheduleDeliveryReceipt.findOne({ where: {
            consumer: CONSUMER, provider: 'LOCAL', message_event_id: envelope.messageEventId }, transaction })
          if (!receipt) {
            await m.CalendarOperation.increment('attempts', { by: 1,
              where: { id: envelope.operationId, provider: 'LOCAL' }, transaction })
            await m.CalendarOperation.update({ last_error_code: 'DELIVERY_UNCERTAIN' },
              { where: { id: envelope.operationId, provider: 'LOCAL' }, transaction })
          }
        })
      } catch { /* retain the broker message when the database is unavailable */ }
      log(this.logger, 'warn', 'schedule.delivery.uncertain', { messageEventId: message.properties.messageId,
        attemptId, code: 'DELIVERY_UNCERTAIN' })
      // No terminal ACK on uncertainty; durable retry queue prevents immediate retry loops.
      if (channel.connection?.stream?.destroyed || !channel.connection) return 'RETRY'
      try { channel.nack(message, false, false) } catch { /* closed channel: broker redelivers */ }
      return 'RETRY'
    }
  }
}