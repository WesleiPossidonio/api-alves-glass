import { randomUUID } from 'node:crypto'
import { isDeepStrictEqual } from 'node:util'
import Database from '../../database/index.js'
import ScheduleRepository from '../repositories/ScheduleRepository.js'
import { ScheduleGoogleSimulatedAdapter } from './ScheduleGoogleSimulatedAdapter.js'

const m = Database.models
const repo = new ScheduleRepository()
const fail = (code, status) => { throw Object.assign(new Error(code), { code, status }) }
export const googleMappingLock = async (sectorId, transaction) => Database.connection.query(
  'SELECT pg_advisory_xact_lock(hashtextextended(:scope,0))', {
    replacements: { scope: `schedule:calendar:mapping:${sectorId}` }, transaction })

// Called with the per-sector lock, in the SAME transaction as the simulated effect and receipt.
export async function googleDestinationAuthorized(link, transaction) {
  const mapping = await m.ScheduleSectorCalendarMapping.findByPk(link.sector_id, { transaction })
  return mapping?.state === 'PREPARED' && mapping.calendar_id === link.calendar_id
}

export async function suspendGoogleIntent(op, outbox, link, reason, transaction) {
  if (op.state === 'SIMULATED' || op.state === 'SYNCED' || op.state === 'OBSOLETE') return false
  if (op.state === 'REPAIR_NEEDED' || op.last_error_code === 'DELIVERY_UNCERTAIN' ||
    op.delivery_mode === 'GOOGLE_REMOTE' && ['AUTHORIZED', 'IN_FLIGHT', 'VERIFYING', 'UNCERTAIN'].includes(op.state)) {
    if (op.state !== 'REPAIR_NEEDED') {
      await op.update({ state: 'REPAIR_NEEDED', last_error_code: op.delivery_mode === 'GOOGLE_REMOTE'
        ? 'GOOGLE_REVOKED_IN_FLIGHT' : 'UNCERTAIN_SIMULATED_EFFECT' }, { transaction })
      await outbox.update({ status: 'REPAIR_NEEDED', locked_by: null, locked_until: null,
        last_error: op.delivery_mode === 'GOOGLE_REMOTE' ? 'GOOGLE_REVOKED_IN_FLIGHT' : 'UNCERTAIN_SIMULATED_EFFECT' }, { transaction })
    }
    return false // uncertainty must never be misclassified as a never-delivered intent
  }
  if (op.state === 'SUSPENDED') return false
  const decisionId = randomUUID()
  await op.update({ state: 'SUSPENDED', suspended_at: new Date(), suspension_reason: reason,
    suspension_decision_id: decisionId, last_error_code: reason }, { transaction })
  await outbox.update({ status: 'SUSPENDED', locked_by: null, locked_until: null, last_error: reason }, { transaction })
  await repo.auditBatch(op.actor_user_id, 'SCHEDULE_GOOGLE_INTENT_SUSPENDED',
    { operationId: op.id, appointmentId: op.appointment_id, sectorId: link.sector_id,
      calendarId: link.calendar_id, reason, decisionId }, transaction)
  return true
}

export async function suspendPendingGoogleIntents(sectorId, calendarId, reason, transaction) {
  const links = await m.CalendarLink.findAll({ where: { provider: 'GOOGLE', sector_id: sectorId,
    calendar_id: calendarId }, transaction })
  for (const link of links) {
    const operations = await m.CalendarOperation.findAll({ where: { provider: 'GOOGLE', appointment_id: link.appointment_id },
      transaction, order: [['appointment_version', 'ASC']] })
    for (const op of operations) {
      const outbox = await m.ScheduleOutbox.findOne({ where: { operation_id: op.id, provider: 'GOOGLE' }, transaction })
      if (outbox) await suspendGoogleIntent(op, outbox, link, reason, transaction)
    }
  }
}

