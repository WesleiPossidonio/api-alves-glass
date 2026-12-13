import { randomUUID } from 'node:crypto'
import Database from '../../database/index.js'
import { activeTemplate, renderPresentation } from './ScheduleCalendarTemplateService.js'
import { scheduleRepository as repo, scheduleAuthorization as authorization,
  scheduleCommand, scheduleFail as fail, validScheduleId } from './AppointmentService.js'
import { configuredCalendar } from './ScheduleSectorCalendarMappingService.js'
import { googleMappingLock } from './ScheduleGoogleAuthorizationService.js'

const m = Database.models

export async function captureCalendarOperation(row, actorId, action, transaction, presentationSnapshot = null) {
  const template = await activeTemplate(transaction)
  const remoteCapture = process.env.SCHEDULE_GOOGLE_CAPTURE_MODE === 'remote' &&
    process.env.SCHEDULE_GOOGLE_REMOTE_ENABLED === '1' && process.env.SCHEDULE_DELIVERY_MODE === 'google-remote' &&
    process.env.SCHEDULE_GOOGLE_REMOTE_APPROVED === '1'
  const prepareGoogle = process.env.SCHEDULE_GOOGLE_PREPARE_FUTURE === '1' || remoteCapture
  if (prepareGoogle) await googleMappingLock(row.sector_id, transaction)
  const preparedCalendar = prepareGoogle
    ? await configuredCalendar(row.sector_id, transaction) : null
  const link = await m.CalendarLink.findByPk(row.id, { transaction }) ||
    await m.CalendarLink.create({ appointment_id: row.id, sector_id: row.sector_id,
      provider: preparedCalendar ? 'GOOGLE' : 'LOCAL',
      calendar_id: preparedCalendar ?? `local:${row.sector_id}`, google_event_id: randomUUID().replaceAll('-', ''),
      sync_state: 'PENDING' }, { transaction })
  const detail = presentationSnapshot ?? await repo.detail(row, transaction)
  const client = await m.Client.findByPk(row.client_id, { transaction })
  const participants = await m.User.findAll({ where: { id: detail.participantIds }, transaction })
  const vehicles = await m.ScheduleVehicle.findAll({ where: { id: detail.vehicleIds }, transaction })
  const fields = { type: row.type, serviceType: row.type, clientName: client?.name ?? '',
    address: Object.values(row.address_snapshot ?? {}).filter(Boolean).join(', '),
    participants: participants.map(p => p.name).sort().join(', '),
    vehicle: vehicles.map(v => v.identifier).sort().join(', '), notes: '' }
  let rendered
  try { rendered = renderPresentation(template, fields) }
  catch (error) { if (error.code !== 'PRESENTATION_INVALID') throw error }
  const invalid = !rendered
  const payload = { ...(rendered ?? {}), startsAt: row.starts_at, endsAt: row.ends_at,
    status: row.status, calendarId: link.calendar_id, eventId: link.google_event_id }
  const firstGoogleOperation = link.provider === 'GOOGLE' ? await m.CalendarOperation.findOne({
    where: { appointment_id: row.id, provider: 'GOOGLE' }, order: [['created_at', 'ASC']], transaction }) : null
  const deliveryMode = link.provider === 'LOCAL' ? 'LOCAL' :
    firstGoogleOperation?.delivery_mode ?? (remoteCapture ? 'GOOGLE_REMOTE' : 'GOOGLE_SIMULATED')
  const operation = await m.CalendarOperation.create({ appointment_id: row.id,
    provider: link.provider, appointment_version: row.version, action, template_version: template?.version ?? null,
    rendered_payload: payload, actor_user_id: actorId, state: invalid ? 'REPAIR_NEEDED' : 'PENDING',
    last_error_code: invalid ? 'PRESENTATION_INVALID' : null,
    delivery_mode: deliveryMode }, { transaction })
  await m.ScheduleOutbox.create({ message_event_id: randomUUID(), operation_id: operation.id,
    provider: link.provider, delivery_mode: operation.delivery_mode,
    status: invalid ? 'REPAIR_NEEDED' : 'PENDING', last_error: invalid ? 'PRESENTATION_INVALID' : null,
    attempts: 0, available_at: new Date() }, { transaction })
  await link.update({ sync_state: invalid ? 'ERROR' : 'PENDING',
    last_error_code: invalid ? 'PRESENTATION_INVALID' : null }, { transaction })
  return operation
}

export const scheduleCalendarOperationService = {
  sync(id, actorId) {
    if (!validScheduleId(id)) fail('appointmentNotFound', 404)
    return repo.transaction(async transaction => {
      const row = await repo.appointment(id, transaction)
      if (!row) fail('appointmentNotFound', 404)
      await authorization.authorizeRead({ actorId, sectorId: row.sector_id }, transaction)
      const link = await m.CalendarLink.findByPk(id, { transaction })
      const operations = await m.CalendarOperation.findAll({ where: { appointment_id: id }, order: [['appointment_version', 'ASC']], transaction })
      return { state: link?.sync_state ?? 'DISABLED', operations: operations.map(op => ({
        id: op.id, state: op.state, attempts: op.attempts, errorCode: op.last_error_code })),
      repairNeeded: link?.sync_state === 'ERROR' }
    })
  },
  refresh(id, actorId, key, version, body) {
    if (!validScheduleId(id)) fail('appointmentNotFound', 404)
    if (!body || Object.keys(body).length) fail('invalidInput', 400)
    return scheduleCommand(actorId, `appointment:${id}:refresh`, key, { version, body }, async transaction => {
      const row = await repo.appointment(id, transaction, true)
      if (!row) fail('appointmentNotFound', 404)
      await authorization.authorizeMutation({ actorId, sectorId: row.sector_id }, transaction)
      if (version == null) fail('versionRequired', 428)
      if (version !== `"schedule-${id}-${row.version}"`) fail('versionMismatch', 412)
      if (row.status !== 'CONFIRMED') fail('invalidTransition', 409)
      const updated = await repo.updateAppointmentVersion(row, {}, transaction)
      row.set(updated.get({ plain: true }))
      await captureCalendarOperation(row, actorId, 'REFRESH_PRESENTATION', transaction)
      await repo.audit(id, actorId, 'PRESENTATION_REFRESHED', transaction)
      return { status: 200, body: { appointment: await repo.detail(row, transaction),
        sync: { state: 'PENDING' } } }
    }, async transaction => {
      const row = await repo.appointment(id, transaction)
      if (!row) fail('appointmentNotFound', 404)
      await authorization.authorizeRead({ actorId, sectorId: row.sector_id }, transaction)
    })
  },
}