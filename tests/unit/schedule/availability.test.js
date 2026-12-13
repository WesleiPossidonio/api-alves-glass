import assert from 'node:assert/strict'
import test from 'node:test'
import { Op } from 'sequelize'
import Database from '../../../src/database/index.js'
import ScheduleRepository from '../../../src/app/repositories/ScheduleRepository.js'
import { createScheduleAuthorizationService } from '../../../src/app/services/ScheduleAuthorizationService.js'
import { appointmentService, scheduleAuthorization, scheduleRepository } from '../../../src/app/services/AppointmentService.js'

const interval = {
  from: '2030-06-12T23:00:00-03:00', to: '2030-06-13T01:00:00-03:00',
}
const window = { startsAt: new Date(interval.from), endsAt: new Date(interval.to) }
const rows = (items, where) => items.filter(row => row.resource_kind === where.resource_kind &&
  row.resource_id === where.resource_id && row.starts_at < where.starts_at[Op.lt] &&
  row.ends_at > where.ends_at[Op.gt] &&
  (row.state === undefined ? row.status === 'ACTIVE' : ['HELD', 'ACTIVE'].includes(row.state)))

test('T021: current active sector membership is required for every participant, even for an admin', async () => {
  const tx = { LOCK: { SHARE: 'SHARE' } }
  const users = [
    { id: 'admin', role: 'admin', status_users: 'active' },
    { id: 'member', role: 'user', status_users: 'active' },
    { id: 'inactive', role: 'user', status_users: 'inactive' },
    { id: 'other', role: 'user', status_users: 'active' },
  ]
  const grants = [{ user_id: 'member', sector_id: 'glass' }, { user_id: 'inactive', sector_id: 'glass' },
    { user_id: 'other', sector_id: 'wood' }]
  const repository = {
    async lockUsers(ids, transaction) {
      assert.equal(transaction, tx)
      assert.deepEqual(ids, [...ids].sort())
      return users.filter(user => ids.includes(user.id))
    },
    async lockGrants(pairs, transaction) {
      assert.equal(transaction, tx)
      return grants.filter(grant => pairs.some(pair => pair.userId === grant.user_id && pair.sectorId === grant.sector_id))
    },
  }
  const auth = createScheduleAuthorizationService({ repository })
  assert.equal((await auth.authorizeMutation({ actorId: 'admin', sectorId: 'glass', participantIds: ['member'] }, tx)).id, 'admin')
  for (const id of ['inactive', 'other', 'admin', 'missing']) {
    await assert.rejects(auth.authorizeMutation({ actorId: 'admin', sectorId: 'glass', participantIds: [id] }, tx),
      { code: 'ineligibleParticipant' })
  }
  await assert.rejects(auth.authorizeMutation({ actorId: 'member', sectorId: 'wood', participantIds: [] }, tx),
    { code: 'forbidden' })
})

test('T021: reservations HELD/ACTIVE, absences, maintenance and blocks conflict across midnight; adjacency does not', async () => {
  const repository = new ScheduleRepository()
  const reservations = Database.models.ScheduleReservation
  const blocks = Database.models.ScheduleAvailabilityBlock
  const previousReservations = reservations.findAll
  const previousBlocks = blocks.findAll
  const seen = []
  try {
    reservations.findAll = async ({ where, transaction }) => {
      assert.equal(transaction, 'test-transaction')
      assert.deepEqual(where.state, ['HELD', 'ACTIVE'])
      seen.push('reservations')
      return rows([
        { resource_kind: 'USER', resource_id: 'member', state: 'HELD', starts_at: new Date('2030-06-13T02:30:00Z'), ends_at: new Date('2030-06-13T03:30:00Z'),
          appointment_id: 'private-other-sector-id', client_name: 'private-other-sector-client' },
        { resource_kind: 'USER', resource_id: 'member', state: 'ACTIVE', starts_at: new Date('2030-06-13T03:30:00Z'), ends_at: new Date('2030-06-13T04:30:00Z') },
        { resource_kind: 'USER', resource_id: 'member', state: 'RELEASED', starts_at: window.startsAt, ends_at: window.endsAt },
        { resource_kind: 'USER', resource_id: 'member', state: 'ACTIVE', starts_at: window.endsAt, ends_at: new Date('2030-06-13T05:00:00Z') },
      ], where)
    }
    blocks.findAll = async ({ where, transaction }) => {
      assert.equal(transaction, 'test-transaction')
      assert.equal(where.status, 'ACTIVE')
      seen.push('blocks')
      return rows([
        { resource_kind: 'USER', resource_id: 'member', status: 'ACTIVE', reason: 'ABSENCE', starts_at: new Date('2030-06-13T02:00:00Z'), ends_at: new Date('2030-06-13T02:45:00Z') },
        { resource_kind: 'USER', resource_id: 'member', status: 'ACTIVE', reason: 'MAINTENANCE', starts_at: new Date('2030-06-13T03:50:00Z'), ends_at: new Date('2030-06-13T05:00:00Z') },
        { resource_kind: 'USER', resource_id: 'member', status: 'REMOVED', starts_at: window.startsAt, ends_at: window.endsAt },
        { resource_kind: 'VEHICLE', resource_id: 'van', status: 'ACTIVE', starts_at: window.startsAt, ends_at: window.endsAt },
      ], where)
    }
    const conflicts = await repository.conflicts([{ kind: 'USER', id: 'member' }], window.startsAt, window.endsAt, 'test-transaction')
    assert.deepEqual(seen, ['reservations', 'blocks'])
    assert.deepEqual(conflicts.map(({ kind }) => kind), ['RESERVATION', 'RESERVATION', 'BLOCK', 'BLOCK'])
    assert.ok(conflicts.every(({ resourceKind, resourceId }) => resourceKind === 'USER' && resourceId === 'member'))
    assert.ok(conflicts.every(conflict => Object.keys(conflict).sort().join(',') ===
      'endsAt,kind,resourceId,resourceKind,startsAt'))
    assert.equal(JSON.stringify(conflicts).includes('private-other-sector'), false)
    const adjacent = await repository.conflicts([{ kind: 'USER', id: 'member' }],
      new Date('2030-06-13T05:00:00Z'), new Date('2030-06-13T06:00:00Z'), 'test-transaction')
    assert.deepEqual(adjacent, [])
  } finally {
    reservations.findAll = previousReservations
    blocks.findAll = previousBlocks
  }
})

