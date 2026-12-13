import test from 'node:test'
import assert from 'node:assert/strict'
import { randomUUID, createHash } from 'node:crypto'
import { QueryTypes } from 'sequelize'

test('T008: persistent invitation quota, atomic activation, replay and proposal revocation on PG17', {
  skip: process.env.T008_EPHEMERAL_POSTGRES_APPROVED !== '1',
}, async () => {
  assert.equal(process.env.NODE_ENV, 'test')
  assert.equal(process.env.DB_HOST, '127.0.0.1')
  assert.equal(process.env.DB_PORT, '55408')
  assert.equal(process.env.DB_DATABASE, 'feature006_t008_ephemeral')
  const { default: db } = await import('../../../src/database/index.js')
  const { ScheduleTelegramInviteService, openToken } = await import('../../../src/app/services/ScheduleTelegramInviteService.js')
  const { ScheduleTelegramInviteWorker } = await import('../../../src/app/services/ScheduleTelegramInviteWorker.js')
  const { createScheduleTelegramIdentityService } = await import('../../../src/app/services/ScheduleTelegramIdentityService.js')
  const { createScheduleTelegramAccessService } = await import('../../../src/app/services/ScheduleTelegramAccessService.js')
  const config = { bot: 'TestBot', ttl: 3600, encryptionKey: 'ab'.repeat(32) }
  const connection = db.connection
  const id = randomUUID()
  const updateId = Number.parseInt(id.replaceAll('-', '').slice(0, 12), 16)
  const telegramId = Number.parseInt(id.replaceAll('-', '').slice(12, 24), 16)
  const hash = value => createHash('sha256').update(`${id}:${value}`).digest('hex')
  const admin = await db.models.User.create({ name: id, email: `admin-${id}@example.test`, password: id, role: 'admin' })
  const user = await db.models.User.create({ name: `Worker ${id}`, email: `${id}@example.test`, password: id,
    role: 'user', phone: '+5511999887766' })
  const access = createScheduleTelegramAccessService(db)
  const service = new ScheduleTelegramInviteService(db)
  const identity = createScheduleTelegramIdentityService(db, async () => true) // test-only, never HTTP
  const queue = key => connection.transaction(async transaction => {
    const locked = await db.models.User.findByPk(user.id, { transaction, lock: transaction.LOCK.UPDATE })
    return service.create({ user: locked, key, transaction, config })
  })
  const select = (sql, replacements = {}) => connection.query(sql, { replacements, type: QueryTypes.SELECT })
  const worker = new ScheduleTelegramInviteWorker({ db, config, adapter: {
    baseUrl: 'fake', instance: 'fake', apiKey: 'fake', async send() { return { delivered: false } },
  } })
  try {
    const meta = await select('SELECT count(*)::integer AS total FROM public."SequelizeMeta"')
    assert.equal(meta[0].total, 41)
    await access.set(admin.id, user.id, true)
    const [first, duplicate] = await Promise.all([queue('same-key'), queue('same-key')])
    assert.deepEqual(first, duplicate)
    await assert.rejects(queue('pending'), { code: 'inviteRateLimited' })
    assert.equal(await worker.process(first.requestId), 'ACCEPTED_TECHNICAL')
    assert.equal(await worker.process(first.requestId), 'NOT_SENT')
    await assert.rejects(queue('within-15m'), { code: 'inviteRateLimited' })
    await connection.query(`UPDATE schedule_telegram_invite_outbox SET started_at=now()-interval '61 minutes'
      WHERE id=:id`, { replacements: { id: first.requestId } })
    const second = await queue('second')
    assert.equal(await worker.process(second.requestId), 'ACCEPTED_TECHNICAL')
    await connection.query(`UPDATE schedule_telegram_invite_outbox SET started_at=now()-interval '31 minutes'
      WHERE id=:id`, { replacements: { id: second.requestId } })
    const third = await queue('third')
    assert.equal(await worker.process(third.requestId), 'ACCEPTED_TECHNICAL')
    await connection.query(`UPDATE schedule_telegram_invite_outbox SET started_at=now()-interval '16 minutes'
      WHERE id=:id`, { replacements: { id: third.requestId } })
    await assert.rejects(queue('fourth'), { code: 'inviteRateLimited' })
    // The worker can be re-instantiated without losing the durable window or retransmitting.
    assert.equal(await new ScheduleTelegramInviteWorker({ db, config, adapter: worker.adapter }).process(third.requestId), 'NOT_SENT')
    const [secret] = await select(`SELECT i.id,i.token_secret FROM schedule_telegram_invites i
      JOIN schedule_telegram_invite_outbox o ON o.invite_id=i.id WHERE o.id=:id`, { id: third.requestId })
    const token = openToken(secret.token_secret, config.encryptionKey)
    const makeUpdate = update_id => ({ update_id, message: { message_id: 1, from: { id: telegramId },
      chat: { id: telegramId, type: 'private' }, contact: { user_id: telegramId, phone_number: user.phone.slice(1) } } })
    assert.deepEqual(await identity.activate({ token, update: makeUpdate(updateId) }), { activated: true })
    assert.equal((await select('SELECT count(*)::integer AS n FROM schedule_telegram_updates WHERE update_id=:updateId', { updateId }))[0].n, 1)
    await assert.rejects(identity.activate({ token, update: makeUpdate(updateId) }), { code: 'invalidInvite' })
    await assert.rejects(connection.query(`INSERT INTO schedule_telegram_bindings
      (user_id,telegram_user_id,invite_id,update_id) VALUES (:userId,:telegramId,:inviteId,:updateId)`,
    { replacements: { userId: admin.id, telegramId: telegramId + 1, inviteId: secret.id, updateId: updateId + 1 } }),
    error => error.parent?.code === '23505')
    await assert.rejects(connection.query('INSERT INTO schedule_telegram_updates (update_id) VALUES (:updateId)',
      { replacements: { updateId } }), error => error.parent?.code === '23505')
    const proposalId = randomUUID()
    await connection.query(`INSERT INTO schedule_telegram_proposals
      (id,user_id,action,payload,payload_hash,telegram_chat_id,telegram_message_id,token_hash,expires_at)
      VALUES (:id,:userId,'CANCEL','{}'::jsonb,:hash,:telegramId,5,:tokenHash,now()+interval '1 hour')`,
    { replacements: { id: proposalId, userId: user.id, hash: hash('payload'), telegramId, tokenHash: hash('first') } })
    await assert.rejects(connection.query(`UPDATE schedule_telegram_proposals SET payload='{"forged":true}'::jsonb WHERE id=:id`,
      { replacements: { id: proposalId } }), error => error.parent?.code === '23514')
    const proposalUpdateId = updateId + 2
    await connection.query('INSERT INTO schedule_telegram_updates (update_id) VALUES (:updateId)',
      { replacements: { updateId: proposalUpdateId } })
    await connection.query('UPDATE schedule_telegram_proposals SET consumed_at=now(),consumed_update_id=:updateId WHERE id=:id',
      { replacements: { id: proposalId, updateId: proposalUpdateId } })
    await assert.rejects(connection.query('UPDATE schedule_telegram_proposals SET consumed_at=now() WHERE id=:id',
      { replacements: { id: proposalId } }), error => error.parent?.code === '23514')
    const pendingId = randomUUID()
    await connection.query(`INSERT INTO schedule_telegram_proposals
      (id,user_id,action,payload,payload_hash,telegram_chat_id,telegram_message_id,token_hash,expires_at)
      VALUES (:id,:userId,'CREATE','{}'::jsonb,:hash,:telegramId,6,:tokenHash,now()+interval '1 hour')`,
    { replacements: { id: pendingId, userId: user.id, hash: hash('pending-payload'), telegramId,
      tokenHash: hash('pending-token') } })
    await assert.rejects(connection.query('UPDATE schedule_telegram_proposals SET consumed_at=now() WHERE id=:id',
      { replacements: { id: pendingId } }), error => error.parent?.code === '23514')
    await assert.rejects(connection.query(`UPDATE schedule_telegram_proposals SET consumed_at=now(),
      consumed_update_id=:updateId WHERE id=:id`,
    { replacements: { id: pendingId, updateId: proposalUpdateId } }),
    error => error.parent?.code === '23505')
    const expiredId = randomUUID()
    await connection.query(`INSERT INTO schedule_telegram_proposals
      (id,user_id,action,payload,payload_hash,telegram_chat_id,telegram_message_id,token_hash,created_at,expires_at)
      VALUES (:id,:userId,'CANCEL','{}'::jsonb,:hash,:telegramId,7,:tokenHash,
        now()-interval '2 hours',now()-interval '1 hour')`,
    { replacements: { id: expiredId, userId: user.id, hash: hash('expired-payload'), telegramId,
      tokenHash: hash('expired-token') } })
    const expiredUpdateId = updateId + 3
    await connection.query('INSERT INTO schedule_telegram_updates (update_id) VALUES (:updateId)',
      { replacements: { updateId: expiredUpdateId } })
    await assert.rejects(connection.query(`UPDATE schedule_telegram_proposals
      SET consumed_at=now(),consumed_update_id=:updateId WHERE id=:id`,
    { replacements: { id: expiredId, updateId: expiredUpdateId } }), error => error.parent?.code === '23514')
    await access.set(admin.id, user.id, false)
    assert.ok((await select('SELECT revoked_at FROM schedule_telegram_proposals WHERE id=:id', { id: pendingId }))[0].revoked_at)
    await assert.rejects(connection.query('UPDATE schedule_telegram_proposals SET consumed_at=now() WHERE id=:id',
      { replacements: { id: pendingId } }), error => error.parent?.code === '23514')
    assert.equal((await select('SELECT count(*)::integer AS n FROM schedule_telegram_updates WHERE update_id=:updateId', { updateId }))[0].n, 1)
    const other = await db.models.User.create({ name: `Other ${id}`, email: `other-${id}@example.test`,
      password: id, role: 'user', phone: '+5511888776655' })
    await access.set(admin.id, other.id, true)
    const queueOther = key => connection.transaction(async transaction => {
      const locked = await db.models.User.findByPk(other.id, { transaction, lock: transaction.LOCK.UPDATE })
      return service.create({ user: locked, key, transaction, config })
    })
    const preCall = await queueOther('pre-call')
    const preCallWorker = new ScheduleTelegramInviteWorker({ db, config, adapter: {
      baseUrl: 'fake', instance: 'fake', apiKey: 'fake', async send() {
        throw Object.assign(new Error('before transport'), { submitted: false })
      },
    } })
    assert.equal(await preCallWorker.process(preCall.requestId), 'PRE_CALL_FAILED')
    const uncertainRequest = await queueOther('uncertain')
    let submitted = 0
    const uncertainWorker = new ScheduleTelegramInviteWorker({ db, config, adapter: {
      baseUrl: 'fake', instance: 'fake', apiKey: 'fake', async send() {
        submitted++
        throw Object.assign(new Error('after transport'), { submitted: true })
      },
    } })
    assert.deepEqual((await Promise.all([uncertainWorker.process(uncertainRequest.requestId),
      uncertainWorker.process(uncertainRequest.requestId)])).sort(), ['NOT_SENT', 'UNCERTAIN'])
    assert.equal(submitted, 1)
    assert.equal(await uncertainWorker.process(uncertainRequest.requestId), 'NOT_SENT')
    await assert.rejects(queueOther('uncertain-retry'), { code: 'inviteRateLimited' })
    const [otherInvite] = await select(`SELECT i.id,i.token_secret FROM schedule_telegram_invites i
      JOIN schedule_telegram_invite_outbox o ON o.invite_id=i.id WHERE o.id=:id`, { id: uncertainRequest.requestId })
    const otherToken = openToken(otherInvite.token_secret, config.encryptionKey)
    await access.set(admin.id, other.id, false)
    await assert.rejects(identity.activate({ token: otherToken, update: makeUpdate(updateId + 1) }),
      { code: 'invalidInvite' })
    assert.equal((await select('SELECT count(*)::integer AS n FROM schedule_telegram_updates WHERE update_id=:updateId',
      { updateId: updateId + 1 }))[0].n, 0)
  } finally { await connection.close() }
})