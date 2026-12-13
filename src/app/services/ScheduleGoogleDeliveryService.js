import { randomUUID } from 'node:crypto'
import { isDeepStrictEqual } from 'node:util'
import { QueryTypes } from 'sequelize'
import { createCqrsConnections } from '../../config/cqrs.js'
import Database from '../../database/index.js'
import { GOOGLE_SCHEDULE_QUEUE } from './ScheduleCalendarDeliveryService.js'
import { ScheduleGoogleCalendarAdapter } from './ScheduleGoogleCalendarAdapter.js'
import { ScheduleGoogleSimulatedAdapter } from './ScheduleGoogleSimulatedAdapter.js'
import { googleMappingLock, googleDestinationAuthorized, suspendGoogleIntent } from './ScheduleGoogleAuthorizationService.js'
import ScheduleRepository from '../repositories/ScheduleRepository.js'

const db = Database.connection
const m = Database.models
const repo = new ScheduleRepository()
const EXCHANGE = 'alves.schedule.events.v1'
const RETRY_EXCHANGE = `${EXCHANGE}.google.retry`
const ROUTING = 'schedule.google.simulated.v1'
const CONSUMER = 'schedule-google-simulated-v1'
const retryDelay = attempts => Math.min(60000, 1000 * 2 ** Math.min(attempts, 6))
const log = (logger, level, event, fields = {}) => logger[level]?.(JSON.stringify({ event, ...fields }))

export async function googleSimulationTopology(channel) {
  await channel.assertExchange(EXCHANGE, 'topic', { durable: true })
  await channel.assertExchange(RETRY_EXCHANGE, 'direct', { durable: true })
  await channel.assertQueue(GOOGLE_SCHEDULE_QUEUE, { durable: true, arguments: {
    'x-queue-type': 'quorum', 'x-dead-letter-exchange': RETRY_EXCHANGE,
    'x-dead-letter-routing-key': 'retry' } })
  await channel.bindQueue(GOOGLE_SCHEDULE_QUEUE, EXCHANGE, ROUTING)
  await channel.assertQueue(`${GOOGLE_SCHEDULE_QUEUE}.retry`, { durable: true, arguments: {
    'x-queue-type': 'quorum', 'x-message-ttl': 5000, 'x-dead-letter-exchange': EXCHANGE,
    'x-dead-letter-routing-key': ROUTING } })
  await channel.bindQueue(`${GOOGLE_SCHEDULE_QUEUE}.retry`, RETRY_EXCHANGE, 'retry')
}

export class ScheduleGooglePublisher {
  constructor({ connections = createCqrsConnections(), workerId = randomUUID(), logger = console } = {}) {
    this.connections = connections; this.workerId = workerId; this.logger = logger
  }
  async publishBatch() {
    let channel
    try {
      channel = await (await this.connections.getRabbitConnection()).createConfirmChannel()
      await googleSimulationTopology(channel)
      await db.query(`UPDATE schedule_outbox o SET status='PENDING', available_at=now()
        WHERE o.provider='GOOGLE' AND o.delivery_mode='GOOGLE_SIMULATED' AND o.status='PUBLISHED' AND o.available_at < now() - interval '30 seconds'
          AND EXISTS (SELECT 1 FROM schedule_calendar_operations op WHERE op.id=o.operation_id AND op.state NOT IN ('SUSPENDED','REPAIR_NEEDED'))
          AND NOT EXISTS (SELECT 1 FROM schedule_delivery_receipts r
            WHERE r.message_event_id=o.message_event_id AND r.provider='GOOGLE' AND r.consumer=:consumer)`,
      { replacements: { consumer: CONSUMER } })
      const rows = await db.transaction(async transaction => db.query(`
        WITH due AS (SELECT message_event_id FROM schedule_outbox
          WHERE provider='GOOGLE' AND delivery_mode='GOOGLE_SIMULATED' AND (status='PENDING' OR (status='LEASED' AND locked_until < now()))
          AND EXISTS (SELECT 1 FROM schedule_calendar_operations op WHERE op.id=schedule_outbox.operation_id AND op.state NOT IN ('SUSPENDED','REPAIR_NEEDED'))
          AND available_at <= now() AND NOT EXISTS (
            SELECT 1 FROM schedule_delivery_receipts r WHERE r.message_event_id=schedule_outbox.message_event_id
              AND r.provider='GOOGLE' AND r.consumer=:consumer)
          ORDER BY available_at LIMIT 20 FOR UPDATE SKIP LOCKED)
        UPDATE schedule_outbox o SET status='LEASED', locked_by=:worker,
          locked_until=now() + interval '30 seconds', attempts=attempts+1
        FROM due WHERE o.message_event_id=due.message_event_id AND o.provider='GOOGLE' AND o.delivery_mode='GOOGLE_SIMULATED' RETURNING o.*`,
      { replacements: { worker: this.workerId, consumer: CONSUMER }, type: QueryTypes.SELECT, transaction }))
      for (const row of rows) {
        try {
          await new Promise((resolve, reject) => channel.publish(EXCHANGE, ROUTING,
            Buffer.from(JSON.stringify({ provider: 'GOOGLE', messageEventId: row.message_event_id,
              operationId: row.operation_id })),
            { persistent: true, contentType: 'application/json', messageId: row.message_event_id, mandatory: true },
            error => error ? reject(error) : resolve()))
          await m.ScheduleOutbox.update({ status: 'PUBLISHED', locked_until: null, locked_by: null,
            available_at: new Date() },
          { where: { message_event_id: row.message_event_id, provider: 'GOOGLE', locked_by: this.workerId, status: 'LEASED' } })
        } catch {
          await m.ScheduleOutbox.update({ status: 'PENDING', locked_until: null, locked_by: null,
            available_at: new Date(Date.now() + retryDelay(row.attempts)), last_error: 'BROKER_UNAVAILABLE' },
          { where: { message_event_id: row.message_event_id, provider: 'GOOGLE', locked_by: this.workerId } })
          log(this.logger, 'warn', 'schedule.google.simulation.publish_retry', { messageEventId: row.message_event_id })
        }
      }
      return rows.length
    } finally { await channel?.close().catch(() => {}) }
  }
}

