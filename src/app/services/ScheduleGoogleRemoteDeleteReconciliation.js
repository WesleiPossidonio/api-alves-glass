import Database from '../../database/index.js'
import ScheduleRepository from '../repositories/ScheduleRepository.js'
import { googleMappingLock, googleDestinationAuthorized } from './ScheduleGoogleAuthorizationService.js'
import { ScheduleGoogleCalendarAdapter } from './ScheduleGoogleCalendarAdapter.js'
import { calendarCampaignConfig, isCampaignCalendarAdapter } from './ScheduleGoogleCalendarCampaign.js'

const target = '40465f86-5a64-4b43-aa80-f3a77db10ba1'
const consumer = 'schedule-google-remote-v1'
const deny = (code, status = 409) => { throw Object.assign(new Error(code), { code, status }) }

// Explicit one-operation administrative entrypoint. No broker or remote write is reachable here.
export function createRemoteDeleteReconciliation({ database = Database, repository = new ScheduleRepository(),
  operationId: authorizedOperationId = target,
  mappingLock = googleMappingLock, destinationAuthorized = googleDestinationAuthorized,
  authorizeAdapter = (adapter, config, env) => {
    const approved = calendarCampaignConfig(env)
    if (config?.mode !== approved.mode || config.calendarId !== approved.calendarId ||
      config.authorizationRef !== approved.authorizationRef ||
      adapter?.constructor !== ScheduleGoogleCalendarAdapter || !isCampaignCalendarAdapter(adapter) ||
      adapter.allowed.size !== 1 || !adapter.allowed.has(approved.calendarId) ||
      process.env.NODE_ENV !== 'test' || process.env.DB_DATABASE !== 'feature006_test' ||
      process.env.SCHEDULE_GOOGLE_CAMPAIGN_APPROVED !== '1') deny('googleRemoteBlocked', 403)
    return approved
  } } = {}) {
  const m = database.models
  async function inspect(operationId, actorId, transaction, lock) {
    const [actor] = await repository.lockUsers([actorId], transaction)
    if (actor?.role !== 'admin' || actor.status_users !== 'active') deny('forbidden', 403)
    const initial = await m.CalendarOperation.findByPk(operationId, { transaction })
    if (!initial || initial.provider !== 'GOOGLE' || initial.delivery_mode !== 'GOOGLE_REMOTE' ||
      initial.action !== 'DELETE') deny('operationNotFound', 404)
    const initialLink = await m.CalendarLink.findByPk(initial.appointment_id, { transaction })
    if (!initialLink) deny('googleDestinationMismatch')
    await mappingLock(initialLink.sector_id, transaction)
    const options = { transaction, ...(lock ? { lock: transaction.LOCK.UPDATE } : {}) }
    const op = await m.CalendarOperation.findByPk(operationId, options)
    if (!op) deny('operationNotFound', 404)
    const link = await m.CalendarLink.findByPk(op.appointment_id, options)
    const out = await m.ScheduleOutbox.findOne({ where: { operation_id: operationId, provider: 'GOOGLE' }, ...options })
    const attempt = await m.ScheduleGoogleRemoteAttempt.findOne({ where: { operation_id: operationId }, ...options })
    const receipt = out && await m.ScheduleDeliveryReceipt.findOne({ where: { operation_id: op.id }, transaction })
    const appointment = await m.Appointment.findByPk(op.appointment_id, { transaction })
    const latest = await m.CalendarOperation.findOne({ where: { appointment_id: op.appointment_id,
      provider: 'GOOGLE' }, order: [['appointment_version', 'DESC'], ['created_at', 'DESC']], transaction })
    // The same sector mapping lock is taken by destination changes and intent writers.
    const mapping = await m.ScheduleSectorCalendarMapping.findByPk(link?.sector_id, { transaction })
    if (op.provider !== 'GOOGLE' || op.delivery_mode !== 'GOOGLE_REMOTE' || op.action !== 'DELETE' ||
      op.rendered_payload?.status !== 'CANCELLED' || !out || !attempt || !link || !appointment ||
      out.provider !== 'GOOGLE' || out.delivery_mode !== 'GOOGLE_REMOTE' ||
      out.operation_id !== op.id || attempt.operation_id !== op.id ||
      attempt.message_event_id !== out.message_event_id ||
      attempt.calendar_id !== op.rendered_payload.calendarId ||
      attempt.event_id !== op.rendered_payload.eventId ||
      link.provider !== 'GOOGLE' || link.sector_id !== initialLink.sector_id ||
      appointment.sector_id !== link.sector_id || link.calendar_id !== attempt.calendar_id ||
      link.google_event_id !== attempt.event_id || !await destinationAuthorized(link, transaction) ||
      !mapping || Number(mapping.version) !== Number(attempt.mapping_version) ||
      latest?.id !== op.id || Number(appointment.version) !== Number(op.appointment_version) ||
      !link.last_confirmed_operation_id)
      deny('googleDestinationMismatch')
    if (receipt) {
      if (receipt.consumer === consumer && receipt.operation_id === op.id &&
        receipt.attempt_id === attempt.id && receipt.outcome === 'SYNCED' &&
        attempt.state === 'CONFIRMED' && op.state === 'SYNCED' && out.status === 'PUBLISHED' &&
        link.last_confirmed_operation_id === op.id) return { state: 'SYNCED', op, out, attempt, link }
      deny('googleReceiptConflict')
    }
    if (op.state !== 'REPAIR_NEEDED' || out.status !== 'REPAIR_NEEDED' ||
      op.last_error_code !== 'GOOGLE_UNVERIFIED_RESULT' || attempt.state !== 'UNCERTAIN' ||
      attempt.reason !== 'GOOGLE_UNVERIFIED_RESULT' || out.locked_by || out.locked_until)
      deny('reconciliationNotRequired')
    return { state: 'REPAIR_NEEDED', op, out, attempt, link }
  }

  return async function reconcile({ actorId, operationId, confirmation, adapter, config, env = process.env,
    afterRead } = {}) {
    if (operationId !== authorizedOperationId || confirmation !== `CONFIRMO DELETE GOOGLE_REMOTE ${authorizedOperationId}`)
      deny('reconciliationAuthorizationRequired', 403)
    const approved = authorizeAdapter(adapter, config, env)
    const first = await repository.transaction(t => inspect(operationId, actorId, t, false))
    if (first.state === 'SYNCED') return { state: 'SYNCED', operationId }
    const captured = { attemptId: first.attempt.id, calendarId: first.attempt.calendar_id,
      eventId: first.attempt.event_id, messageEventId: first.out.message_event_id,
      sectorId: first.link.sector_id, mappingVersion: first.attempt.mapping_version }
    if (captured.calendarId !== approved.calendarId) deny('googleDestinationMismatch')
    // Only events.get; 404, active events and cancelled recurring exceptions never confirm.
    let proof
    try { proof = await adapter.readDeleteTombstone(captured.calendarId, captured.eventId) }
    catch { deny('googleEffectUncertain') }
    if (proof !== true) deny('googleEffectUncertain')
    await afterRead?.()
    return repository.transaction(async transaction => {
      const current = await inspect(operationId, actorId, transaction, true)
      if (current.state === 'SYNCED') return { state: 'SYNCED', operationId }
      if (current.attempt.id !== captured.attemptId ||
        current.attempt.calendar_id !== captured.calendarId ||
        current.attempt.event_id !== captured.eventId ||
        current.out.message_event_id !== captured.messageEventId ||
        current.link.sector_id !== captured.sectorId ||
        Number(current.attempt.mapping_version) !== Number(captured.mappingVersion)) deny('googleDestinationMismatch')
      const { op, out, attempt, link } = current
      await m.ScheduleDeliveryReceipt.create({ consumer, message_event_id: out.message_event_id,
        operation_id: op.id, provider: 'GOOGLE', attempt_id: attempt.id, outcome: 'SYNCED' }, { transaction })
      await attempt.update({ state: 'CONFIRMED', reason: null, updated_at: new Date() }, { transaction })
      await op.update({ state: 'SYNCED', last_error_code: null }, { transaction })
      await out.update({ status: 'PUBLISHED', locked_by: null, locked_until: null, last_error: null }, { transaction })
      await link.update({ sync_state: 'SYNCED', last_confirmed_operation_id: op.id, last_error_code: null }, { transaction })
      await repository.auditBatch(actorId, 'SCHEDULE_GOOGLE_REMOTE_DELETE_RECONCILED',
        { operationId, attemptId: attempt.id, appointmentId: op.appointment_id,
          sectorId: link.sector_id, calendarId: link.calendar_id, eventId: attempt.event_id,
          evidence: 'CORRELATED_NONRECURRING_CANCELLED_TOMBSTONE' }, transaction)
      return { state: 'SYNCED', operationId }
    })
  }
}

export const reconcileRemoteDelete = createRemoteDeleteReconciliation()