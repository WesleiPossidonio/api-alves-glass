import { randomUUID } from 'node:crypto'
import { isDeepStrictEqual } from 'node:util'
import { QueryTypes } from 'sequelize'
import Database from '../../database/index.js'
import { createCqrsConnections } from '../../config/cqrs.js'
import ScheduleRepository from '../repositories/ScheduleRepository.js'
import { ScheduleGoogleCalendarAdapter } from './ScheduleGoogleCalendarAdapter.js'
import { ScheduleGoogleRemoteFakeClient } from './ScheduleGoogleRemoteFakeClient.js'
import { calendarCampaignConfig, isCampaignCalendarAdapter } from './ScheduleGoogleCalendarCampaign.js'
import { googleMappingLock, googleDestinationAuthorized, suspendGoogleIntent } from './ScheduleGoogleAuthorizationService.js'

const db = Database.connection
const m = Database.models
const repo = new ScheduleRepository()
const QUEUE = 'alves.schedule.delivery.google.remote.v1'
const EXCHANGE = 'alves.schedule.events.v1'
const ROUTING = 'schedule.google.remote.v1'
const CONSUMER = 'schedule-google-remote-v1'
const delay = n => Math.min(60000, 1000 * 2 ** Math.min(n, 6))
export const GOOGLE_REMOTE_QUEUE = QUEUE
const validCampaignOperations = ids => Array.isArray(ids) && ids.length > 0 && ids.length <= 3 &&
  new Set(ids).size === ids.length && ids.every(id => typeof id === 'string' &&
    /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(id))

export function remoteTestConfig(env = process.env) {
  const disposable = env.SCHEDULE_REMOTE_EPHEMERAL_APPROVED === '1' &&
    env.DB_DATABASE === 'feature006_t044_t046_ephemeral' && env.DB_PORT === '55444'
  if (env.NODE_ENV !== 'test' || env.SCHEDULE_DELIVERY_MODE !== 'google-remote' ||
    env.SCHEDULE_GOOGLE_REMOTE_ENABLED !== '1' || env.SCHEDULE_GOOGLE_REMOTE_APPROVED !== '1' ||
    env.SCHEDULE_GOOGLE_SIMULATION_APPROVED === '1' ||
    !(disposable || env.DB_DATABASE === 'feature006_test' && env.DB_PORT === '5433') ||
    env.DB_HOST !== '127.0.0.1' ||
    !env.RABBITMQ_URL) throw new Error('GOOGLE_REMOTE_TEST_GATE_CLOSED')
  const url = new URL(env.RABBITMQ_URL)
  if (url.protocol !== 'amqp:' || url.hostname !== '127.0.0.1' ||
    url.port !== (disposable ? '55673' : '55672'))
    throw new Error('GOOGLE_REMOTE_TEST_BROKER_REQUIRED')
  if (!env.SCHEDULE_GOOGLE_ALLOWED_CALENDARS?.split(',').every(id => id.trim() &&
    !id.trim().startsWith('local:') && !/[\s/]/.test(id.trim())))
    throw new Error('GOOGLE_REMOTE_ALLOWLIST_REQUIRED')
  return { mode: 'google-remote-test', allowedCalendarIds: env.SCHEDULE_GOOGLE_ALLOWED_CALENDARS.split(',').map(id => id.trim()),
    rabbitmqUrl: url.href }
}

