import { createHash, randomUUID } from 'node:crypto'
import { createScheduleAuthorizationService } from './ScheduleAuthorizationService.js'
import { parseScheduleInterval, validateScheduleType } from './scheduleValidation.js'
import ScheduleRepository from '../repositories/ScheduleRepository.js'
import Database from '../../database/index.js'
import { captureCalendarOperation } from './ScheduleCalendarOperationService.js'
import { auditRejectedAvailability } from './ScheduleAvailabilityService.js'
import { resolveInstallationAddress } from './InstallationAddressAdapter.js'

export const scheduleRepository = new ScheduleRepository()
const repo = scheduleRepository
export const scheduleAuthorization = createScheduleAuthorizationService({ repository: repo })
const authorization = scheduleAuthorization
const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i
export const scheduleFail = (code, status) => { throw Object.assign(new Error(code), { code, status }) }
const fail = scheduleFail
export const validScheduleId = id => typeof id === 'string' && uuid.test(id)
const validId = validScheduleId

function pageLimit(value) {
  if (value === undefined) return 25
  if (typeof value !== 'string' || !/^[1-9]\d*$/.test(value) || Number(value) > 100) fail('invalidInput', 400)
  return Number(value)
}

function readCursor(value, scope) {
  if (value === undefined) return null
  if (typeof value !== 'string' || value.length > 2048 || !/^[A-Za-z0-9_-]+$/.test(value)) fail('invalidInput', 400)
  try {
    const data = JSON.parse(Buffer.from(value, 'base64url').toString('utf8'))
    if (data.scope !== scope || !validId(data.id) ||
      (scope.startsWith('appointments:') && (!Number.isFinite(data.startsAt) ||
        new Date(data.startsAt).toISOString() !== data.startsAtIso))) fail('invalidInput', 400)
    return data
  } catch { fail('invalidInput', 400) }
}

const writeCursor = data => Buffer.from(JSON.stringify(data)).toString('base64url')

export function resourceList(data) {
  return [...data.participantIds.map(id => ({ kind: 'USER', id })),
    ...data.vehicleIds.map(id => ({ kind: 'VEHICLE', id }))]
    .sort((a, b) => `${a.kind}:${a.id}`.localeCompare(`${b.kind}:${b.id}`))
}

function validateResources(data) {
  for (const key of ['participantIds', 'vehicleIds']) {
    if (!Array.isArray(data[key]) || data[key].length > 50 ||
      data[key].some(id => !validId(id)) || new Set(data[key]).size !== data[key].length) fail('invalidInput', 400)
  }
}

export function validateCreate(input) {
  if (!input || typeof input !== 'object' || Array.isArray(input) ||
    Object.keys(input).some(key => !['sectorId', 'clientId', 'serviceOrderId', 'type', 'address',
      'startsAt', 'endsAt', 'participantIds', 'vehicleIds'].includes(key))) fail('invalidInput', 400)
  if (!validId(input.sectorId) || !validId(input.clientId) ||
    (input.serviceOrderId != null && !validId(input.serviceOrderId))) fail('invalidInput', 400)
  validateScheduleType(input.type)
  if (input.type === 'INSTALLATION' && (!input.serviceOrderId || input.address !== undefined)) fail('invalidInput', 400)
  if (input.type !== 'INSTALLATION' && (!input.address || typeof input.address !== 'object' || Array.isArray(input.address) ||
    !Object.keys(input.address).length || !Object.values(input.address).some(value => typeof value === 'string' && value.trim()))) fail('invalidAddress', 422)
  validateResources(input)
  return { ...input, ...parseScheduleInterval(input.startsAt, input.endsAt) }
}

export async function verifyOrder(data, transaction) {
  if (!data.serviceOrderId) return
  const order = await Database.models.ServiceOrder.findByPk(data.serviceOrderId, { transaction })
  if (!order || order.sector_id !== data.sectorId || order.client_id !== data.clientId) fail('serviceOrderNotFound', 404)
}

export async function verifyResources(data, transaction) {
  for (const id of data.vehicleIds) {
    const vehicle = await repo.vehicle(id, transaction)
    if (!vehicle || vehicle.operational_state !== 'AVAILABLE') fail('resourceConflict', 409)
  }
}

