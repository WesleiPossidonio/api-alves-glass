import { createHash, randomUUID } from 'node:crypto'
import Database from '../../database/index.js'
import { captureCalendarOperation } from './ScheduleCalendarOperationService.js'
import { parseScheduleInterval, overlapsScheduleInterval } from './scheduleValidation.js'
import { resolveInstallationAddress } from './InstallationAddressAdapter.js'
import { scheduleRepository as repo, scheduleAuthorization as authorization, scheduleCommand,
  scheduleFail as fail, validScheduleId, validateCreate, resourceList, verifyOrder, verifyResources } from './AppointmentService.js'

const day = new Intl.DateTimeFormat('en-CA', {
  timeZone: 'America/Sao_Paulo', year: 'numeric', month: '2-digit', day: '2-digit',
})
const civil = date => {
  const parts = Object.fromEntries(day.formatToParts(date).map(({ type, value }) => [type, value]))
  return `${parts.year}-${parts.month}-${parts.day}`
}

export function batchNextDay(start, now = new Date()) {
  const [year, month, date] = civil(now).split('-').map(Number)
  return civil(start) === new Date(Date.UTC(year, month - 1, date + 1)).toISOString().slice(0, 10)
}

export function batchPreviewTtl(value) {
  if (!/^[1-9]\d*$/.test(String(value ?? '')) || Number(value) > 86400) fail('previewConfigurationRequired', 503)
  return Number(value) * 1000
}

const resources = item => resourceList(item)
export function batchInternalConflicts(items) {
  const conflicts = []
  items.forEach((item, index) => items.slice(0, index).forEach((other, otherIndex) => {
    if (!overlapsScheduleInterval(item, other)) return
    const keys = new Set(resources(other).map(r => `${r.kind}:${r.id}`))
    for (const r of resources(item)) {
      if (keys.has(`${r.kind}:${r.id}`)) conflicts.push({ itemIndex: index, resourceKind: r.kind,
        resourceId: r.id, kind: 'INTERNAL' }, { itemIndex: otherIndex,
        resourceKind: r.kind, resourceId: r.id, kind: 'INTERNAL' })
    }
  }))
  return conflicts
}

const canonical = value => Array.isArray(value) ? value.map(canonical)
  : value && typeof value === 'object' ? Object.fromEntries(Object.keys(value).sort().map(k => [k, canonical(value[k])])) : value
const digest = value => createHash('sha256').update(JSON.stringify(canonical(value))).digest('hex')

function inputs(payload, now = null) {
  if (!payload || Object.keys(payload).join(',') !== 'items' || !Array.isArray(payload.items) ||
    payload.items.length < 1 || payload.items.length > 25) fail('invalidInput', 400)
  return payload.items.map(item => {
    const data = validateCreate(item)
    if (now && (!batchNextDay(data.startsAt, now) || !batchNextDay(new Date(data.endsAt.getTime() - 1), now))) fail('invalidTime', 422)
    return data
  })
}

async function authorizeItems(items, actorId, transaction) {
  // Acquire the union of user locks in one global order, independent of the item order.
  await repo.lockUsers([...new Set([actorId, ...items.flatMap(item => item.participantIds)])].sort(), transaction)
  for (const item of items) await authorization.authorizeMutation({ actorId, sectorId: item.sectorId,
    participantIds: item.participantIds }, transaction)
}

async function validateRelations(items, transaction, actorId) {
  for (const item of items) {
    if (item.type === 'INSTALLATION') await resolveInstallationAddress(item, actorId, transaction)
    await verifyOrder(item, transaction)
    if (!await Database.models.Sector.findByPk(item.sectorId, { transaction }) ||
      !await Database.models.Client.findByPk(item.clientId, { transaction })) fail('invalidInput', 400)
  }
}

async function conflictsFor(items, transaction) {
  const conflicts = batchInternalConflicts(items)
  for (const [index, item] of items.entries()) {
    const found = await repo.conflicts(resources(item), item.startsAt, item.endsAt, transaction)
    conflicts.push(...found.map(({ resourceKind, resourceId, kind, startsAt, endsAt }) =>
      ({ itemIndex: index, resourceKind, resourceId, kind, startsAt, endsAt })))
    for (const id of item.vehicleIds) {
      const vehicle = await repo.vehicle(id, transaction)
      if (!vehicle || vehicle.operational_state !== 'AVAILABLE') {
        conflicts.push({ itemIndex: index, resourceKind: 'VEHICLE', resourceId: id, kind: 'UNAVAILABLE' })
      }
    }
  }
  return conflicts
}

async function rejectConflict(actorId, id, code) {
  await repo.transaction(async transaction => {
    const { preview } = await owned(id, actorId, transaction)
    await repo.auditBatch(actorId, 'BATCH_CONFIRM_REJECTED', { previewId: preview.id, code }, transaction)
    if (code === 'previewExpired') await expire(preview, transaction)
  })
}

async function reconcileExpiry(actorId, id) {
  await repo.transaction(async transaction => {
    const { preview } = await owned(id, actorId, transaction)
    await expire(preview, transaction)
  })
}

async function owned(id, actorId, transaction, lock = false) {
  if (!validScheduleId(id)) fail('appointmentNotFound', 404)
  const preview = await repo.preview(id, transaction, lock)
  if (!preview || preview.actor_user_id !== actorId) fail('appointmentNotFound', 404)
  // A preview is historical input: validate its content without reapplying the creation-day rule.
  const items = preview.payload.map(item => validateCreate(item))
  try {
    await authorizeItems(items, actorId, transaction)
  } catch (error) {
    if (error.code === 'forbidden' || error.code === 'ineligibleParticipant') fail('appointmentNotFound', 404)
    throw error
  }
  if (digest(preview.payload) !== preview.payload_hash) fail('invalidTransition', 409)
  return { preview, items }
}