test('T021: availability denies revoked membership, sanitizes conflicts and rejects unavailable vehicles', async () => {
  const old = { transaction: scheduleRepository.transaction, conflicts: scheduleRepository.conflicts,
    vehicle: scheduleRepository.vehicle, read: scheduleAuthorization.authorizeRead,
    mutation: scheduleAuthorization.authorizeMutation }
  const tx = { id: 'test-transaction' }
  const events = []
  try {
    scheduleRepository.transaction = fn => fn(tx)
    const ids = { glass: '00000000-0000-4000-8000-000000000001', member: '00000000-0000-4000-8000-000000000002',
      van: '00000000-0000-4000-8000-000000000003', revoked: '00000000-0000-4000-8000-000000000004' }
    scheduleAuthorization.authorizeRead = async ({ actorId, sectorId }, transaction) => {
      assert.equal(transaction, tx)
      if (sectorId !== ids.glass || actorId !== 'member') throw Object.assign(new Error('hidden'), { code: 'appointmentNotFound' })
      events.push('read')
    }
    scheduleAuthorization.authorizeMutation = async ({ participantIds }, transaction) => {
      assert.equal(transaction, tx)
      if (participantIds.includes(ids.revoked)) throw Object.assign(new Error('ineligibleParticipant'), { code: 'ineligibleParticipant' })
      events.push('membership')
    }
    scheduleRepository.conflicts = async (resources, start, end, transaction) => {
      assert.equal(transaction, tx)
      assert.deepEqual([start, end], [window.startsAt, window.endsAt])
      assert.deepEqual(resources, [{ kind: 'USER', id: ids.member }, { kind: 'VEHICLE', id: ids.van }])
      events.push('conflicts')
      return [{ resourceKind: 'USER', resourceId: 'member', kind: 'BLOCK', startsAt: start, endsAt: end }]
    }
    scheduleRepository.vehicle = async (id, transaction) => {
      assert.equal(transaction, tx)
      assert.equal(id, ids.van)
      events.push('vehicle')
      return { operational_state: 'UNAVAILABLE' }
    }
    const query = { sectorId: ids.glass, ...interval, participantIds: [ids.member], vehicleIds: [ids.van] }
    const result = await appointmentService.availability(query, 'member')
    assert.equal(result.available, false)
    assert.deepEqual(result.conflicts.map(({ kind }) => kind), ['BLOCK', 'UNAVAILABLE'])
    assert.deepEqual(events, ['read', 'membership', 'conflicts', 'vehicle'])
    events.length = 0
    await assert.rejects(appointmentService.availability({ ...query, participantIds: [ids.revoked] }, 'member'),
      { code: 'ineligibleParticipant' })
    assert.deepEqual(events, ['read'])
    events.length = 0
    await assert.rejects(appointmentService.availability({ ...query, sectorId: ids.revoked }, 'member'),
      { code: 'appointmentNotFound' })
    assert.deepEqual(events, [])
  } finally {
    scheduleRepository.transaction = old.transaction
    scheduleRepository.conflicts = old.conflicts
    scheduleRepository.vehicle = old.vehicle
    scheduleAuthorization.authorizeRead = old.read
    scheduleAuthorization.authorizeMutation = old.mutation
  }
})