import test from 'node:test'
import assert from 'node:assert/strict'
import { normalizePhone, inviteConfig, sealToken, openToken } from '../../../src/app/services/ScheduleTelegramInviteService.js'
import { createConfiguredTelegramInviteWorker } from '../../../src/app/services/ScheduleTelegramInviteWorker.js'

test('normalizes international phone and rejects ambiguous local numbers', () => {
  assert.equal(normalizePhone('+55 (11) 99999-9999'), '+5511999999999')
  for (const phone of ['11999999999', '+05511999999999', '+55abc', '+1', '+55;DROP', ''])
    assert.throws(() => normalizePhone(phone), { code: 'invalidPhone' })
})
test('invitation config fails closed and token encryption is authenticated', () => {
  assert.throws(() => inviteConfig({}), { code: 'telegramInviteNotConfigured' })
  const config = inviteConfig({ SCHEDULE_TELEGRAM_BOT_USERNAME: 'TestBot',
    SCHEDULE_TELEGRAM_INVITE_TTL_SECONDS: '3600', SCHEDULE_TELEGRAM_INVITE_ENCRYPTION_KEY: 'aa'.repeat(32) })
  const sealed = sealToken('secret-token', config.encryptionKey)
  assert.ok(!sealed.includes('secret-token'))
  assert.equal(openToken(sealed, config.encryptionKey), 'secret-token')
  assert.throws(() => openToken(sealed, 'bb'.repeat(32)))
  assert.throws(() => createConfiguredTelegramInviteWorker({}), /WHATSAPP_DELIVERY_NOT_AUTHORIZED/)
})