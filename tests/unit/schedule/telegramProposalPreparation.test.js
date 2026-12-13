import test from 'node:test'
import assert from 'node:assert/strict'
import { createScheduleTelegramProposalService } from '../../../src/app/services/ScheduleTelegramProposalService.js'

const userId = '00000000-0000-4000-8000-000000000001'
const sectorId = '00000000-0000-4000-8000-000000000002'
const appointmentId = '00000000-0000-4000-8000-000000000003'
const input = { userId, sectorId, chatId: '902', messageId: 12, action: 'CANCEL',
  appointmentId, appointmentVersion: 1 }

test('internal proposal preparation correlates binding, current grant and version without exposing payload', async () => {
  const queries = []
  const database = { connection: {
    async transaction(fn) { return fn({}) },
    async query(sql, options) {
      queries.push({ sql, options })
      if (sql.includes('INSERT INTO')) return []
      return sql.includes('telegram_user_id') ? [{ telegram_user_id: '902' }] : [{ exists: 1 }]
    },
  } }
  const proposal = createScheduleTelegramProposalService(database)
  const result = await proposal.prepare(input)
  assert.deepEqual(Object.keys(result).sort(), ['action', 'appointmentId', 'appointmentVersion',
    'expiresInSeconds', 'proposalId', 'token'])
  assert.match(result.token, /^[A-Za-z0-9_-]{43}$/)
  assert.equal(result.expiresInSeconds, 300)
  assert.match(queries[0].sql, /b\.revoked_at IS NULL/)
  assert.match(queries[1].sql, /public\.user_sectors/)
  assert.match(queries[2].sql, /public\.appointments/)
  assert.equal(queries[3].options.replacements.tokenHash.length, 64)
  assert.equal(queries[3].options.replacements.payload.includes('902'), false)
  assert.equal(queries[3].options.replacements.payload.includes('audio'), false)
  for (const change of [{ chatId: '903' }, { action: 'CREATE' }, { appointmentVersion: 0 },
    { ttlSeconds: 901 }, { messageId: '12' }, { appointmentId: 'other' }])
    await assert.rejects(proposal.prepare({ ...input, ...change }), { code: 'proposalUnavailable' })
})

test('proposal preparation fails closed before storing if binding, grant or version changes', async () => {
  for (const missing of ['binding', 'grant', 'appointment']) {
    let inserts = 0
    const database = { connection: { async transaction(fn) { return fn({}) }, async query(sql) {
      if (sql.includes('INSERT INTO')) { inserts++; return [] }
      if (missing === 'binding' && sql.includes('telegram_user_id')) return []
      if (missing === 'grant' && sql.includes('user_sectors')) return []
      if (missing === 'appointment' && sql.includes('appointments')) return []
      return sql.includes('telegram_user_id') ? [{ telegram_user_id: '902' }] : [{ exists: 1 }]
    } } }
    await assert.rejects(createScheduleTelegramProposalService(database).prepare(input),
      { code: 'proposalUnavailable' })
    assert.equal(inserts, 0)
  }
})