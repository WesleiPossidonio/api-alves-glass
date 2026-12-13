import { isDeepStrictEqual } from 'node:util'
import Database from '../../database/index.js'
import ScheduleRepository from '../repositories/ScheduleRepository.js'
import { googleMappingLock, googleDestinationAuthorized } from './ScheduleGoogleAuthorizationService.js'
import { ScheduleGoogleCalendarAdapter } from './ScheduleGoogleCalendarAdapter.js'
import { assertRemoteTestGate } from './ScheduleGoogleRemoteDeliveryService.js'

const safeError = error => /^[A-Z][A-Z0-9_]{0,63}$/.test(error?.code ?? '')
  ? error.code : 'GOOGLE_RECONCILIATION_UNCERTAIN'

// Explicit, opt-in inspection of a previously confirmed event. This is not a
// polling worker and never imports remote edits into the authoritative appointment.
export function createScheduleCalendarReconciliationService({ database = Database,
  repository = new ScheduleRepository(), authorize = assertRemoteTestGate } = {}) {
  const m = database.models
  return {
    async inspect({ operationId, config, adapter, env = process.env }) {
      authorize(config, adapter, env)
      if (adapter?.constructor !== ScheduleGoogleCalendarAdapter) throw new Error('GOOGLE_RECONCILIATION_NOT_AUTHORIZED')
      const initial = await m.CalendarOperation.findByPk(operationId)
      if (!initial || initial.provider !== 'GOOGLE' || initial.delivery_mode !== 'GOOGLE_REMOTE')
        throw new Error('GOOGLE_RECONCILIATION_OPERATION_NOT_FOUND')
      const initialLink = await m.CalendarLink.findByPk(initial.appointment_id)
      if (!initialLink) throw new Error('GOOGLE_RECONCILIATION_DESTINATION_MISMATCH')

      // Serialize with mapping changes and intent writers, including while the remote
      // read/write is in flight. A crashed process rolls back the lock; the next GET
      // proves whether the effect happened before it tries the same preallocated ID.
      return database.connection.transaction(async transaction => {
        await googleMappingLock(initialLink.sector_id, transaction)
        const link = await m.CalendarLink.findByPk(initial.appointment_id,
          { transaction, lock: transaction.LOCK.UPDATE })
        const op = await m.CalendarOperation.findByPk(operationId, { transaction })
        const appointment = await m.Appointment.findByPk(initial.appointment_id, { transaction })
        const newest = await m.CalendarOperation.findOne({ where: { appointment_id: initial.appointment_id,
          provider: 'GOOGLE' }, order: [['appointment_version', 'DESC']], transaction })
        const receipt = await m.ScheduleDeliveryReceipt.findOne({ where: {
          operation_id: operationId, provider: 'GOOGLE', consumer: 'schedule-google-remote-v1',
          outcome: 'SYNCED' }, transaction })
        const mapping = await m.ScheduleSectorCalendarMapping.findByPk(initialLink.sector_id, { transaction })
        const payload = op?.rendered_payload
        if (!appointment || !link || !op || newest?.id !== op.id ||
          Number(appointment.version) !== Number(op.appointment_version) ||
          link.provider !== 'GOOGLE' || link.sector_id !== initialLink.sector_id ||
          appointment.sector_id !== link.sector_id || !receipt ||
          link.last_confirmed_operation_id !== op.id || op.state !== 'SYNCED' ||
          mapping?.state !== 'PREPARED' || !await googleDestinationAuthorized(link, transaction) ||
          !payload || payload.calendarId !== link.calendar_id ||
          payload.eventId !== link.google_event_id || !adapter.allowed.has(link.calendar_id) ||
          !['SYNCED', 'ERROR'].includes(link.sync_state))
          throw new Error('GOOGLE_RECONCILIATION_DESTINATION_MISMATCH')

        const audit = (action, code) => repository.auditBatch(op.actor_user_id, action,
          { operationId, appointmentId: appointment.id, sectorId: link.sector_id, code }, transaction)
        const park = async code => {
          await link.update({ sync_state: 'ERROR', last_error_code: code }, { transaction })
          await audit('SCHEDULE_GOOGLE_DIVERGENCE_ALERT', code)
          return { state: 'REPAIR_NEEDED', code }
        }
        // Cancellation requires a correlated tombstone, never treat a bare 404 as
        // proof of deletion. It is deliberately outside this active-event repair.
        if (payload.status !== 'CONFIRMED') return park('GOOGLE_RECONCILIATION_CANCEL_UNPROVEN')
        try {
          const current = await adapter.get(link.calendar_id, link.google_event_id)
          if (isDeepStrictEqual(current, payload)) {
            if (link.sync_state !== 'SYNCED' || link.last_error_code) {
              await link.update({ sync_state: 'SYNCED', last_error_code: null }, { transaction })
              await audit('SCHEDULE_GOOGLE_DIVERGENCE_RECOVERED', 'GOOGLE_MATCHED_AFTER_RETRY')
            }
            return { state: 'MATCHED' }
          }
          // Record the observation before attempting a write. A failed update or
          // ambiguous identity remains visible via the existing admin observability.
          await link.update({ sync_state: 'ERROR', last_error_code: current
            ? 'GOOGLE_REMOTE_EVENT_CHANGED' : 'GOOGLE_REMOTE_EVENT_MISSING' }, { transaction })
          await audit('SCHEDULE_GOOGLE_DIVERGENCE_DETECTED', current
            ? 'GOOGLE_REMOTE_EVENT_CHANGED' : 'GOOGLE_REMOTE_EVENT_MISSING')
          // Once an event has been confirmed, a bare 404 is not sufficient to
          // distinguish an external deletion from lost access or a cancelled
          // tombstone. Never INSERT on that ambiguous observation.
          if (!current) return park('GOOGLE_REMOTE_EVENT_MISSING')
          await adapter.apply(payload)
          if (!isDeepStrictEqual(await adapter.get(link.calendar_id, link.google_event_id), payload))
            return park('GOOGLE_UNVERIFIED_RESULT')
          await link.update({ sync_state: 'SYNCED', last_error_code: null }, { transaction })
          await audit('SCHEDULE_GOOGLE_DIVERGENCE_REPAIRED', current
            ? 'GOOGLE_REMOTE_EVENT_CHANGED' : 'GOOGLE_REMOTE_EVENT_MISSING')
          return { state: 'REPAIRED' }
        } catch (error) {
          return park(safeError(error))
        }
      })
    },
  }
}

export const scheduleCalendarReconciliationService = createScheduleCalendarReconciliationService()