async function reserve(data, transaction, excludeId = null) {
  const resources = resourceList(data)
  await verifyResources(data, transaction)
  await repo.lockResources(resources, transaction)
  await verifyResources(data, transaction)
  if ((await repo.conflicts(resources, data.startsAt, data.endsAt, transaction, excludeId)).length) fail('resourceConflict', 409)
}

export async function scheduleCommand(actorId, scope, key, payload, operation, replayAuthorization) {
  if (typeof key !== 'string' || !key.trim() || key.length > 255) fail('idempotencyKeyRequired', 428)
  const canonical = value => Array.isArray(value) ? value.map(canonical)
    : value && typeof value === 'object' ? Object.fromEntries(Object.keys(value).sort().map(k => [k, canonical(value[k])])) : value
  const hash = createHash('sha256').update(JSON.stringify(canonical(payload))).digest('hex')
  return repo.transaction(async transaction => {
    const claimed = await repo.claim(actorId, scope, key, hash, transaction)
    if (claimed.existing) {
      await replayAuthorization(transaction)
      if (claimed.existing.request_hash !== hash) fail('idempotencyConflict', 409)
      return { status: claimed.existing.http_status, body: claimed.existing.response_body }
    }
    const result = await operation(transaction)
    await repo.finish(claimed.id, hash, result.status, result.body, transaction)
    return result
  })
}
const command = scheduleCommand

async function existing(id, actorId, transaction, lock = false) {
  if (!validId(id)) fail('appointmentNotFound', 404)
  const row = await repo.appointment(id, transaction, lock)
  if (!row) fail('appointmentNotFound', 404)
  await authorization.authorizeRead({ actorId, sectorId: row.sector_id }, transaction)
  return row
}

function checkVersion(row, version) {
  if (version == null) fail('versionRequired', 428)
  if (version !== `"schedule-${row.id}-${row.version}"`) fail('versionMismatch', 412)
  if (row.status !== 'CONFIRMED') fail('invalidTransition', 409)
}

