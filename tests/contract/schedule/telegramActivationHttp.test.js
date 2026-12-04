import test from 'node:test'
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { relayTelegramContact } from '../../support/schedule/telegramN8nIngressFake.js'

test('n8n machine endpoint authenticates caller but refuses unverified Telegram origin', {
  skip: process.env.RUN_POSTGRES_SCHEDULE_INTEGRATION !== '1',
}, async () => {
  assert.equal(process.env.DB_HOST, '127.0.0.1')
  assert.equal(process.env.DB_PORT, '5433')
  assert.equal(process.env.DB_DATABASE, 'feature006_test')
  const { default: app } = await import('../../../src/app.js')
  const { default: db } = await import('../../../src/database/index.js')
  const { openToken } = await import('../../../src/app/services/ScheduleTelegramInviteService.js')
  const { QueryTypes } = await import('sequelize')
  const id = randomUUID()
  const config = { bot: 'TestBot', ttl: 3600, encryptionKey: 'ab'.repeat(32) }
  const admin = await db.models.User.create({ name: `Admin ${id}`, email: `admin-${id}@example.test`,
    password: `test-${id}`, role: 'admin' })
  const user = await db.models.User.create({ name: `User ${id}`, email: `user-${id}@example.test`,
    password: `test-${id}`, phone: '+5511999888877' })
  const { createScheduleTelegramAccessService } = await import('../../../src/app/services/ScheduleTelegramAccessService.js')
  const { ScheduleTelegramInviteService } = await import('../../../src/app/services/ScheduleTelegramInviteService.js')
  const access = createScheduleTelegramAccessService(db)
  await access.set(admin.id, user.id, true)
  const invitation = await db.connection.transaction(async transaction => {
    const locked = await db.models.User.findByPk(user.id, { transaction, lock: transaction.LOCK.UPDATE })
    return new ScheduleTelegramInviteService(db).create({ user: locked, key: `activation-${id}`, transaction, config })
  })
  const [row] = await db.connection.query(`SELECT i.token_secret,i.consumed_at FROM schedule_telegram_invites i
    JOIN schedule_telegram_invite_outbox o ON o.invite_id=i.id WHERE o.id=:id`,
  { replacements: { id: invitation.requestId }, type: QueryTypes.SELECT })
  const token = openToken(row.token_secret, config.encryptionKey)
  const update = { update_id: 987654, message: { message_id: 1, from: { id: 112233 },
    chat: { id: 112233, type: 'private' }, contact: { user_id: 112233, phone_number: '5511999888877' } } }
  const server = app.listen(0, '127.0.0.1')
  const previous = process.env.SCHEDULE_N8N_API_KEY
  try {
    process.env.SCHEDULE_N8N_API_KEY = 'z'.repeat(40)
    await new Promise(resolve => server.once('listening', resolve))
    const url = `http://127.0.0.1:${server.address().port}/schedule/telegram/machine/activation-requests`
    const send = (body, auth) => fetch(url, { method: 'POST', headers: {
      'content-type': 'application/json', ...(auth && { authorization: `Bearer ${auth}` }),
    }, body: JSON.stringify(body) })
    assert.equal((await send({ token, update })).status, 401)
    assert.equal((await send({ token, update }, 'w'.repeat(40))).status, 401)
    const relay = (secret, machineKey = 'z'.repeat(40), payload = update) => relayTelegramContact({
      headers: { 'x-telegram-bot-api-secret-token': secret }, webhookSecret: 's'.repeat(40),
      machineKey, apiUrl: url, update: payload, token,
      llmOutput: { from: { id: 42 }, contact: { user_id: 42, phone_number: '+15555555555' } },
    })
    assert.deepEqual(await relay('incorrect'), { status: 403, forwarded: false })
    assert.deepEqual(await relay('s'.repeat(40), 'w'.repeat(40)), { status: 401, forwarded: true })
    const forged = { ...update, message: { ...update.message, contact: { ...update.message.contact, user_id: 445566 } } }
    assert.equal((await send({ token, update: forged }, 'z'.repeat(40))).status, 400)
    assert.deepEqual(await relay('s'.repeat(40), 'z'.repeat(40), forged), { status: 400, forwarded: true })
    assert.deepEqual(await relay('s'.repeat(40)), { status: 409, forwarded: true })
    const reply = await send({ token, update }, 'z'.repeat(40))
    assert.equal(reply.status, 409)
    assert.equal((await reply.json()).error.code, 'telegramOriginUnverified')
    // Replay with the same update_id cannot consume the token while the gate is closed.
    assert.deepEqual(await relay('s'.repeat(40)), { status: 409, forwarded: true })
    assert.equal((await send({ token: 'y'.repeat(43), update }, 'z'.repeat(40))).status, 409)
    const [after] = await db.connection.query(`SELECT i.consumed_at FROM schedule_telegram_invites i
      JOIN schedule_telegram_invite_outbox o ON o.invite_id=i.id WHERE o.id=:id`,
    { replacements: { id: invitation.requestId }, type: QueryTypes.SELECT })
    assert.equal(after.consumed_at, null)
    assert.equal((await db.connection.query(`SELECT count(*)::integer AS count FROM schedule_telegram_bindings
      WHERE user_id=:id`, { replacements: { id: user.id }, type: QueryTypes.SELECT }))[0].count, 0)
  } finally {
    await new Promise(resolve => server.close(resolve))
    if (previous === undefined) delete process.env.SCHEDULE_N8N_API_KEY
    else process.env.SCHEDULE_N8N_API_KEY = previous
    await access.set(admin.id, user.id, false)
  }
})