export function assertRemoteTestGate(config, adapter, env) {
  const campaign = config?.mode === 'google-remote-campaign'
  const verified = campaign ? calendarCampaignConfig(env) : remoteTestConfig(env)
  if (config?.mode !== verified.mode || config.rabbitmqUrl !== verified.rabbitmqUrl ||
    !isDeepStrictEqual(config.allowedCalendarIds, verified.allowedCalendarIds) ||
    process.env.NODE_ENV !== 'test' ||
    process.env.DB_DATABASE !== env.DB_DATABASE || process.env.DB_HOST !== env.DB_HOST ||
    process.env.DB_PORT !== env.DB_PORT || process.env.RABBITMQ_URL !== env.RABBITMQ_URL ||
    (campaign && (process.env.SCHEDULE_GOOGLE_CAMPAIGN_APPROVED !== '1' ||
      process.env.SCHEDULE_DELIVERY_MODE !== 'google-remote' ||
      process.env.SCHEDULE_GOOGLE_REMOTE_ENABLED !== '1' ||
      process.env.SCHEDULE_GOOGLE_REMOTE_APPROVED !== '1' ||
      process.env.SCHEDULE_GOOGLE_CAPTURE_MODE !== 'remote' ||
      process.env.SCHEDULE_GOOGLE_SIMULATION_APPROVED === '1' ||
      process.env.SCHEDULE_GOOGLE_ALLOWED_CALENDARS !== verified.calendarId ||
      process.env.SCHEDULE_GOOGLE_TEST_CALENDAR_ID !== verified.calendarId ||
      process.env.GOOGLE_CALENDAR_ID_VIDRACARIA !== env.GOOGLE_CALENDAR_ID_VIDRACARIA ||
      process.env.GOOGLE_CALENDAR_ID_MARCENARIA !== env.GOOGLE_CALENDAR_ID_MARCENARIA ||
      process.env.SCHEDULE_GOOGLE_CAMPAIGN_AUTHORIZATION_REF !== verified.authorizationRef)) ||
    adapter?.constructor !== ScheduleGoogleCalendarAdapter ||
    adapter.allowed?.size !== verified.allowedCalendarIds.length ||
    verified.allowedCalendarIds.some(id => !adapter.allowed.has(id)) ||
    (campaign ? (config.calendarId !== verified.calendarId ||
      config.authorizationRef !== verified.authorizationRef || !isCampaignCalendarAdapter(adapter)) :
      (adapter.remoteTestClient?.constructor !== ScheduleGoogleRemoteFakeClient ||
        adapter.events !== adapter.remoteTestClient.events ||
        adapter.calendars !== adapter.remoteTestClient.calendars)))
    throw new Error('GOOGLE_REMOTE_TEST_GATE_CLOSED')
}

function remoteTestScope(config, operationIds) {
  if (operationIds === undefined) return null
  if (config.mode !== 'google-remote-test' || !validCampaignOperations(operationIds))
    throw new Error('GOOGLE_REMOTE_TEST_SCOPE_DENIED')
  return { operationIds, exchange: `${EXCHANGE}.e2e.remote.${operationIds[0]}`,
    queue: `${QUEUE}.e2e.${operationIds[0]}` }
}

async function topology(channel, scope) {
  await channel.assertExchange(scope?.exchange ?? EXCHANGE, 'topic', { durable: true })
  await channel.assertQueue(scope?.queue ?? QUEUE, { durable: true, arguments: { 'x-queue-type': 'quorum' } })
  await channel.bindQueue(scope?.queue ?? QUEUE, scope?.exchange ?? EXCHANGE, ROUTING)
}

