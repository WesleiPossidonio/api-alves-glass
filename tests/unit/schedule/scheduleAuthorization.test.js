import assert from 'node:assert/strict'
import test from 'node:test'
import { createScheduleAuthorizationService } from '../../../src/app/services/ScheduleAuthorizationService.js'

const actor = { id: 'actor', role: 'user', status_users: 'active' }

function setup({ users = [actor], grants = [{ user_id: 'actor', sector_id: 'glass' }] } = {}) {
  const calls = []
  const transaction = { LOCK: { SHARE: 'SHARE' } }
  const repository = {
    async lockUsers(ids, tx) {
      assert.equal(tx, transaction)
      calls.push(['users', ids])
      return users.filter(user => ids.includes(user.id))
    },
    async lockGrants(pairs, tx) {
      assert.equal(tx, transaction)
      calls.push(['grants', pairs])
      return grants.filter(grant => pairs.some(pair => pair.userId === grant.user_id && pair.sectorId === grant.sector_id))
    },
  }
  return { service: createScheduleAuthorizationService({ repository }), calls, transaction }
}

test('active admin is global for access but assigned people must be current members', async () => {
  const { service, transaction } = setup({
    users: [{ id: 'admin', role: 'admin', status_users: 'active' }, { id: 'worker', role: 'user', status_users: 'active' }],
    grants: [{ user_id: 'worker', sector_id: 'glass' }],
  })
  assert.equal((await service.authorizeMutation({ actorId: 'admin', sectorId: 'glass', participantIds: ['worker'] }, transaction)).id, 'admin')
  await assert.rejects(service.authorizeMutation({ actorId: 'admin', sectorId: 'wood', participantIds: ['worker'] }, transaction), { code: 'ineligibleParticipant' })
})

test('denies inactive actors, missing membership and client actors', async () => {
  for (const users of [[{ ...actor, status_users: 'inactive' }], [{ ...actor, role: 'client' }], []]) {
    const { service, transaction } = setup({ users })
    await assert.rejects(service.authorizeMutation({ actorId: 'actor', sectorId: 'glass' }, transaction), { code: 'forbidden' })
  }
  const { service, transaction } = setup({ grants: [] })
  await assert.rejects(service.authorizeMutation({ actorId: 'actor', sectorId: 'glass' }, transaction), { code: 'forbidden' })
  await assert.rejects(service.authorizeRead({ actorId: 'actor', sectorId: 'glass' }, transaction), { code: 'appointmentNotFound' })
})

test('locks distinct users and grants deterministically, then validates every participant', async () => {
  const { service, calls, transaction } = setup({
    users: [actor, { id: 'z', role: 'user', status_users: 'active' }, { id: 'a', role: 'user', status_users: 'active' }],
    grants: ['actor', 'z', 'a'].map(user_id => ({ user_id, sector_id: 'glass' })),
  })
  await service.authorizeMutation({ actorId: 'actor', sectorId: 'glass', participantIds: ['z', 'a', 'z'] }, transaction)
  assert.deepEqual(calls, [
    ['users', ['a', 'actor', 'z']],
    ['grants', [{ userId: 'a', sectorId: 'glass' }, { userId: 'actor', sectorId: 'glass' }, { userId: 'z', sectorId: 'glass' }]],
  ])
  await assert.rejects(service.authorizeMutation({ actorId: 'actor', sectorId: 'glass' }), { code: 'forbidden' })
})

test('read access uses current status and grant, without relying on JWT role', async () => {
  const { service, transaction } = setup()
  assert.equal((await service.authorizeRead({ actorId: 'actor', sectorId: 'glass' }, transaction)).id, 'actor')
  const { service: inactive, transaction: inactiveTx } = setup({ users: [{ ...actor, status_users: 'inactive' }] })
  await assert.rejects(inactive.authorizeRead({ actorId: 'actor', sectorId: 'glass' }, inactiveTx), { code: 'appointmentNotFound' })
})