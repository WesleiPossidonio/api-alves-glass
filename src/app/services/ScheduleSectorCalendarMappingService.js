import Database from '../../database/index.js'
import { scheduleRepository as repo, scheduleFail as fail, validScheduleId } from './AppointmentService.js'
import { googleMappingLock, suspendPendingGoogleIntents } from './ScheduleGoogleAuthorizationService.js'

const mappings = Database.models.ScheduleSectorCalendarMapping
const calendarIdPattern = /^[^\s/]{1,255}$/

export async function configuredCalendar(sectorId, transaction) {
  const row = await mappings.findByPk(sectorId, { transaction })
  return row?.state === 'PREPARED' ? row.calendar_id : null
}

// Preparation never enables Google delivery and never changes links already created.
export const scheduleSectorCalendarMappingService = {
  async put({ actorId, sectorId, calendarId, version }) {
    if (!validScheduleId(sectorId) || !calendarIdPattern.test(calendarId ?? '') ||
      calendarId.startsWith('local:') || !Number.isSafeInteger(version) || version < 0)
      fail('invalidInput', 400)
    return repo.transaction(async transaction => {
      const [actor] = await repo.lockUsers([actorId], transaction)
      if (actor?.role !== 'admin' || actor.status_users !== 'active') fail('forbidden', 403)
      const sector = await Database.models.Sector.findByPk(sectorId, { transaction })
      if (!sector) fail('invalidInput', 400)
      await googleMappingLock(sectorId, transaction)
      const current = await mappings.findByPk(sectorId, { transaction, lock: transaction.LOCK.UPDATE })
      if (Number(current?.version ?? 0) !== version) fail('versionMismatch', 412)
      const previousCalendarId = current?.calendar_id ?? null
      const next = current ? await current.update({ calendar_id: calendarId, state: 'PREPARED',
        version: version + 1, updated_by: actorId, updated_at: new Date() }, { transaction })
        : await mappings.create({ sector_id: sectorId, calendar_id: calendarId, state: 'PREPARED',
          version: 1, updated_by: actorId }, { transaction })
      if (previousCalendarId && previousCalendarId !== calendarId)
        await suspendPendingGoogleIntents(sectorId, previousCalendarId, 'MAPPING_CHANGED', transaction)
      await repo.auditBatch(actorId, 'SCHEDULE_CALENDAR_MAPPING_PREPARED',
        { sectorId, calendarId, previousCalendarId,
          version: Number(next.version) }, transaction)
      return { sectorId, calendarId, version: Number(next.version), state: next.state }
    })
  },
  async revoke({ actorId, sectorId, version }) {
    if (!validScheduleId(sectorId) || !Number.isSafeInteger(version) || version < 1) fail('invalidInput', 400)
    return repo.transaction(async transaction => {
      const [actor] = await repo.lockUsers([actorId], transaction)
      if (actor?.role !== 'admin' || actor.status_users !== 'active') fail('forbidden', 403)
      await googleMappingLock(sectorId, transaction)
      const current = await mappings.findByPk(sectorId, { transaction, lock: transaction.LOCK.UPDATE })
      if (!current || Number(current.version) !== version) fail('versionMismatch', 412)
      await current.update({ state: 'REVOKED', version: version + 1, updated_by: actorId,
        updated_at: new Date() }, { transaction })
      await suspendPendingGoogleIntents(sectorId, current.calendar_id, 'MAPPING_REVOKED', transaction)
      await repo.auditBatch(actorId, 'SCHEDULE_CALENDAR_MAPPING_REVOKED',
        { sectorId, calendarId: current.calendar_id, version: version + 1 }, transaction)
      return { sectorId, version: version + 1, state: 'REVOKED' }
    })
  },
}