export class ScheduleGoogleRemotePublisher {
  constructor({ config, adapter, env = process.env, connections = createCqrsConnections(),
    workerId = randomUUID(), campaignSectorId, campaignOperationIds, testOperationIds } = {}) {
    assertRemoteTestGate(config, adapter, env)
    if (config.mode === 'google-remote-campaign' && (!campaignSectorId ||
      !validCampaignOperations(campaignOperationIds))) throw new Error('GOOGLE_CALENDAR_CAMPAIGN_OPERATIONS_REQUIRED')
    this.connections = connections; this.workerId = workerId
    this.campaignSectorId = campaignSectorId; this.campaignOperationIds = campaignOperationIds
    this.scope = remoteTestScope(config, testOperationIds)
  }
  async publishBatch() {
    const channel = await (await this.connections.getRabbitConnection()).createConfirmChannel()
    try {
      await topology(channel, this.scope)
      await db.query(`UPDATE schedule_outbox o SET status='PENDING', available_at=now()
        WHERE provider='GOOGLE' AND delivery_mode='GOOGLE_REMOTE' AND status='PUBLISHED'
          AND available_at < now() - interval '30 seconds'
          AND EXISTS (SELECT 1 FROM schedule_calendar_operations op WHERE op.id=o.operation_id AND op.state IN ('PENDING','UNCERTAIN','IN_FLIGHT'))
          AND (:sectorId IS NULL OR EXISTS (SELECT 1 FROM schedule_calendar_operations op
            JOIN schedule_calendar_links l ON l.appointment_id=op.appointment_id
            WHERE op.id=o.operation_id AND l.sector_id=:sectorId))
          AND (:campaign IS FALSE OR o.operation_id IN (:operationIds))
          AND (:testScoped IS FALSE OR o.operation_id IN (:testOperationIds))
          AND NOT EXISTS (SELECT 1 FROM schedule_delivery_receipts r WHERE r.message_event_id=o.message_event_id AND r.consumer=:consumer)`,
      { replacements: { consumer: CONSUMER, sectorId: this.campaignSectorId ?? null,
        campaign: !!this.campaignSectorId, operationIds: this.campaignOperationIds ?? ['00000000-0000-0000-0000-000000000000'],
        testScoped: !!this.scope, testOperationIds: this.scope?.operationIds ?? ['00000000-0000-0000-0000-000000000000'] } })
      const rows = await db.transaction(transaction => db.query(`WITH due AS (
        SELECT message_event_id FROM schedule_outbox o WHERE provider='GOOGLE' AND delivery_mode='GOOGLE_REMOTE'
          AND (status='PENDING' OR (status='LEASED' AND locked_until < now())) AND available_at <= now()
          AND EXISTS (SELECT 1 FROM schedule_calendar_operations op WHERE op.id=o.operation_id AND op.state IN ('PENDING','UNCERTAIN','IN_FLIGHT'))
          AND (:sectorId IS NULL OR EXISTS (SELECT 1 FROM schedule_calendar_operations op
            JOIN schedule_calendar_links l ON l.appointment_id=op.appointment_id
            WHERE op.id=o.operation_id AND l.sector_id=:sectorId))
          AND (:campaign IS FALSE OR o.operation_id IN (:operationIds))
          AND (:testScoped IS FALSE OR o.operation_id IN (:testOperationIds))
          ORDER BY available_at LIMIT 20 FOR UPDATE SKIP LOCKED)
        UPDATE schedule_outbox o SET status='LEASED', locked_by=:worker, locked_until=now()+interval '30 seconds',
          attempts=attempts+1 FROM due WHERE o.message_event_id=due.message_event_id RETURNING o.*`,
      { replacements: { worker: this.workerId, sectorId: this.campaignSectorId ?? null,
          campaign: !!this.campaignSectorId,
          operationIds: this.campaignOperationIds ?? ['00000000-0000-0000-0000-000000000000'],
          testScoped: !!this.scope, testOperationIds: this.scope?.operationIds ?? ['00000000-0000-0000-0000-000000000000'] },
        type: QueryTypes.SELECT, transaction }))
      for (const row of rows) {
        try {
          await new Promise((resolve, reject) => channel.publish(this.scope?.exchange ?? EXCHANGE, ROUTING,
            Buffer.from(JSON.stringify({ deliveryMode: 'GOOGLE_REMOTE', provider: 'GOOGLE',
              messageEventId: row.message_event_id, operationId: row.operation_id })),
            { persistent: true, contentType: 'application/json', messageId: row.message_event_id, mandatory: true },
            error => error ? reject(error) : resolve()))
          await m.ScheduleOutbox.update({ status: 'PUBLISHED', locked_by: null, locked_until: null,
            available_at: new Date() }, { where: { message_event_id: row.message_event_id,
              status: 'LEASED', locked_by: this.workerId, delivery_mode: 'GOOGLE_REMOTE' } })
        } catch {
          await m.ScheduleOutbox.update({ status: 'PENDING', locked_by: null, locked_until: null,
            available_at: new Date(Date.now() + delay(row.attempts)), last_error: 'BROKER_UNAVAILABLE' },
          { where: { message_event_id: row.message_event_id, status: 'LEASED', locked_by: this.workerId } })
        }
      }
      return rows.length
    } finally { await channel.close().catch(() => {}) }
  }
}