async function expire(preview, transaction) {
  if (preview.status === 'OPEN' && preview.expires_at <= new Date()) {
    await preview.update({ status: 'EXPIRED', version: Number(preview.version) + 1 }, { transaction })
    await repo.auditBatch(preview.actor_user_id, 'BATCH_PREVIEW_EXPIRED', { previewId: preview.id }, transaction)
  }
}

export const scheduleBatchService = {
  async preview(payload, actorId, key) {
    const items = inputs(payload)
    if (typeof key !== 'string' || !key.trim() || key.length > 255) fail('idempotencyKeyRequired', 428)
    const ttl = batchPreviewTtl(process.env.SCHEDULE_PREVIEW_TTL_SECONDS)
    const hash = digest(payload.items)
    return scheduleCommand(actorId, 'batch:preview', key, payload, async transaction => {
      inputs(payload, new Date())
      await authorizeItems(items, actorId, transaction)
      await validateRelations(items, transaction, actorId)
      const conflicts = await conflictsFor(items, transaction)
      const row = await repo.addPreview({ actor_user_id: actorId, payload: payload.items,
        payload_hash: hash, expires_at: new Date(Date.now() + ttl), status: 'OPEN', version: 1 }, transaction)
      await repo.auditBatch(actorId, 'BATCH_PREVIEW_CREATED', { previewId: row.id, itemCount: items.length,
        conflictCount: conflicts.length }, transaction)
      return { status: 201, body: { previewId: row.id, expiresAt: row.expires_at,
        items: items.map((item, itemIndex) => ({ itemIndex, available: !conflicts.some(c => c.itemIndex === itemIndex) })), conflicts } }
    }, transaction => authorizeItems(items, actorId, transaction))
  },

  get(id, actorId) {
    return repo.transaction(async transaction => {
      const { preview } = await owned(id, actorId, transaction)
      const status = preview.status === 'OPEN' && preview.expires_at <= new Date() ? 'EXPIRED' : preview.status
      return { previewId: preview.id, status, expiresAt: preview.expires_at,
        version: Number(preview.version), operationId: preview.result_operation_id }
    }).then(async result => {
      if (result.status === 'EXPIRED') await reconcileExpiry(actorId, id)
      return result
    })
  },

  async confirm(id, actorId, key, body) {
    if (!body || Object.keys(body).length) fail('invalidInput', 400)
    if (!validScheduleId(id)) fail('appointmentNotFound', 404)
    if (typeof key !== 'string' || !key.trim() || key.length > 255) fail('idempotencyKeyRequired', 428)
    try {
      // Preflight does not lock the preview: all mutable state is rechecked under its lock below.
      const visible = await repo.transaction(transaction => repo.preview(id, transaction))
      if (!visible || visible.actor_user_id !== actorId) fail('appointmentNotFound', 404)
      const previewItems = visible.payload.map(item => validateCreate(item))
      return await scheduleCommand(actorId, `batch:confirm:${id}`, key, body, async transaction => {
        // Acquire the union of user locks before the preview row; no stale grant decision is used.
        await repo.lockUsers([...new Set([actorId, ...previewItems.flatMap(item => item.participantIds)])].sort(), transaction)
        const { preview, items } = await owned(id, actorId, transaction, true)
        await expire(preview, transaction)
        if (preview.status !== 'OPEN') fail('previewExpired', 409)
        // Revalidate live users/grants, OS and client after acquiring the preview lock.
        await authorizeItems(items, actorId, transaction)
        await validateRelations(items, transaction, actorId)
        if (items.some(item => item.startsAt <= new Date())) fail('previewExpired', 409)
        if (batchInternalConflicts(items).length) fail('resourceConflict', 409)
        const allResources = [...new Map(items.flatMap(resources).map(r => [`${r.kind}:${r.id}`, r])).values()]
          .sort((a, b) => `${a.kind}:${a.id}`.localeCompare(`${b.kind}:${b.id}`))
        await repo.lockResources(allResources, transaction)
        await validateRelations(items, transaction, actorId)
        for (const item of items) await verifyResources(item, transaction)
        if ((await conflictsFor(items, transaction)).length) fail('resourceConflict', 409)
        const operationId = randomUUID()
        const appointmentIds = []
        for (const item of items) {
          const ready = item.type === 'INSTALLATION' ? await resolveInstallationAddress(item, actorId, transaction) : item
          const row = await repo.create({ ...ready, id: randomUUID() }, actorId, transaction)
          await captureCalendarOperation(row, actorId, 'CREATE', transaction)
          appointmentIds.push(row.id)
        }
        await preview.update({ status: 'CONFIRMED', version: Number(preview.version) + 1,
          result_operation_id: operationId }, { transaction })
        await repo.auditBatch(actorId, 'BATCH_CONFIRMED', { previewId: id, operationId, appointmentIds }, transaction)
        return { status: 201, body: { appointmentIds, operationId, sync: 'PENDING' } }
      }, transaction => owned(id, actorId, transaction))
    } catch (error) {
      if (['resourceConflict', 'previewExpired'].includes(error.code)) {
        // The rejected command rolls back; record only the code and preview ID in a separate transaction.
        try { await rejectConflict(actorId, id, error.code) } catch (auditError) {
          if (auditError.code !== 'appointmentNotFound') throw auditError
        }
      }
      throw error
    }
  },
}