test('verified-origin internal activation is atomic, single-use and revocation prevents reuse', {
  skip: process.env.RUN_POSTGRES_SCHEDULE_INTEGRATION !== '1',
}, async () => {
  const { default: db } = await import('../../../src/database/index.js')
  const { QueryTypes } = await import('sequelize')
  const { openToken, ScheduleTelegramInviteService } = await import('../../../src/app/services/ScheduleTelegramInviteService.js')
  const { createScheduleTelegramIdentityService } = await import('../../../src/app/services/ScheduleTelegramIdentityService.js')
  const { createScheduleTelegramAccessService } = await import('../../../src/app/services/ScheduleTelegramAccessService.js')
  const id = randomUUID()
  const admin = await db.models.User.create({ name: `Admin ${id}`, email: `admin-${id}@example.test`,
    password: `test-${id}`, role: 'admin' })
  const user = await db.models.User.create({ name: `User ${id}`, email: `user-${id}@example.test`,
    password: `test-${id}`, phone: '+5511999001122' })
  const access = createScheduleTelegramAccessService(db)
  await access.set(admin.id, user.id, true)
  const config = { bot: 'TestBot', ttl: 3600, encryptionKey: 'cd'.repeat(32) }
  const create = async () => db.connection.transaction(async transaction => {
    const locked = await db.models.User.findByPk(user.id, { transaction, lock: transaction.LOCK.UPDATE })
    return new ScheduleTelegramInviteService(db).create({ user: locked, key: randomUUID(), transaction, config })
  })
  const request = await create()
  const [row] = await db.connection.query(`SELECT i.token_secret FROM schedule_telegram_invites i
    JOIN schedule_telegram_invite_outbox o ON o.invite_id=i.id WHERE o.id=:id`,
  { replacements: { id: request.requestId }, type: QueryTypes.SELECT })
  const token = openToken(row.token_secret, config.encryptionKey)
  const telegramId = Number.parseInt(id.replaceAll('-', '').slice(0, 12), 16)
  const update = { update_id: telegramId, message: { message_id: 1, from: { id: telegramId },
    chat: { id: telegramId, type: 'private' }, contact: { user_id: telegramId, phone_number: '5511999001122' } } }
  // Test-only origin verifier: not installed in the HTTP route.
  const identity = createScheduleTelegramIdentityService(db, async () => true)
  const concurrent = await Promise.allSettled([
    identity.activate({ token, update }), identity.activate({ token, update }),
  ])
  assert.deepEqual(concurrent.map(result => result.status).sort(), ['fulfilled', 'rejected'])
  assert.deepEqual(concurrent.find(result => result.status === 'fulfilled').value, { activated: true })
  assert.equal(concurrent.find(result => result.status === 'rejected').reason.code, 'invalidInvite')
  await assert.rejects(identity.activate({ token, update }), { code: 'invalidInvite' })
  await assert.rejects(identity.activate({ token: 'y'.repeat(43), update }), { code: 'invalidInvite' })
  const [binding] = await db.connection.query(`SELECT telegram_user_id,revoked_at FROM schedule_telegram_bindings
    WHERE user_id=:userId`, { replacements: { userId: user.id }, type: QueryTypes.SELECT })
  assert.equal(String(binding.telegram_user_id), String(telegramId))
  assert.equal(binding.revoked_at, null)
  await access.set(admin.id, user.id, false)
  const [revoked] = await db.connection.query(`SELECT revoked_at FROM schedule_telegram_bindings WHERE user_id=:userId`,
    { replacements: { userId: user.id }, type: QueryTypes.SELECT })
  assert.ok(revoked.revoked_at)
  await assert.rejects(identity.activate({ token, update }), { code: 'invalidInvite' })
})

