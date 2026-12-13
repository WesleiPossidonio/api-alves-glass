import test from 'node:test'
import assert from 'node:assert/strict'
import ScheduleRepository from '../../../src/app/repositories/ScheduleRepository.js'
import Database from '../../../src/database/index.js'

test('grant rows are locked in global order and absent grants remain absent', async () => {
  const original = Database.models.UserSector.findOne
  const tx = { LOCK: { SHARE: 'SHARE' } }
  const calls = []
  try {
    Database.models.UserSector.findOne = async ({ where, transaction, lock }) => {
      assert.equal(transaction, tx)
      assert.equal(lock, 'SHARE')
      calls.push(`${where.user_id}:${where.sector_id}`)
      return where.user_id === 'absent' ? null : { get: () => where }
    }
    const rows = await new ScheduleRepository().lockGrants([
      { userId: 'z', sectorId: 'b' }, { userId: 'a', sectorId: 'b' },
      { userId: 'absent', sectorId: 'a' }, { userId: 'a', sectorId: 'a' },
    ], tx)
    assert.deepEqual(calls, ['a:a', 'a:b', 'absent:a', 'z:b'])
    assert.equal(rows.length, 3)
  } finally { Database.models.UserSector.findOne = original }
})

test('resource guard insertion and row lock share one global order, without duplicate locks', async () => {
  const db = Database.connection
  const original = db.query
  const calls = []
  const tx = { id: 'unit-transaction' }
  try {
    db.query = async (sql, { replacements, transaction }) => {
      assert.equal(transaction, tx)
      calls.push([sql.includes('INSERT INTO') ? 'insert' : 'lock', replacements.kind, replacements.id])
    }
    await new ScheduleRepository().lockResources([
      { kind: 'USER', id: 'z' }, { kind: 'VEHICLE', id: 'b' },
      { kind: 'USER', id: 'a' }, { kind: 'USER', id: 'z' },
    ], tx)
    assert.deepEqual(calls, [
      ['insert', 'USER', 'a'], ['lock', 'USER', 'a'],
      ['insert', 'USER', 'z'], ['lock', 'USER', 'z'],
      ['insert', 'VEHICLE', 'b'], ['lock', 'VEHICLE', 'b'],
    ])
  } finally { db.query = original }
})