export const appointmentService = {
  create(input, actorId, key) {
    const data = validateCreate(input)
    return command(actorId, 'appointment:create', key, input, async transaction => {
      await authorization.authorizeMutation({ actorId, sectorId: data.sectorId, participantIds: data.participantIds }, transaction)
      const ready = data.type === 'INSTALLATION' ? await resolveInstallationAddress(data, actorId, transaction) : data
      await verifyOrder(ready, transaction)
      if (!await Database.models.Sector.findByPk(data.sectorId, { transaction }) ||
        !await Database.models.Client.findByPk(data.clientId, { transaction })) fail('invalidInput', 400)
      await reserve(ready, transaction)
      const row = await repo.create({ ...ready, id: randomUUID() }, actorId, transaction)
      await captureCalendarOperation(row, actorId, 'CREATE', transaction)
      return { status: 201, body: { appointment: await repo.detail(row, transaction) } }
    }, transaction => authorization.authorizeMutation({ actorId, sectorId: data.sectorId, participantIds: data.participantIds }, transaction))
      .catch(error => auditRejectedAvailability(actorId, 'CREATE', error))
  },

  show(id, actorId) {
    return repo.transaction(async transaction => repo.detail(await existing(id, actorId, transaction), transaction))
  },

  list({ sectorId, from, to, limit, cursor }, actorId) {
    if (!validId(sectorId)) fail('invalidInput', 400)
    const size = pageLimit(limit)
    const { startsAt, endsAt } = parseScheduleInterval(from, to)
    const scope = `appointments:${sectorId}:${startsAt.toISOString()}:${endsAt.toISOString()}`
    const after = readCursor(cursor, scope)
    return repo.transaction(async transaction => {
      await authorization.authorizeRead({ actorId, sectorId }, transaction)
      const rows = await repo.list(sectorId, startsAt, endsAt, size + 1,
        after ? { startsAt: new Date(after.startsAt), id: after.id } : null, transaction)
      const page = rows.slice(0, size)
      const last = page.at(-1)
      return { items: await Promise.all(page.map(row => repo.detail(row, transaction))),
        nextCursor: rows.length > size ? writeCursor({ scope, startsAt: last.starts_at.getTime(),
          startsAtIso: last.starts_at.toISOString(), id: last.id }) : null }
    })
  },

  vehicles(actorId, { cursor, limit } = {}) {
    const size = pageLimit(limit)
    const after = readCursor(cursor, 'vehicles')
    return repo.transaction(async transaction => {
      const [actor] = await repo.lockUsers([actorId], transaction)
      if (!actor || actor.status_users !== 'active') fail('forbidden', 403)
      const rows = await repo.vehicles(size + 1, after?.id, transaction)
      const page = rows.slice(0, size)
      return { items: page.map(row => ({ id: row.id, identifier: row.identifier,
        operationalState: row.operational_state, version: Number(row.revision) })),
      nextCursor: rows.length > size ? writeCursor({ scope: 'vehicles', id: page.at(-1).id }) : null }
    })
  },

  addVehicle(input, actorId) {
    if (!input || Object.keys(input).join(',') !== 'identifier' ||
      typeof input.identifier !== 'string' || !input.identifier.trim() || input.identifier.length > 100) fail('invalidInput', 400)
    return repo.transaction(async transaction => {
      const [actor] = await repo.lockUsers([actorId], transaction)
      if (actor?.role !== 'admin' || actor.status_users !== 'active') fail('forbidden', 403)
      const row = await repo.addVehicle(input.identifier.trim(), transaction)
      return { status: 201, body: { vehicle: { id: row.id, identifier: row.identifier,
        operationalState: row.operational_state, version: Number(row.revision) } } }
    })
  },

  setVehicleState(id, input, actorId, allowIdentifier = false) {
    if (!validId(id) || !input || typeof input !== 'object' || Array.isArray(input) ||
      !Object.keys(input).length || Object.keys(input).some(k => !(allowIdentifier
        ? ['identifier', 'operationalState'] : ['operationalState']).includes(k)) ||
      (Object.hasOwn(input, 'identifier') && (typeof input.identifier !== 'string' ||
        !input.identifier.trim() || input.identifier.length > 100)) ||
      (Object.hasOwn(input, 'operationalState') && !['AVAILABLE', 'UNAVAILABLE'].includes(input.operationalState))) fail('invalidInput', 400)
    return repo.transaction(async transaction => {
      const [actor] = await repo.lockUsers([actorId], transaction)
      if (actor?.role !== 'admin' || actor.status_users !== 'active') fail('forbidden', 403)
      const resource = { kind: 'VEHICLE', id }
      if (!await repo.vehicle(id, transaction)) fail('appointmentNotFound', 404)
      await repo.lockResources([resource], transaction)
      const row = await repo.vehicle(id, transaction)
      if (!row) fail('appointmentNotFound', 404)
      if (input.operationalState === 'UNAVAILABLE' && row.operational_state !== 'UNAVAILABLE' && await repo.reservations(resource,
        new Date(0), new Date('9999-01-01T00:00:00Z'), transaction)) fail('resourceConflict', 409)
      const identifier = input.identifier?.trim() ?? row.identifier
      const state = input.operationalState ?? row.operational_state
      if (row.operational_state !== state || row.identifier !== identifier) {
        await row.update({ identifier, operational_state: state, revision: Number(row.revision) + 1 }, { transaction })
        await Database.models.ScheduleAudit.create({ actor_user_id: actorId, action: 'VEHICLE_STATE',
          metadata: { vehicleId: id, state, identifier } }, { transaction })
      }
      return { status: 200, body: { vehicle: { id, identifier: row.identifier,
        operationalState: row.operational_state, version: Number(row.revision) } } }
    }).catch(error => auditRejectedAvailability(actorId, 'VEHICLE_STATE', error))
  },

  availability({ sectorId, from, to, participantIds = [], vehicleIds = [] }, actorId) {
    if (!validId(sectorId)) fail('invalidInput', 400)
    const data = { participantIds, vehicleIds, ...parseScheduleInterval(from, to) }
    validateResources(data)
    return repo.transaction(async transaction => {
      await authorization.authorizeRead({ actorId, sectorId }, transaction)
      await authorization.authorizeMutation({ actorId, sectorId, participantIds }, transaction)
      const conflicts = await repo.conflicts(resourceList(data), data.startsAt, data.endsAt, transaction)
      for (const id of vehicleIds) {
        const vehicle = await repo.vehicle(id, transaction)
        if (!vehicle || vehicle.operational_state !== 'AVAILABLE') {
          conflicts.push({ resourceKind: 'VEHICLE', resourceId: id, kind: 'UNAVAILABLE', startsAt: data.startsAt, endsAt: data.endsAt })
        }
      }
      return { available: !conflicts.length, conflicts }
    })
  },

  async block(input, actorId) {
    if (!input || Object.keys(input).some(key => !['sectorId', 'resourceKind', 'resourceId', 'startsAt', 'endsAt', 'reason'].includes(key)) ||
      !validId(input.sectorId) || !validId(input.resourceId) ||
      !['USER', 'VEHICLE'].includes(input.resourceKind) ||
      !['ABSENCE', 'MANUAL', 'MAINTENANCE', 'UNAVAILABLE'].includes(input.reason)) fail('invalidInput', 400)
    const { startsAt, endsAt } = parseScheduleInterval(input.startsAt, input.endsAt)
    return repo.transaction(async transaction => {
      const actor = await authorization.authorizeMutation({ actorId, sectorId: input.sectorId,
        participantIds: input.resourceKind === 'USER' ? [input.resourceId] : [] }, transaction)
      if (input.resourceKind === 'VEHICLE' && actor.role !== 'admin') fail('forbidden', 403)
      const resource = { kind: input.resourceKind, id: input.resourceId }
      if (input.resourceKind === 'VEHICLE' && !await repo.vehicle(input.resourceId, transaction)) fail('invalidInput', 400)
      await repo.lockResources([resource], transaction)
      if (input.resourceKind === 'VEHICLE' && !await repo.vehicle(input.resourceId, transaction)) fail('invalidInput', 400)
      if (await repo.reservations(resource, startsAt, endsAt, transaction)) fail('blockConflict', 409)
      const row = await repo.addBlock({ resource_kind: resource.kind, resource_id: resource.id,
        starts_at: startsAt, ends_at: endsAt, reason: input.reason, status: 'ACTIVE',
        actor_user_id: actorId, version: 1 }, transaction)
      await Database.models.ScheduleAudit.create({ actor_user_id: actorId, action: 'BLOCK_CREATED',
        metadata: { blockId: row.id } }, { transaction })
      return { status: 201, body: { block: { id: row.id, resourceKind: row.resource_kind,
        resourceId: row.resource_id, startsAt: row.starts_at, endsAt: row.ends_at, status: row.status } } }
    }).catch(error => auditRejectedAvailability(actorId, 'BLOCK_CREATE', error))
  },

  listBlocks({ sectorId, from, to, resourceKind, resourceId }, actorId) {
    if (!validId(sectorId) || !validId(resourceId) || !['USER', 'VEHICLE'].includes(resourceKind)) fail('invalidInput', 400)
    const { startsAt, endsAt } = parseScheduleInterval(from, to)
    return repo.transaction(async transaction => {
      const actor = await authorization.authorizeRead({ actorId, sectorId }, transaction)
      if (resourceKind === 'VEHICLE' && actor.role !== 'admin') fail('forbidden', 403)
      if (resourceKind === 'USER') {
        await authorization.authorizeMutation({ actorId, sectorId, participantIds: [resourceId] }, transaction)
      }
      const rows = await repo.blocks({ kind: resourceKind, id: resourceId }, startsAt, endsAt, transaction)
      return { items: rows.map(row => ({ id: row.id, resourceKind: row.resource_kind,
        resourceId: row.resource_id, startsAt: row.starts_at, endsAt: row.ends_at,
        reason: row.reason, status: row.status })) }
    })
  },

  async removeBlock(id, actorId) {
    if (!validId(id)) fail('appointmentNotFound', 404)
    return repo.transaction(async transaction => {
      const actor = await repo.lockUsers([actorId], transaction)
      if (actor[0]?.role !== 'admin' || actor[0]?.status_users !== 'active') fail('forbidden', 403)
      const row = await repo.block(id, transaction, true)
      if (!row) fail('appointmentNotFound', 404)
      await repo.lockResources([{ kind: row.resource_kind, id: row.resource_id }], transaction)
      if (row.status === 'ACTIVE') {
        await row.update({ status: 'REMOVED', version: Number(row.version) + 1 }, { transaction })
        await Database.models.ScheduleAudit.create({ actor_user_id: actorId, action: 'BLOCK_REMOVED',
          metadata: { blockId: id } }, { transaction })
      }
      return { status: 200, body: { block: { id, status: row.status } } }
    })
  },

  async change(id, actorId, key, version, action, input) {
    if (!validId(id)) fail('appointmentNotFound', 404)
    if (action === 'cancel' && (input == null || Object.keys(input).length !== 0)) fail('invalidInput', 400)
    if (action === 'reschedule' && (!input || Object.keys(input).sort().join(',') !== 'endsAt,startsAt')) fail('invalidInput', 400)
    if (action === 'patch' && (!input || !Object.keys(input).length || Object.keys(input).some(k => !['clientId', 'address', 'participantIds', 'vehicleIds'].includes(k)))) fail('invalidInput', 400)
    return command(actorId, `appointment:${id}:${action}`, key, { version, input }, async transaction => {
      const row = await existing(id, actorId, transaction, true)
      checkVersion(row, version)
      const previous = await repo.detail(row, transaction)
      if (row.type === 'INSTALLATION' && action === 'patch' && (Object.hasOwn(input, 'address') || Object.hasOwn(input, 'clientId')))
        fail('invalidInput', 400)
      const changes = action === 'reschedule' ? parseScheduleInterval(input.startsAt, input.endsAt) : {}
      const data = { ...previous, ...(input ?? {}), ...changes }
      if (action === 'patch') {
        if (Object.hasOwn(input, 'clientId') && !validId(input.clientId)) fail('invalidInput', 400)
        if (Object.hasOwn(input, 'address') && (!input.address || typeof input.address !== 'object' || Array.isArray(input.address) ||
          !Object.values(input.address).some(value => typeof value === 'string' && value.trim()))) fail('invalidAddress', 422)
        validateResources(data)
      }
      await authorization.authorizeMutation({ actorId, sectorId: row.sector_id,
        participantIds: action === 'cancel' ? [] : data.participantIds }, transaction)
      if (action !== 'cancel') {
        if (row.type === 'INSTALLATION') {
          // Keep the historical snapshot on reschedule/resource edits; OS authorization/state is rechecked.
          await resolveInstallationAddress({ ...data, serviceOrderId: row.service_order_id,
            clientId: row.client_id, sectorId: row.sector_id }, actorId, transaction)
        }
        await verifyOrder({ ...data, sectorId: row.sector_id }, transaction)
        if (input?.clientId && !await Database.models.Client.findByPk(input.clientId, { transaction })) fail('invalidInput', 400)
        if (action === 'patch') {
          data.startsAt = row.starts_at
          data.endsAt = row.ends_at
        }
        // Lock all previously and newly assigned resources before release or replacement.
        const resources = [...new Map([...resourceList(previous), ...resourceList(data)]
          .map(resource => [`${resource.kind}:${resource.id}`, resource])).values()]
          .sort((a, b) => `${a.kind}:${a.id}`.localeCompare(`${b.kind}:${b.id}`))
        await verifyResources(data, transaction)
        await repo.lockResources(resources, transaction)
        await verifyResources(data, transaction)
        if ((await repo.conflicts(resourceList(data), data.startsAt, data.endsAt, transaction, id)).length) fail('resourceConflict', 409)
      } else {
        await repo.lockResources(resourceList(previous), transaction)
      }
      await repo.release(id, transaction)
      if (action !== 'cancel') await repo.assign(id, data, transaction)
      const updated = await repo.updateAppointmentVersion(row,
        action === 'cancel' ? { status: 'CANCELLED', cancelled_at: new Date() } : {
          starts_at: data.startsAt, ends_at: data.endsAt, client_id: data.clientId, address_snapshot: data.address,
        }, transaction)
      row.set(updated.get({ plain: true }))
      await captureCalendarOperation(row, actorId, action === 'cancel' ? 'DELETE' : 'UPDATE', transaction,
        action === 'cancel' ? previous : null)
      await repo.audit(id, actorId, action.toUpperCase(), transaction)
      return { status: 200, body: { appointment: await repo.detail(row, transaction) } }
    }, transaction => existing(id, actorId, transaction))
      .catch(error => auditRejectedAvailability(actorId, action.toUpperCase(), error))
  },
}