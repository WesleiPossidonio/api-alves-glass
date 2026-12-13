import test from 'node:test'
import assert from 'node:assert/strict'
import { createScheduleMachineAuth } from '../../../src/app/meddleawares/scheduleMachineAuth.js'
import { requestTelegramActivation } from '../../../src/app/controllers/ScheduleTelegramActivationController.js'
import { createScheduleTelegramIdentityService } from '../../../src/app/services/ScheduleTelegramIdentityService.js'

const update = { update_id: 492, message: { message_id: 3, from: { id: 813 },
  chat: { id: 813, type: 'private' }, contact: { user_id: 813, phone_number: '5511999887766' } } }
const token = 'A'.repeat(43)

test('T049: authenticated n8n relay cannot turn a self-contact or update_id into Telegram origin proof', async () => {
  const auth = createScheduleMachineAuth({ SCHEDULE_N8N_API_KEY: 'k'.repeat(40) })
  const request = { body: { token, update }, scheduleMachine: undefined,
    get: () => `Bearer ${'k'.repeat(40)}` }
  const response = { status(code) { this.code = code; return this }, json(body) { this.body = body; return this } }
  let nextCalled = false
  auth(request, response, () => { nextCalled = true })
  assert.equal(nextCalled, true)
  assert.equal(request.scheduleMachine, 'n8n')
  let error
  await requestTelegramActivation(request, response, cause => { error = cause })
  assert.equal(error, undefined)
  assert.equal(response.code, 409)
  assert.equal(response.body.error.code, 'telegramOriginUnverified')
  assert.equal(response.body.activated, undefined)
  // The same denial applies even to a syntactically valid, repeated update.
  await requestTelegramActivation(request, response, cause => { error = cause })
  assert.equal(error, undefined)
  assert.equal(response.code, 409)
  assert.equal(response.body.error.code, 'telegramOriginUnverified')
})

test('T049: unverified origin fails before opening a database transaction or claiming an update_id', async () => {
  let transactions = 0
  const db = { connection: { transaction: async () => { transactions++; throw new Error('unexpected database write') } } }
  const identity = createScheduleTelegramIdentityService(db)
  await assert.rejects(identity.activate({ token, update }), { code: 'telegramOriginUnverified', status: 409 })
  assert.equal(transactions, 0)
})

test('T049: real HTTP machine request with a valid n8n key returns telegramOriginUnverified, not activation', async () => {
  const previous = process.env.SCHEDULE_N8N_API_KEY
  process.env.SCHEDULE_N8N_API_KEY = 'v'.repeat(40)
  const { default: app } = await import('../../../src/app.js')
  const server = app.listen(0, '127.0.0.1')
  try {
    await new Promise(resolve => server.once('listening', resolve))
    const url = `http://127.0.0.1:${server.address().port}/schedule/telegram/machine/activation-requests`
    const send = authorization => fetch(url, { method: 'POST', headers: {
      'content-type': 'application/json', ...(authorization && { authorization }),
    }, body: JSON.stringify({ token, update }) })
    assert.equal((await send()).status, 401)
    assert.equal((await send(`Bearer ${'w'.repeat(40)}`)).status, 401)
    for (let attempt = 0; attempt < 2; attempt++) {
      const response = await send(`Bearer ${'v'.repeat(40)}`)
      assert.equal(response.status, 409)
      assert.equal((await response.json()).error.code, 'telegramOriginUnverified')
    }
  } finally {
    await new Promise(resolve => server.close(resolve))
    if (previous === undefined) delete process.env.SCHEDULE_N8N_API_KEY
    else process.env.SCHEDULE_N8N_API_KEY = previous
  }
})