export class ScheduleGoogleRemoteWorker {
  constructor({ config, adapter, env = process.env, connections = createCqrsConnections(),
    afterAuthorization, afterEffect, afterVerification, afterReceipt,
    campaignSectorId, campaignOperationIds, testOperationIds } = {}) {
    assertRemoteTestGate(config, adapter, env)
    if (config.mode === 'google-remote-campaign' && (!campaignSectorId ||
      !validCampaignOperations(campaignOperationIds))) throw new Error('GOOGLE_CALENDAR_CAMPAIGN_OPERATIONS_REQUIRED')
    this.adapter = adapter; this.connections = connections
    this.campaignSectorId = campaignSectorId; this.campaignOperationIds = campaignOperationIds
    this.scope = remoteTestScope(config, testOperationIds)
    this.afterAuthorization = afterAuthorization; this.afterEffect = afterEffect
    this.afterVerification = afterVerification; this.afterReceipt = afterReceipt
    this.inFlight = new Set()
  }
  async start() {
    const channel = await (await this.connections.getRabbitConnection()).createChannel()
    try {
      await topology(channel, this.scope); await channel.prefetch(1)
      const { consumerTag } = await channel.consume(this.scope?.queue ?? QUEUE, message => {
        if (!message) return
        const task = this.handle(channel, message)
        this.inFlight.add(task)
        task.finally(() => this.inFlight.delete(task)).catch(() => {})
      }, { noAck: false })
      this.channel = channel; this.consumerTag = consumerTag
    } catch (error) { await channel.close().catch(() => {}); throw error }
  }
  async stop() {
    if (this.channel && this.consumerTag) await this.channel.cancel(this.consumerTag).catch(() => {})
    await Promise.allSettled([...this.inFlight])
    await this.channel?.close().catch(() => {})
    this.channel = null; this.consumerTag = null
  }
  async process(envelope, attemptId = randomUUID()) {
    if (envelope?.provider !== 'GOOGLE' || envelope.deliveryMode !== 'GOOGLE_REMOTE')
      throw new Error('GOOGLE_REMOTE_MODE_MISMATCH')
    const { operationId, messageEventId } = envelope
    if (this.scope && !this.scope.operationIds.includes(operationId))
      throw new Error('GOOGLE_REMOTE_TEST_SCOPE_DENIED')
    if (this.campaignSectorId && !this.campaignOperationIds.includes(operationId))
      throw new Error('GOOGLE_CALENDAR_CAMPAIGN_OPERATION_MISMATCH')
    // Phase 1: durable authorization. Never call HTTP while holding a PG transaction.
    const claim = await db.transaction(async transaction => {
      const initial = await m.CalendarOperation.findByPk(operationId, { transaction })
      if (!initial || initial.delivery_mode !== 'GOOGLE_REMOTE') throw new Error('GOOGLE_REMOTE_MODE_MISMATCH')
      const link = await m.CalendarLink.findByPk(initial.appointment_id, { transaction })
      if (!link || link.provider !== 'GOOGLE') throw new Error('GOOGLE_REMOTE_DESTINATION_MISMATCH')
      if (this.campaignSectorId && link.sector_id !== this.campaignSectorId)
        throw new Error('GOOGLE_CALENDAR_CAMPAIGN_SECTOR_MISMATCH')
      await googleMappingLock(link.sector_id, transaction)
      const appointment = await m.Appointment.findByPk(initial.appointment_id, { transaction })
      if (appointment?.sector_id !== link.sector_id) throw new Error('GOOGLE_REMOTE_DESTINATION_MISMATCH')
      const op = await m.CalendarOperation.findByPk(operationId, { transaction, lock: transaction.LOCK.UPDATE })
      const out = await m.ScheduleOutbox.findByPk(messageEventId, { transaction, lock: transaction.LOCK.UPDATE })
      if (!out || out.operation_id !== op.id || out.delivery_mode !== 'GOOGLE_REMOTE')
        throw new Error('GOOGLE_REMOTE_MODE_MISMATCH')
      const receipt = await m.ScheduleDeliveryReceipt.findOne({ where: { consumer: CONSUMER,
        message_event_id: messageEventId, provider: 'GOOGLE' }, transaction })
      if (receipt) return { state: 'DUPLICATE' }
      if (op.state === 'SUSPENDED' || out.status === 'SUSPENDED') return { state: 'SUSPENDED' }
      if (op.state === 'REPAIR_NEEDED' || out.status === 'REPAIR_NEEDED' ||
        op.state === 'SYNCED' || op.state === 'OBSOLETE') return { state: op.state }
      if (!await googleDestinationAuthorized(link, transaction)) {
        await suspendGoogleIntent(op, out, link, 'DESTINATION_NOT_AUTHORIZED', transaction)
        return { state: 'SUSPENDED' }
      }
      if (op.rendered_payload.calendarId !== link.calendar_id || op.rendered_payload.eventId !== link.google_event_id ||
        !this.adapter.allowed.has(link.calendar_id)) throw new Error('GOOGLE_REMOTE_DESTINATION_MISMATCH')
      const newest = await m.CalendarOperation.findOne({ where: { appointment_id: op.appointment_id,
        provider: 'GOOGLE' }, order: [['appointment_version', 'DESC']], transaction })
      if (newest.id !== op.id) {
        await op.update({ state: 'OBSOLETE' }, { transaction })
        await out.update({ status: 'OBSOLETE' }, { transaction })
        return { state: 'OBSOLETE' }
      }
      let attempt = await m.ScheduleGoogleRemoteAttempt.findOne({ where: { operation_id: op.id }, transaction,
        lock: transaction.LOCK.UPDATE })
      if (attempt?.state === 'REVOKED') return { state: 'REPAIR_NEEDED' }
      if (attempt?.state === 'IN_FLIGHT' && attempt.updated_at > new Date(Date.now() - 30000))
        return { state: 'BUSY' }
      const mapping = await m.ScheduleSectorCalendarMapping.findByPk(link.sector_id, { transaction })
      if (!attempt) attempt = await m.ScheduleGoogleRemoteAttempt.create({ operation_id: op.id,
        message_event_id: messageEventId, mapping_version: mapping.version, calendar_id: link.calendar_id,
        event_id: link.google_event_id, state: 'AUTHORIZED' }, { transaction })
      if (attempt.calendar_id !== link.calendar_id || attempt.event_id !== link.google_event_id ||
        attempt.message_event_id !== messageEventId) throw new Error('GOOGLE_REMOTE_ATTEMPT_MISMATCH')
      await attempt.update({ state: 'IN_FLIGHT', mapping_version: mapping.version, reason: null,
        updated_at: new Date() }, { transaction })
      await op.update({ state: 'IN_FLIGHT' }, { transaction })
      await repo.auditBatch(op.actor_user_id, 'SCHEDULE_GOOGLE_REMOTE_AUTHORIZED',
        { operationId, attemptId: attempt.id, sectorId: link.sector_id, mappingVersion: mapping.version }, transaction)
      return { state: 'IN_FLIGHT', payload: op.rendered_payload, attemptId: attempt.id,
        mappingVersion: mapping.version, sectorId: link.sector_id, previousSynced: !!link.last_confirmed_operation_id }
    })
    if (claim.state !== 'IN_FLIGHT') return claim.state
    let externalAttempted = false
    try {
      await this.afterAuthorization?.()
      // Phase 2: a separate authorization barrier before the HTTP request. Revocation after
      // this barrier can overlap the external effect; it will park the attempt for reconciliation.
      const authorized = await db.transaction(async transaction => {
        await googleMappingLock(claim.sectorId, transaction)
        const mapping = await m.ScheduleSectorCalendarMapping.findByPk(claim.sectorId, { transaction })
        const op = await m.CalendarOperation.findByPk(operationId, { transaction })
        return mapping?.state === 'PREPARED' && mapping.calendar_id === claim.payload.calendarId &&
          Number(mapping.version) === Number(claim.mappingVersion) && op.state === 'IN_FLIGHT'
      })
      if (!authorized) {
        await db.transaction(async transaction => {
          await googleMappingLock(claim.sectorId, transaction)
          const attempt = await m.ScheduleGoogleRemoteAttempt.findByPk(claim.attemptId, { transaction, lock: transaction.LOCK.UPDATE })
          const op = await m.CalendarOperation.findByPk(operationId, { transaction, lock: transaction.LOCK.UPDATE })
          const out = await m.ScheduleOutbox.findByPk(messageEventId, { transaction, lock: transaction.LOCK.UPDATE })
          if (attempt.state !== 'CONFIRMED') {
            await attempt.update({ state: 'REVOKED', reason: 'DESTINATION_NOT_AUTHORIZED', updated_at: new Date() }, { transaction })
            if (op.state !== 'SUSPENDED') await op.update({ state: 'REPAIR_NEEDED', last_error_code: 'GOOGLE_REVOKED_IN_FLIGHT' }, { transaction })
            if (out.status !== 'SUSPENDED') await out.update({ status: 'REPAIR_NEEDED', last_error: 'GOOGLE_REVOKED_IN_FLIGHT' }, { transaction })
          }
        })
        return 'REVOKED'
      }
      const expected = claim.payload.status === 'CANCELLED' ? null : claim.payload
      let current = await this.adapter.get(claim.payload.calendarId, claim.payload.eventId)
      if (expected === null && !current) throw new Error('GOOGLE_CANCEL_UNPROVEN')
      if (!isDeepStrictEqual(current, expected)) {
        // A cancellation is verified only if this invocation observed the event before deletion.
        if (expected === null && !claim.previousSynced) throw new Error('GOOGLE_CANCEL_UNPROVEN')
        if (expected !== null && current && claim.previousSynced === false)
          throw new Error('GOOGLE_UNVERIFIED_RESULT')
        if (expected !== null && current && current.eventId !== expected.eventId)
          throw new Error('GOOGLE_AMBIGUOUS_IDENTITY')
        externalAttempted = true
        await this.adapter.apply(claim.payload)
        await this.afterEffect?.()
        current = await this.adapter.get(claim.payload.calendarId, claim.payload.eventId,
          { cancelledAsDeleted: expected === null })
      }
      if (!isDeepStrictEqual(current, expected) || expected === null && !claim.previousSynced)
        throw new Error('GOOGLE_UNVERIFIED_RESULT')
      await this.afterVerification?.()
      // Phase 3: revalidate mapping/version and latest intent before receipt and ACK.
      return await db.transaction(async transaction => {
        await googleMappingLock(claim.sectorId, transaction)
        const op = await m.CalendarOperation.findByPk(operationId, { transaction, lock: transaction.LOCK.UPDATE })
        const out = await m.ScheduleOutbox.findByPk(messageEventId, { transaction, lock: transaction.LOCK.UPDATE })
        const link = await m.CalendarLink.findByPk(op.appointment_id, { transaction, lock: transaction.LOCK.UPDATE })
        const attempt = await m.ScheduleGoogleRemoteAttempt.findByPk(claim.attemptId, { transaction, lock: transaction.LOCK.UPDATE })
        const mapping = await m.ScheduleSectorCalendarMapping.findByPk(claim.sectorId, { transaction })
        const newest = await m.CalendarOperation.findOne({ where: { appointment_id: op.appointment_id,
          provider: 'GOOGLE' }, order: [['appointment_version', 'DESC']], transaction })
        if (op.state !== 'IN_FLIGHT' || attempt.state !== 'IN_FLIGHT' || newest.id !== op.id ||
          mapping?.state !== 'PREPARED' || mapping.calendar_id !== link.calendar_id ||
          Number(mapping.version) !== Number(claim.mappingVersion)) {
          await attempt.update({ state: 'REVOKED', reason: 'GOOGLE_REVOKED_IN_FLIGHT', updated_at: new Date() }, { transaction })
          if (op.state !== 'SIMULATED') await op.update({ state: 'REPAIR_NEEDED', last_error_code: 'GOOGLE_REVOKED_IN_FLIGHT' }, { transaction })
          await out.update({ status: 'REPAIR_NEEDED', last_error: 'GOOGLE_REVOKED_IN_FLIGHT' }, { transaction })
          return 'REPAIR_NEEDED'
        }
        await m.ScheduleDeliveryReceipt.create({ consumer: CONSUMER, message_event_id: messageEventId,
          operation_id: op.id, provider: 'GOOGLE', attempt_id: attempt.id, outcome: 'SYNCED' }, { transaction })
        await attempt.update({ state: 'CONFIRMED', updated_at: new Date() }, { transaction })
        await op.update({ state: 'SYNCED', last_error_code: null }, { transaction })
        await out.update({ status: 'PUBLISHED', locked_by: null, locked_until: null, last_error: null }, { transaction })
        await link.update({ sync_state: 'SYNCED', last_confirmed_operation_id: op.id, last_error_code: null }, { transaction })
        await repo.auditBatch(op.actor_user_id, 'SCHEDULE_GOOGLE_REMOTE_CONFIRMED',
          { operationId, attemptId: attempt.id, sectorId: claim.sectorId }, transaction)
        return 'SYNCED'
      })
    } catch (error) {
      await db.transaction(async transaction => {
        await googleMappingLock(claim.sectorId, transaction)
        const op = await m.CalendarOperation.findByPk(operationId, { transaction, lock: transaction.LOCK.UPDATE })
        const out = await m.ScheduleOutbox.findByPk(messageEventId, { transaction, lock: transaction.LOCK.UPDATE })
        const attempt = await m.ScheduleGoogleRemoteAttempt.findByPk(claim.attemptId, { transaction, lock: transaction.LOCK.UPDATE })
        if (attempt?.state === 'CONFIRMED') return
        const code = ['GOOGLE_AUTH_REQUIRED', 'GOOGLE_ACCESS_DENIED', 'GOOGLE_CALENDAR_NOT_ALLOWED',
          'GOOGLE_AMBIGUOUS_IDENTITY', 'GOOGLE_EVENT_CONFLICT', 'GOOGLE_ETAG_CONFLICT',
          'GOOGLE_CANCEL_UNPROVEN', 'GOOGLE_UNVERIFIED_RESULT', 'GOOGLE_UNAVAILABLE',
          'GOOGLE_RATE_LIMIT', 'GOOGLE_UNCERTAIN'].includes(error?.code ?? error?.message)
          ? (error.code ?? error.message) : 'GOOGLE_RESULT_UNCERTAIN'
        const mapping = await m.ScheduleSectorCalendarMapping.findByPk(claim.sectorId, { transaction })
        const revoked = op.state !== 'IN_FLIGHT' || mapping?.state !== 'PREPARED' ||
          mapping.calendar_id !== claim.payload.calendarId || Number(mapping.version) !== Number(claim.mappingVersion)
        const retriable = !revoked && ['GOOGLE_RESULT_UNCERTAIN', 'GOOGLE_UNAVAILABLE', 'GOOGLE_RATE_LIMIT'].includes(code)
        await attempt.update({ state: revoked ? 'REVOKED' : 'UNCERTAIN', reason: code, updated_at: new Date() }, { transaction })
        await op.update({ state: retriable ? 'UNCERTAIN' : 'REPAIR_NEEDED', last_error_code: code,
          attempts: Number(op.attempts ?? 0) + 1 }, { transaction })
        await out.update({ status: retriable ? 'PENDING' : 'REPAIR_NEEDED', last_error: code,
          locked_by: null, locked_until: null, available_at: new Date(Date.now() + delay(Number(op.attempts ?? 0) + 1)) }, { transaction })
        await repo.auditBatch(op.actor_user_id, 'SCHEDULE_GOOGLE_REMOTE_REPAIR_NEEDED',
          { operationId, attemptId: attempt.id, code, externalAttempted }, transaction)
      })
      return 'REPAIR_NEEDED'
    }
  }
  async handle(channel, message) {
    if (!message) return
    let envelope
    try {
      envelope = JSON.parse(message.content.toString())
      const outcome = await this.process(envelope)
      // An uncertain attempt is already durable with SQL backoff. ACK this broker
      // copy; the existing publisher reclaims PENDING when available_at is due.
      // BUSY has no receipt, so PUBLISHED is reclaimed after its grace period.
      await this.afterReceipt?.()
      channel.ack(message)
      return outcome
    } catch {
      // An unknown DB outcome must not ACK. Closing the channel requeues the
      // message on reconnect instead of a tight nack(requeue=true) loop.
      try { await channel.close() } catch { /* broker re-delivers on disconnect */ }
      return 'RETRY'
    }
  }
}