test('verified-origin activation rejects expired, wrong-contact and conflicting Telegram identities', {
  skip: process.env.RUN_POSTGRES_SCHEDULE_INTEGRATION !== '1',
}, async () => {
  const { default: db } = await import('../../../src/database/index.js')
  const { QueryTypes } = await import('sequelize')
  const { openToken, ScheduleTelegramInviteService } = await import('../../../src/app/services/ScheduleTelegramInviteService.js')
  const { createScheduleTelegramIdentityService } = await import('../../../src/app/services/ScheduleTelegramIdentityService.js')
  const { createScheduleTelegramAccessService } = await import('../../../src/app/services/ScheduleTelegramAccessService.js')
  const id = randomUUID()
  const admin = await db.models.User.create({ name: `Admin ${id}`, email: `admin-${id}@example.test`,
    password: `test-${id}`, role: 'admin' })
  const config = { bot: 'TestBot', ttl: 3600, encryptionKey: 'ef'.repeat(32) }
  const access = createScheduleTelegramAccessService(db)
  const identity = createScheduleTelegramIdentityService(db, async () => true)
  const make = async phone => {
    const suffix = randomUUID()
    const user = await db.models.User.create({ name: `User ${suffix}`, email: `user-${suffix}@example.test`,
      password: `test-${suffix}`, phone })
    await access.set(admin.id, user.id, true)
    const request = await db.connection.transaction(async transaction => {
      const locked = await db.models.User.findByPk(user.id, { transaction, lock: transaction.LOCK.UPDATE })
      return new ScheduleTelegramInviteService(db).create({ user: locked, key: randomUUID(), transaction, config })
    })
    const [invite] = await db.connection.query(`SELECT i.id,i.token_secret FROM schedule_telegram_invites i
      JOIN schedule_telegram_invite_outbox o ON o.invite_id=i.id WHERE o.id=:id`,
    { replacements: { id: request.requestId }, type: QueryTypes.SELECT })
    return { user, inviteId: invite.id, token: openToken(invite.token_secret, config.encryptionKey) }
  }
  const first = await make('+5511999111100')
  const second = await make('+5511999222200')
  const telegramId = Number.parseInt(id.replaceAll('-', '').slice(0, 12), 16)
  const update = (idNumber, phone, sequence) => ({ update_id: sequence,
    message: { message_id: sequence, from: { id: idNumber }, chat: { id: idNumber, type: 'private' },
      contact: { user_id: idNumber, phone_number: phone.slice(1) } } })
  await assert.rejects(identity.activate({ token: first.token, update: update(telegramId, second.user.phone, telegramId) }),
    { code: 'invalidInvite' })
  await assert.rejects(identity.activate({ token: 'y'.repeat(43), update: update(telegramId, first.user.phone, telegramId) }),
    { code: 'invalidInvite' })
  assert.deepEqual(await identity.activate({ token: first.token, update: update(telegramId, first.user.phone, telegramId) }),
    { activated: true })
  await assert.rejects(identity.activate({ token: second.token, update: update(telegramId, second.user.phone, telegramId + 1) }),
    { code: 'telegramIdentityConflict' })
  await assert.rejects(identity.activate({ token: second.token, update: update(telegramId + 1, second.user.phone, telegramId) }),
    { code: 'telegramIdentityConflict' })
  await db.connection.query(`UPDATE schedule_telegram_invites SET created_at=now()-interval '2 hours',
    expires_at=now()-interval '1 second'
    WHERE id=:id`, { replacements: { id: second.inviteId } })
  await assert.rejects(identity.activate({ token: second.token, update: update(telegramId + 2, second.user.phone, telegramId + 2) }),
    { code: 'invalidInvite' })
  await access.set(admin.id, first.user.id, false)
  await access.set(admin.id, second.user.id, false)
})