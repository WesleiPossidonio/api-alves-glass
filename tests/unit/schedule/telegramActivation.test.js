import test from 'node:test'
import assert from 'node:assert/strict'
import { parseContactUpdate, createScheduleTelegramIdentityService } from '../../../src/app/services/ScheduleTelegramIdentityService.js'
import { createScheduleMachineAuth } from '../../../src/app/meddleawares/scheduleMachineAuth.js'
import { relayTelegramContact } from '../../support/schedule/telegramN8nIngressFake.js'

const update = { update_id: 101, message: { message_id: 5, from: { id: 123 },
  chat: { id: 123, type: 'private' }, contact: { user_id: 123, phone_number: '5511999999999' } } }

test('contact parser accepts only self-contact in a private chat', () => {
  assert.deepEqual(parseContactUpdate(update), { updateId: '101', telegramId: '123', phone: '+5511999999999' })
  for (const candidate of [
    { ...update, message: { ...update.message, contact: { ...update.message.contact, user_id: 456 } } },
    { ...update, message: { ...update.message, chat: { id: 456, type: 'private' } } },
    { ...update, message: { ...update.message, contact: null } },
    { ...update, message: { ...update.message, contact: { ...update.message.contact, phone_number: 5511999999999 } } },
    { ...update, message: { ...update.message, chat: { id: 123, type: 'group' } } },
    { ...update, update_id: 1.5 },
  ]) assert.throws(() => parseContactUpdate(candidate))
})

test('machine key authorizes only the n8n caller, not a Telegram update', async () => {
  const auth = createScheduleMachineAuth({ SCHEDULE_N8N_API_KEY: 'a'.repeat(40) })
  const result = header => new Promise(resolve => {
    const response = { status(code) { this.code = code; return this }, json(body) { resolve({ code: this.code, body }) } }
    auth({ get: () => header }, response, () => resolve({ code: 200 }))
  })
  assert.equal((await result(undefined)).code, 401)
  assert.equal((await result(`Bearer ${'b'.repeat(40)}`)).code, 401)
  assert.equal((await result(`Bearer ${'a'.repeat(40)}`)).code, 200)
  await assert.rejects(createScheduleTelegramIdentityService().activate({ token: 'x'.repeat(43), update }),
    { code: 'telegramOriginUnverified' })
})

test('fake n8n ingress rejects invalid webhook secret before forwarding and ignores AI identity', async () => {
  const webhookSecret = 's'.repeat(40)
  const machineKey = 'm'.repeat(40)
  let sent = 0
  let forwarded
  const relay = (headers, llmOutput) => relayTelegramContact({ headers, update, token: 'x'.repeat(43),
    webhookSecret, machineKey, apiUrl: 'http://127.0.0.1/fake', llmOutput,
    fetchImpl: async (_url, request) => { sent++; forwarded = JSON.parse(request.body); return { status: 409 } },
  })
  assert.deepEqual(await relay({ 'x-telegram-bot-api-secret-token': 'wrong' }),
    { status: 403, forwarded: false })
  assert.equal(sent, 0)
  assert.deepEqual(await relay({ 'x-telegram-bot-api-secret-token': webhookSecret },
    { from: { id: 999 }, contact: { user_id: 999, phone_number: '+15555555555' } }),
  { status: 409, forwarded: true })
  assert.equal(sent, 1)
  assert.equal(forwarded.update.message.from.id, 123)
  assert.equal(forwarded.update.message.contact.user_id, 123)
  assert.equal(forwarded.update.message.contact.phone_number, '5511999999999')
  assert.equal(forwarded.update.message.text, undefined)
  assert.equal(forwarded.llmOutput, undefined)
})