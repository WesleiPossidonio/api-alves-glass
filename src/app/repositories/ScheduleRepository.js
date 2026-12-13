import { Op, QueryTypes } from 'sequelize'
import Database from '../../database/index.js'

const db = Database.connection
const m = Database.models
const plain = row => row?.get({ plain: true })

export default class ScheduleRepository {
  async transaction(fn) {
    for (let attempt = 0; ; attempt++) {
      try { return await db.transaction(fn) } catch (error) {
        if (!['40P01', '40001'].includes(error.parent?.code ?? error.original?.code ?? error.code) || attempt >= 2) throw error
      }
    }
  }

  async lockUsers(ids, transaction) {
    const rows = []
    for (const id of [...new Set(ids)].sort()) {
      // The sector-grant writers use this same advisory lock before changing UserSector.
      await db.query('SELECT pg_advisory_xact_lock(hashtextextended(:scope, 0))', {
        replacements: { scope: `user-sector:${id}` }, transaction,
      })
      // NO KEY UPDATE serializes status changes without deadlocking with FK KEY SHARE
      // held by another transaction's schedule_commands insert.
      const row = await m.User.findByPk(id, { transaction, lock: transaction.LOCK.NO_KEY_UPDATE })
      if (row) rows.push(plain(row))
    }
    return rows
  }

  async lockGrants(pairs, transaction) {
    const rows = []
    for (const { userId, sectorId } of [...pairs].sort((a, b) =>
      `${a.userId}:${a.sectorId}`.localeCompare(`${b.userId}:${b.sectorId}`))) {
      const row = await m.UserSector.findOne({ where: { user_id: userId, sector_id: sectorId },
        transaction, lock: transaction.LOCK.SHARE })
      if (row) rows.push(plain(row))
    }
    return rows
  }

  async lockResources(resources, transaction) {
    for (const { kind, id } of [...new Map(resources.map(resource =>
      [`${resource.kind}:${resource.id}`, resource])).values()].sort((a, b) =>
      `${a.kind}:${a.id}`.localeCompare(`${b.kind}:${b.id}`))) {
      await db.query(`INSERT INTO schedule_resource_guards (resource_kind,resource_id,user_id,vehicle_id)
        VALUES (:kind,:id,:userId,:vehicleId) ON CONFLICT DO NOTHING`, {
        replacements: { kind, id, userId: kind === 'USER' ? id : null, vehicleId: kind === 'VEHICLE' ? id : null }, transaction,
      })
      await db.query(`SELECT resource_id FROM schedule_resource_guards
        WHERE resource_kind = :kind AND resource_id = :id FOR UPDATE`, {
        replacements: { kind, id }, transaction,
      })
    }
  }

  async conflicts(resources, start, end, transaction, excludeId = null) {
    const result = []
    for (const { kind, id } of resources) {
      const reservations = await m.ScheduleReservation.findAll({
        where: { resource_kind: kind, resource_id: id, state: ['HELD', 'ACTIVE'],
          starts_at: { [Op.lt]: end }, ends_at: { [Op.gt]: start },
          ...(excludeId ? { appointment_id: { [Op.ne]: excludeId } } : {}) }, transaction,
      })
      const blocks = await m.ScheduleAvailabilityBlock.findAll({
        where: { resource_kind: kind, resource_id: id, status: 'ACTIVE',
          starts_at: { [Op.lt]: end }, ends_at: { [Op.gt]: start } }, transaction,
      })
      result.push(...reservations.map(row => ({ resourceKind: kind, resourceId: id, kind: 'RESERVATION',
        startsAt: row.starts_at, endsAt: row.ends_at })))
      result.push(...blocks.map(row => ({ resourceKind: kind, resourceId: id, kind: 'BLOCK',
        startsAt: row.starts_at, endsAt: row.ends_at })))
    }
    return result
  }

  async vehicle(id, transaction) {
    return m.ScheduleVehicle.findByPk(id, { transaction })
  }

  vehicles(limit, after, transaction) {
    return m.ScheduleVehicle.findAll({ where: after ? { id: { [Op.gt]: after } } : {},
      order: [['id', 'ASC']], limit, transaction })
  }

  addVehicle(identifier, transaction) {
    return m.ScheduleVehicle.create({ identifier, operational_state: 'AVAILABLE', revision: 1 }, { transaction })
  }

  block(id, transaction, lock = false) {
    return m.ScheduleAvailabilityBlock.findByPk(id, { transaction, ...(lock ? { lock: transaction.LOCK.UPDATE } : {}) })
  }

  addBlock(data, transaction) {
    return m.ScheduleAvailabilityBlock.create(data, { transaction })
  }

  async reservations(resource, start, end, transaction) {
    return m.ScheduleReservation.count({ where: { resource_kind: resource.kind, resource_id: resource.id,
      state: ['HELD', 'ACTIVE'], starts_at: { [Op.lt]: end }, ends_at: { [Op.gt]: start } }, transaction })
  }

  async appointment(id, transaction, lock = false) {
    return m.Appointment.findByPk(id, { transaction, ...(lock ? { lock: transaction.LOCK.UPDATE } : {}) })
  }

  async updateAppointmentVersion(row, changes, transaction) {
    const [count, rows] = await m.Appointment.update({ ...changes, version: Number(row.version) + 1 }, {
      where: { id: row.id, version: row.version }, returning: true, transaction,
    })
    if (count !== 1) throw Object.assign(new Error('versionMismatch'), { code: 'versionMismatch', status: 412 })
    return rows[0]
  }