// Idempotent and deliberately SAME captured destination only. No migration or replay to another calendar.
export async function resumeGoogleIntent({ actorId, operationId, decisionId }) {
  if (!operationId || !decisionId) fail('invalidInput', 400)
  return repo.transaction(async transaction => {
    const [actor] = await repo.lockUsers([actorId], transaction)
    if (actor?.role !== 'admin' || actor.status_users !== 'active') fail('forbidden', 403)
    const initial = await m.CalendarOperation.findByPk(operationId, { transaction })
    if (!initial || initial.provider !== 'GOOGLE' || initial.delivery_mode !== 'GOOGLE_SIMULATED') fail('operationNotFound', 404)
    const link = await m.CalendarLink.findByPk(initial.appointment_id, { transaction })
    await googleMappingLock(link.sector_id, transaction)
    const op = await m.CalendarOperation.findByPk(operationId, { transaction, lock: transaction.LOCK.UPDATE })
    const outbox = await m.ScheduleOutbox.findOne({ where: { operation_id: operationId, provider: 'GOOGLE' },
      transaction, lock: transaction.LOCK.UPDATE })
    if (!outbox || !link || op.suspension_decision_id !== decisionId) fail('suspensionDecisionMismatch', 409)
    if (op.delivery_mode === 'GOOGLE_REMOTE') fail('googleRemoteResumeNotApproved', 409)
    if (!await googleDestinationAuthorized(link, transaction)) fail('googleDestinationRevoked', 409)
    const latest = await m.CalendarOperation.findOne({ where: { appointment_id: link.appointment_id,
      provider: 'GOOGLE' }, order: [['appointment_version', 'DESC']], transaction })
    if (latest.id !== op.id) fail('obsoleteIntent', 409)
    if (op.state === 'PENDING' && outbox.status === 'PENDING' && op.suspended_at) return { state: 'PENDING', operationId }
    if (op.state !== 'SUSPENDED' || outbox.status !== 'SUSPENDED') fail('suspensionDecisionMismatch', 409)
    await op.update({ state: 'PENDING', last_error_code: null }, { transaction })
    await outbox.update({ status: 'PENDING', available_at: new Date(), last_error: null }, { transaction })
    await repo.auditBatch(actorId, 'SCHEDULE_GOOGLE_INTENT_RESUMED',
      { operationId, decisionId, appointmentId: link.appointment_id, sectorId: link.sector_id,
        calendarId: link.calendar_id }, transaction)
    return { state: 'PENDING', operationId }
  })
}

export async function reconcileUncertainGoogleSimulation({ actorId, operationId,
  adapter = new ScheduleGoogleSimulatedAdapter() }) {
  if (adapter?.constructor !== ScheduleGoogleSimulatedAdapter) fail('googleRemoteBlocked', 403)
  return repo.transaction(async transaction => {
    const [actor] = await repo.lockUsers([actorId], transaction)
    if (actor?.role !== 'admin' || actor.status_users !== 'active') fail('forbidden', 403)
    const initial = await m.CalendarOperation.findByPk(operationId, { transaction })
    if (!initial || initial.provider !== 'GOOGLE') fail('operationNotFound', 404)
    const link = await m.CalendarLink.findByPk(initial.appointment_id, { transaction })
    await googleMappingLock(link.sector_id, transaction)
    const op = await m.CalendarOperation.findByPk(operationId, { transaction, lock: transaction.LOCK.UPDATE })
    const outbox = await m.ScheduleOutbox.findOne({ where: { operation_id: operationId, provider: 'GOOGLE' },
      transaction, lock: transaction.LOCK.UPDATE })
    if (op.delivery_mode !== 'GOOGLE_SIMULATED' || outbox?.delivery_mode !== 'GOOGLE_SIMULATED') fail('googleRemoteBlocked', 403)
    if (!outbox || op.state !== 'REPAIR_NEEDED' || outbox.status !== 'REPAIR_NEEDED') fail('reconciliationNotRequired', 409)
    if (!await googleDestinationAuthorized(link, transaction)) fail('googleDestinationRevoked', 409)
    const latest = await m.CalendarOperation.findOne({ where: { appointment_id: link.appointment_id,
      provider: 'GOOGLE' }, order: [['appointment_version', 'DESC']], transaction })
    if (latest.id !== op.id || op.rendered_payload.calendarId !== link.calendar_id ||
      op.rendered_payload.eventId !== link.google_event_id) fail('googleDestinationMismatch', 409)
    const expected = op.rendered_payload.status === 'CANCELLED' ? null : op.rendered_payload
    // A missing event is NOT proof that a cancellation was applied; require a separate decision.
    if (expected === null || !isDeepStrictEqual(await adapter.get(link.calendar_id, link.google_event_id), expected))
      fail('googleEffectUncertain', 409)
    await m.ScheduleDeliveryReceipt.create({ consumer: 'schedule-google-simulated-v1', provider: 'GOOGLE',
      message_event_id: outbox.message_event_id, operation_id: op.id, attempt_id: randomUUID(),
      outcome: 'SIMULATED' }, { transaction })
    await op.update({ state: 'SIMULATED', last_error_code: null }, { transaction })
    await outbox.update({ status: 'PUBLISHED', locked_until: null, locked_by: null,
      last_error: null }, { transaction })
    await link.update({ sync_state: 'SIMULATED', last_confirmed_operation_id: op.id,
      last_error_code: null }, { transaction })
    await repo.auditBatch(actorId, 'SCHEDULE_GOOGLE_SIMULATION_RECONCILED',
      { operationId, appointmentId: link.appointment_id, sectorId: link.sector_id,
        calendarId: link.calendar_id }, transaction)
    return { state: 'SIMULATED', operationId }
  })
}