export class ScheduleGoogleWorker {
  constructor({ connections = createCqrsConnections(), adapter, afterEffect, afterReceipt, logger = console } = {}) {
    if (adapter?.constructor !== ScheduleGoogleSimulatedAdapter || adapter instanceof ScheduleGoogleCalendarAdapter)
      throw new Error('GOOGLE_REMOTE_DELIVERY_BLOCKED')
    this.connections = connections; this.adapter = adapter
    this.afterEffect = afterEffect; this.afterReceipt = afterReceipt
    this.logger = logger; this.inFlight = new Set(); this.stopping = false
  }
  async start() {
    const channel = await (await this.connections.getRabbitConnection()).createChannel()
    try {
      await googleSimulationTopology(channel)
      await channel.prefetch(1)
      const { consumerTag } = await channel.consume(GOOGLE_SCHEDULE_QUEUE, message => {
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
    if (!envelope || envelope.provider !== 'GOOGLE' || typeof envelope.messageEventId !== 'string' ||
      typeof envelope.operationId !== 'string') throw new Error('INVALID_GOOGLE_ENVELOPE')
    const { messageEventId, operationId } = envelope
    const op = await m.CalendarOperation.findByPk(operationId)
    if (!op || op.provider !== 'GOOGLE' || op.delivery_mode !== 'GOOGLE_SIMULATED') throw new Error('PROVIDER_MISMATCH')
    let effectAttempted = false
    try { return await db.transaction(async transaction => {
      await db.query('SELECT pg_advisory_xact_lock(hashtextextended(:key,0))', {
        replacements: { key: `calendar:${op.appointment_id}` }, transaction })
      const link = await m.CalendarLink.findByPk(op.appointment_id, { transaction })
      if (!link || link.provider !== 'GOOGLE') throw new Error('GOOGLE_DESTINATION_MISMATCH')
      await googleMappingLock(link.sector_id, transaction)
      const outbox = await m.ScheduleOutbox.findByPk(messageEventId, { transaction })
      if (!outbox || outbox.operation_id !== operationId || outbox.provider !== 'GOOGLE' ||
        outbox.delivery_mode !== 'GOOGLE_SIMULATED')
        throw new Error('PROVIDER_MISMATCH')
      const receipt = await m.ScheduleDeliveryReceipt.findOne({ where: { consumer: CONSUMER,
        provider: 'GOOGLE', message_event_id: messageEventId }, transaction })
      if (receipt) {
        if (receipt.operation_id !== operationId) throw new Error('GOOGLE_RECEIPT_MISMATCH')
        return 'DUPLICATE'
      }
      await link.reload({ transaction, lock: transaction.LOCK.UPDATE })
      if (!link || link.provider !== 'GOOGLE' || link.calendar_id.startsWith('local:') ||
        op.rendered_payload.calendarId !== link.calendar_id || op.rendered_payload.eventId !== link.google_event_id ||
        link.sector_id !== (await m.Appointment.findByPk(op.appointment_id, { transaction }))?.sector_id)
        throw new Error('GOOGLE_DESTINATION_MISMATCH')
      if (op.state === 'SUSPENDED' || outbox.status === 'SUSPENDED') return 'SUSPENDED'
      if (op.state === 'REPAIR_NEEDED') return 'REPAIR_NEEDED'
      if (!await googleDestinationAuthorized(link, transaction)) {
        await suspendGoogleIntent(op, outbox, link, 'DESTINATION_NOT_AUTHORIZED', transaction)
        return 'SUSPENDED'
      }
      const latest = await m.CalendarOperation.findOne({ where: { appointment_id: op.appointment_id, provider: 'GOOGLE' },
        order: [['appointment_version', 'DESC']], transaction })
      let outcome = 'OBSOLETE'
      if (latest.id === op.id) {
        const payload = op.rendered_payload
        const expected = payload.status === 'CANCELLED' ? null : payload
        const current = await this.adapter.get(link.calendar_id, link.google_event_id)
        if (!isDeepStrictEqual(current, expected)) {
          // Never repeat an uncertain effect without an explicit reconciliation decision.
          if (op.last_error_code === 'DELIVERY_UNCERTAIN') {
            await op.update({ state: 'REPAIR_NEEDED', last_error_code: 'UNCERTAIN_SIMULATED_EFFECT' }, { transaction })
            await outbox.update({ status: 'REPAIR_NEEDED', locked_by: null, locked_until: null,
              last_error: 'UNCERTAIN_SIMULATED_EFFECT' }, { transaction })
            await repo.auditBatch(op.actor_user_id, 'SCHEDULE_GOOGLE_SIMULATION_REPAIR_NEEDED',
              { operationId: op.id, appointmentId: op.appointment_id, sectorId: link.sector_id,
                calendarId: link.calendar_id }, transaction)
            return 'REPAIR_NEEDED'
          }
          effectAttempted = true
          await this.adapter.apply(payload)
          await this.afterEffect?.()
          if (!isDeepStrictEqual(await this.adapter.get(link.calendar_id, link.google_event_id), expected))
            throw new Error('UNCERTAIN_SIMULATED_EFFECT')
        }
        outcome = 'SIMULATED'
        await link.update({ sync_state: 'SIMULATED', last_confirmed_operation_id: op.id,
          last_error_code: null }, { transaction })
      }
      await op.update({ state: outcome, attempts: op.attempts + 1, last_error_code: null }, { transaction })
      await m.ScheduleDeliveryReceipt.create({ consumer: CONSUMER, provider: 'GOOGLE', message_event_id: messageEventId,
        operation_id: operationId, attempt_id: attemptId, outcome }, { transaction })
      return outcome
    }) } catch (error) {
      if (effectAttempted) {
        await db.transaction(async transaction => {
          await googleMappingLock((await m.CalendarLink.findByPk(op.appointment_id, { transaction })).sector_id, transaction)
          const fresh = await m.CalendarOperation.findByPk(operationId, { transaction, lock: transaction.LOCK.UPDATE })
          const outbox = await m.ScheduleOutbox.findByPk(messageEventId, { transaction, lock: transaction.LOCK.UPDATE })
          if (fresh.state !== 'SIMULATED' && outbox?.operation_id === operationId) {
            const firstRepair = fresh.state !== 'REPAIR_NEEDED'
            await fresh.update({ state: 'REPAIR_NEEDED', last_error_code: 'UNCERTAIN_SIMULATED_EFFECT' }, { transaction })
            await outbox.update({ status: 'REPAIR_NEEDED', locked_by: null, locked_until: null,
              last_error: 'UNCERTAIN_SIMULATED_EFFECT' }, { transaction })
            if (firstRepair) {
              const link = await m.CalendarLink.findByPk(op.appointment_id, { transaction })
              await repo.auditBatch(op.actor_user_id, 'SCHEDULE_GOOGLE_SIMULATION_REPAIR_NEEDED',
                { operationId: op.id, appointmentId: op.appointment_id, sectorId: link.sector_id,
                  calendarId: link.calendar_id }, transaction)
            }
          }
        })
      }
      throw error
    }
  }
  async handle(channel, message) {
    if (!message) return
    const attemptId = randomUUID()
    try {
      const envelope = JSON.parse(message.content.toString())
      const result = await this.process(envelope, attemptId)
      await this.afterReceipt?.()
      channel.ack(message)
      log(this.logger, 'info', 'schedule.google.simulation.ack', { messageEventId: envelope.messageEventId,
        operationId: envelope.operationId, attemptId, outcome: result })
      return result
    } catch {
      try {
        const envelope = JSON.parse(message.content.toString())
        if (envelope.provider === 'GOOGLE' && envelope.operationId && envelope.messageEventId)
          await db.transaction(async transaction => {
            const receipt = await m.ScheduleDeliveryReceipt.findOne({ where: { consumer: CONSUMER,
              provider: 'GOOGLE', message_event_id: envelope.messageEventId }, transaction })
            const operation = await m.CalendarOperation.findByPk(envelope.operationId, { transaction })
            if (!receipt && operation?.provider === 'GOOGLE' && operation.delivery_mode === 'GOOGLE_SIMULATED' &&
              !['REPAIR_NEEDED', 'SUSPENDED'].includes(operation.state)) {
              await m.CalendarOperation.increment('attempts', { by: 1,
                where: { id: envelope.operationId, provider: 'GOOGLE' }, transaction })
              await m.CalendarOperation.update({ last_error_code: 'DELIVERY_UNCERTAIN' },
                { where: { id: envelope.operationId, provider: 'GOOGLE' }, transaction })
            }
          })
      } catch { /* database unavailable: retain broker message */ }
      log(this.logger, 'warn', 'schedule.google.simulation.uncertain', {
        messageEventId: message.properties.messageId, attemptId, code: 'DELIVERY_UNCERTAIN' })
      if (channel.connection?.stream?.destroyed || !channel.connection) return 'RETRY'
      try { channel.nack(message, false, false) } catch { /* closed channel: broker redelivers */ }
      return 'RETRY'
    }
  }
}