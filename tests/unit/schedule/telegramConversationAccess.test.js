import test from 'node:test'
import assert from 'node:assert/strict'
import { createScheduleTelegramConversationAccessService } from '../../../src/app/services/ScheduleTelegramConversationAccessService.js'
import { createScheduleMachineAuth } from '../../../src/app/meddleawares/scheduleMachineAuth.js'

test('conversation lookup fails closed for malformed ids and returns only an allow bit', async () => {
  let calls = 0
  let authorized = true
  const service = createScheduleTelegramConversationAccessService({ connection: {
    async query(sql, options) {
      calls++
      assert.match(sql, /b\.revoked_at IS NULL/)
      assert.match(sql, /u\.status_users='active'/)
      assert.match(sql, /u\.telegram_access_enabled=true/)
      assert.match(sql, /EXISTS \(SELECT 1 FROM public\.user_sectors/)
      assert.deepEqual(options.replacements, { telegramId: '12345' })
      return authorized ? [{ secretUserId: 'must-not-leak' }] : []
    },
  } })
  for (const id of ['0', '-1', '1 OR 1=1', '9007199254740992', 12345, null])
    assert.deepEqual(await service.check(id), { allowed: false })
  assert.equal(calls, 0)
  assert.deepEqual(await service.check('12345'), { allowed: true })
  authorized = false
  assert.deepEqual(await service.check('12345'), { allowed: false })
  assert.equal(calls, 2, 'new conversation must recheck current PostgreSQL state')
})

test('machine bearer is not human authorization', () => {
  const middleware = createScheduleMachineAuth({ SCHEDULE_N8N_API_KEY: 'a'.repeat(40) })
  let nextCalled = false
  const response = { status(code) { this.code = code; return this }, json(value) { this.body = value; return this } }
  middleware({ get: () => 'Bearer wrong' }, response, () => { nextCalled = true })
  assert.equal(response.code, 401)
  assert.equal(nextCalled, false)
  const request = { get: () => `Bearer ${'a'.repeat(40)}` }
  middleware(request, response, () => { nextCalled = true })
  assert.equal(nextCalled, true)
  assert.equal(request.scheduleMachine, 'n8n')
  assert.equal(request.userId, undefined)
})