  async detail(row, transaction) {
    const participants = await m.AppointmentParticipant.findAll({ where: { appointment_id: row.id, removed_at: null }, transaction })
    const vehicles = await m.AppointmentVehicle.findAll({ where: { appointment_id: row.id, removed_at: null }, transaction })
    const link = await m.CalendarLink.findByPk(row.id, { transaction })
    return { id: row.id, sectorId: row.sector_id, clientId: row.client_id, serviceOrderId: row.service_order_id,
      type: row.type, status: row.status, startsAt: row.starts_at, endsAt: row.ends_at,
      address: row.address_snapshot, creatorUserId: row.creator_user_id, version: Number(row.version),
      participantIds: participants.map(p => p.user_id), vehicleIds: vehicles.map(v => v.vehicle_id),
      sync: { state: link?.sync_state ?? 'PENDING', lastErrorCode: link?.last_error_code ?? null } }
  }

  async create(data, actorId, transaction) {
    const row = await m.Appointment.create({ id: data.id, sector_id: data.sectorId, client_id: data.clientId,
      service_order_id: data.serviceOrderId ?? null, type: data.type, status: 'CONFIRMED',
      starts_at: data.startsAt, ends_at: data.endsAt, address_snapshot: data.address,
      address_source: data.addressSource ?? 'DIRECT', creator_user_id: actorId, version: 1 }, { transaction })
    await this.assign(row.id, data, transaction)
    await this.audit(row.id, actorId, 'CREATED', transaction)
    return row
  }

  async assign(id, data, transaction) {
    await m.AppointmentParticipant.bulkCreate(data.participantIds.map(user_id => ({ appointment_id: id, user_id })), { transaction })
    await m.AppointmentVehicle.bulkCreate(data.vehicleIds.map(vehicle_id => ({ appointment_id: id, vehicle_id })), { transaction })
    await m.ScheduleReservation.bulkCreate([
      ...data.participantIds.map(resource_id => ({ resource_kind: 'USER', resource_id })),
      ...data.vehicleIds.map(resource_id => ({ resource_kind: 'VEHICLE', resource_id })),
    ].map(resource => ({ ...resource, appointment_id: id, starts_at: data.startsAt,
      ends_at: data.endsAt, state: 'ACTIVE' })), { transaction })
  }

  async release(id, transaction) {
    const now = new Date()
    await m.ScheduleReservation.update({ state: 'RELEASED', released_at: now }, { where: { appointment_id: id, state: ['HELD', 'ACTIVE'] }, transaction })
    await m.AppointmentParticipant.update({ removed_at: now }, { where: { appointment_id: id, removed_at: null }, transaction })
    await m.AppointmentVehicle.update({ removed_at: now }, { where: { appointment_id: id, removed_at: null }, transaction })
  }

  audit(id, actorId, action, transaction) {
    return m.ScheduleAudit.create({ appointment_id: id, actor_user_id: actorId, action, metadata: {} }, { transaction })
  }

  async claim(actorId, scope, key, hash, transaction) {
    const rows = await db.query(`INSERT INTO schedule_commands
      (id,actor_user_id,channel,scope,idempotency_key,request_hash)
      VALUES (gen_random_uuid(),:actorId,'WEB',:scope,:key,:hash)
      ON CONFLICT (actor_user_id,channel,scope,idempotency_key) DO NOTHING
      RETURNING id`, { replacements: { actorId, scope, key, hash }, transaction, type: QueryTypes.SELECT })
    if (rows.length) return { id: rows[0].id }
    const existing = await m.ScheduleCommand.findOne({ where: { actor_user_id: actorId, channel: 'WEB', scope, idempotency_key: key }, transaction })
    return { existing: plain(existing) }
  }

  async finish(id, hash, status, body, transaction) {
    const [count] = await m.ScheduleCommand.update({ http_status: status, response_body: body }, {
      where: { id, request_hash: hash, http_status: null }, transaction,
    })
    if (count !== 1) throw Object.assign(new Error('idempotencyConflict'), { code: 'idempotencyConflict', status: 409 })
  }

  list(sectorId, start, end, limit, after, transaction) {
    return m.Appointment.findAll({ where: { sector_id: sectorId,
      starts_at: { [Op.lt]: end }, ends_at: { [Op.gt]: start },
      ...(after ? { [Op.or]: [{ starts_at: { [Op.gt]: after.startsAt } },
        { starts_at: after.startsAt, id: { [Op.gt]: after.id } }] } : {}) },
      order: [['starts_at', 'ASC'], ['id', 'ASC']], limit, transaction })
  }

  blocks(resource, start, end, transaction) {
    return m.ScheduleAvailabilityBlock.findAll({ where: { resource_kind: resource.kind, resource_id: resource.id,
      starts_at: { [Op.lt]: end }, ends_at: { [Op.gt]: start } },
    order: [['starts_at', 'ASC']], limit: 100, transaction })
  }

  preview(id, transaction, lock = false) {
    return m.ScheduleBatchPreview.findByPk(id, { transaction,
      ...(lock ? { lock: transaction.LOCK.UPDATE } : {}) })
  }

  addPreview(data, transaction) {
    return m.ScheduleBatchPreview.create(data, { transaction })
  }

  auditBatch(actorId, action, metadata, transaction) {
    return m.ScheduleAudit.create({ actor_user_id: actorId, action, metadata }, { transaction })
  }
}