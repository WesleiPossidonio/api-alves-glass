import test from 'node:test'
import assert from 'node:assert/strict'
import { ScheduleEvolutionInviteAdapter } from '../../../src/app/services/ScheduleEvolutionInviteAdapter.js'

const link = `https://t.me/TestBot?start=${'x'.repeat(32)}`
const config = { baseUrl: 'https://evolution.invalid/', instance: 'approved-test', apiKey: 'fake-key' }

test('refuses unconfigured or invalid requests before any network call', async () => {
  let calls = 0
  const fetchImpl = async () => { calls++; throw new Error('must not call') }
  for (const options of [{}, config]) {
    const adapter = new ScheduleEvolutionInviteAdapter({ ...options, fetchImpl })
    await assert.rejects(adapter.send({ number: '5511999999999', link: 'https://evil.test' }),
      { code: 'EVOLUTION_SEND_NOT_CONFIGURED', submitted: false })
  }
  await assert.rejects(new ScheduleEvolutionInviteAdapter({ ...config, fetchImpl }).send({ number: '999', link }),
    { code: 'EVOLUTION_SEND_NOT_CONFIGURED', submitted: false })
  await assert.rejects(new ScheduleEvolutionInviteAdapter({ ...config, baseUrl: 'http://evolution.invalid/', fetchImpl })
    .send({ number: '5511999999999', link }), { code: 'EVOLUTION_SEND_NOT_CONFIGURED', submitted: false })
  assert.equal(calls, 0)
})

test('posts a single standard invitation and distinguishes technical acceptance from delivery', async () => {
  const requests = []
  const adapter = new ScheduleEvolutionInviteAdapter({ ...config, fetchImpl: async (url, options) => {
    requests.push({ url: String(url), options })
    return { ok: true, status: 200 }
  } })
  assert.deepEqual(await adapter.send({ number: '5511999999999', link }),
    { state: 'ACCEPTED_TECHNICAL', delivered: false })
  assert.equal(requests.length, 1)
  assert.equal(requests[0].url, 'https://evolution.invalid/message/sendText/approved-test')
  assert.deepEqual(JSON.parse(requests[0].options.body), {
    number: '5511999999999', text: `Para ativar seu acesso ao Telegram, abra: ${link}`,
  })
  assert.equal(requests[0].options.headers.apikey, 'fake-key')
})

test('timeout, transport failure and non-success response are uncertain, without retry', async () => {
  for (const fetchImpl of [async () => { throw new Error('timeout') }, async () => ({ ok: false, status: 503 })]) {
    let calls = 0
    const adapter = new ScheduleEvolutionInviteAdapter({ ...config, fetchImpl: async (...args) => {
      calls++
      return fetchImpl(...args)
    } })
    await assert.rejects(adapter.send({ number: '5511999999999', link }),
      { code: 'EVOLUTION_RESULT_UNCERTAIN', submitted: true })
    assert.equal(calls, 1)
  }
})