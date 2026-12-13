import test from 'node:test'
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'

test('admin HTTP queues a sanitized invite once with Origin/CSRF and persistent idempotency', {
  skip: process.env.RUN_POSTGRES_SCHEDULE_INTEGRATION !== '1',
}, async () => {
  assert.equal(process.env.DB_DATABASE, 'feature006_test')
  const { default: app } = await import('../../../src/app.js')
  const { default: db } = await import('../../../src/database/index.js')
  const { QueryTypes } = await import('sequelize')
  const id = randomUUID()
  const password = `test-${id}`
  const admin = await db.models.User.create({ name: `Admin ${id}`, email: `admin-${id}@example.test`, password, role: 'admin' })
  const user = await db.models.User.create({ name: `Invite ${id}`, email: `invite-${id}@example.test`, password,
    phone: '+5511777777777' })
  const server = app.listen(0, '127.0.0.1')
  const prior = Object.fromEntries(['SCHEDULE_TELEGRAM_BOT_USERNAME', 'SCHEDULE_TELEGRAM_INVITE_TTL_SECONDS',
    'SCHEDULE_TELEGRAM_INVITE_ENCRYPTION_KEY'].map(k => [k, process.env[k]]))
  try {
    process.env.SCHEDULE_TELEGRAM_BOT_USERNAME = 'TestBot'
    process.env.SCHEDULE_TELEGRAM_INVITE_TTL_SECONDS = '3600'
    process.env.SCHEDULE_TELEGRAM_INVITE_ENCRYPTION_KEY = '56'.repeat(32)
    await new Promise(resolve => server.once('listening', resolve))
    const base = `http://127.0.0.1:${server.address().port}`
    const login = async person => {
      const res = await fetch(`${base}/session/user`, { method: 'POST', headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ email: person.email, password }) })
      assert.equal(res.status, 200)
      return Object.fromEntries(res.headers.getSetCookie().map(line => line.split(';')[0].split('=')))
    }
    const adminJar = await login(admin)
    const userJar = await login(user)
    const path = `/schedule/telegram/users/${user.id}/invitations`
    const request = (jar, overrides = {}) => fetch(`${base}${path}`, { method: 'POST', headers: {
      origin: 'http://localhost:5173', cookie: Object.entries(jar).map(([k, v]) => `${k}=${v}`).join('; '),
      'x-csrf-token': jar.csrf_token, 'Idempotency-Key': `test-${id}`, ...overrides,
    } })
    assert.equal((await request(userJar)).status, 403)
    assert.equal((await request(adminJar, { 'x-csrf-token': 'bad' })).status, 403)
    assert.equal((await request(adminJar, { origin: 'https://evil.invalid' })).status, 403)
    assert.equal((await request(adminJar)).status, 403)
    delete process.env.SCHEDULE_TELEGRAM_BOT_USERNAME
    delete process.env.SCHEDULE_TELEGRAM_INVITE_TTL_SECONDS
    delete process.env.SCHEDULE_TELEGRAM_INVITE_ENCRYPTION_KEY
    const access = await fetch(`${base}/schedule/telegram/users/${user.id}/access`, { method: 'PUT', headers: {
      origin: 'http://localhost:5173', cookie: Object.entries(adminJar).map(([k, v]) => `${k}=${v}`).join('; '),
      'x-csrf-token': adminJar.csrf_token,
    } })
    assert.equal(access.status, 200)
    process.env.SCHEDULE_TELEGRAM_BOT_USERNAME = 'TestBot'
    process.env.SCHEDULE_TELEGRAM_INVITE_TTL_SECONDS = '3600'
    process.env.SCHEDULE_TELEGRAM_INVITE_ENCRYPTION_KEY = '56'.repeat(32)
    const first = await request(adminJar)
    assert.equal(first.status, 200, await first.clone().text())
    const payload = await first.json()
    assert.deepEqual(Object.keys(payload).sort(), ['queued', 'requestId'])
    assert.deepEqual(await (await request(adminJar)).json(), payload)
    const [rows] = await db.connection.query(`SELECT count(*)::integer AS total FROM schedule_telegram_invite_outbox
      WHERE user_id=:userId`, { replacements: { userId: user.id }, type: QueryTypes.SELECT }).then(r => [r])
    assert.equal(rows[0].total, 1)
    const disable = await fetch(`${base}/schedule/telegram/users/${user.id}/access`, { method: 'DELETE', headers: {
      origin: 'http://localhost:5173', cookie: Object.entries(adminJar).map(([k, v]) => `${k}=${v}`).join('; '),
      'x-csrf-token': adminJar.csrf_token,
    } })
    assert.equal(disable.status, 200)
    assert.equal((await request(adminJar)).status, 403)
  } finally {
    await new Promise(resolve => server.close(resolve))
    for (const [key, value] of Object.entries(prior)) {
      if (value === undefined) delete process.env[key]
      else process.env[key] = value
    }
  }
})

test('Telegram invite persistence, idempotency, quotas, fake delivery and revocation', {
  skip: process.env.RUN_POSTGRES_SCHEDULE_INTEGRATION !== '1',
}, async () => {
  assert.equal(process.env.DB_HOST, '127.0.0.1')
  assert.equal(process.env.DB_PORT, '5433')
  assert.equal(process.env.DB_DATABASE, 'feature006_test')
  const { default: db } = await import('../../../src/database/index.js')
  const { ScheduleTelegramInviteService } = await import('../../../src/app/services/ScheduleTelegramInviteService.js')
  const { ScheduleTelegramInviteWorker } = await import('../../../src/app/services/ScheduleTelegramInviteWorker.js')
  const { createScheduleTelegramAccessService } = await import('../../../src/app/services/ScheduleTelegramAccessService.js')
  const { QueryTypes } = await import('sequelize')
  const config = { bot: 'TestBot', ttl: 3600, encryptionKey: '12'.repeat(32) }
  const access = createScheduleTelegramAccessService(db)
  const service = new ScheduleTelegramInviteService(db)
  const id = randomUUID()
  const admin = await db.models.User.create({ name: `Admin ${id}`, email: `admin-${id}@example.test`, password: `test-${id}`, role: 'admin' })
  const user = await db.models.User.create({ name: `Invite ${id}`, email: `invite-${id}@example.test`, password: `test-${id}`, phone: '+5511999999999' })
  const queue = async key => db.connection.transaction(async transaction => {
    const locked = await db.models.User.findByPk(user.id, { transaction, lock: transaction.LOCK.UPDATE })
    return service.create({ user: locked, key, transaction, config })
  })
  const state = async requestId => (await db.connection.query(`SELECT state FROM schedule_telegram_invite_outbox WHERE id=:id`,
    { replacements: { id: requestId }, type: QueryTypes.SELECT }))[0].state
  try {
    await access.set(admin.id, user.id, true)
    const [first, duplicate] = await Promise.all([queue('first'), queue('first')])
    assert.deepEqual(duplicate, first)
    await assert.rejects(queue('next'), { code: 'inviteRateLimited' })
    const captured = []
    const adapter = { baseUrl: 'fake', instance: 'fake', apiKey: 'fake', async send(payload) {
      captured.push(payload)
      return { state: 'ACCEPTED_TECHNICAL', delivered: false }
    } }
    const worker = new ScheduleTelegramInviteWorker({ db, adapter, config })
    assert.equal(await worker.process(first.requestId), 'ACCEPTED_TECHNICAL')
    assert.equal(await worker.process(first.requestId), 'NOT_SENT')
    assert.equal(captured.length, 1)
    assert.equal(captured[0].number, '5511999999999')
    assert.match(captured[0].link, /^https:\/\/t\.me\/TestBot\?start=[A-Za-z0-9_-]{43}$/)
    await assert.rejects(queue('second'), { code: 'inviteRateLimited' })
    await access.set(admin.id, user.id, false)
    const [invites] = await db.connection.query(`SELECT token_hash,token_secret,revoked_at FROM schedule_telegram_invites WHERE user_id=:userId`,
      { replacements: { userId: user.id } })
    assert.equal(invites.length, 1)
    assert.ok(invites[0].revoked_at)
    assert.ok(!invites[0].token_secret.includes(captured[0].link.split('start=')[1]))
    await assert.rejects(db.connection.transaction(transaction => service.consumeVerified({
      token: captured[0].link.split('start=')[1], userId: user.id, transaction,
    })), { code: 'invalidInvite' })
    assert.equal(await state(first.requestId), 'ACCEPTED_TECHNICAL')
    await assert.rejects(queue('after-revoke'), { code: 'invalidInvite' })
    await access.set(admin.id, user.id, true)
    await assert.rejects(queue('still-limited'), { code: 'inviteRateLimited' })
  } finally {
    // Keep the test database's history: do not delete test rows or reset the database.
  }
})

test('pre-call failure does not consume quota; concurrent workers submit once; uncertainty never retries', {
  skip: process.env.RUN_POSTGRES_SCHEDULE_INTEGRATION !== '1',
}, async () => {
  const { default: db } = await import('../../../src/database/index.js')
  const { ScheduleTelegramInviteService } = await import('../../../src/app/services/ScheduleTelegramInviteService.js')
  const { ScheduleTelegramInviteWorker } = await import('../../../src/app/services/ScheduleTelegramInviteWorker.js')
  const { createScheduleTelegramAccessService } = await import('../../../src/app/services/ScheduleTelegramAccessService.js')
  const { QueryTypes } = await import('sequelize')
  const config = { bot: 'TestBot', ttl: 3600, encryptionKey: '34'.repeat(32) }
  const id = randomUUID()
  const admin = await db.models.User.create({ name: `Admin ${id}`, email: `admin-${id}@example.test`, password: `test-${id}`, role: 'admin' })
  const user = await db.models.User.create({ name: `Invite ${id}`, email: `invite-${id}@example.test`, password: `test-${id}`, phone: '+5511888888888' })
  const access = createScheduleTelegramAccessService(db)
  const service = new ScheduleTelegramInviteService(db)
  const queue = key => db.connection.transaction(async transaction => {
    const locked = await db.models.User.findByPk(user.id, { transaction, lock: transaction.LOCK.UPDATE })
    return service.create({ user: locked, key, transaction, config })
  })
  const getState = async requestId => (await db.connection.query(`SELECT state FROM schedule_telegram_invite_outbox WHERE id=:id`,
    { replacements: { id: requestId }, type: QueryTypes.SELECT }))[0].state
  await access.set(admin.id, user.id, true)
  const first = await queue('pre-call')
  let calls = 0
  const preCall = new ScheduleTelegramInviteWorker({ db, config, adapter: {
    baseUrl: 'fake', instance: 'fake', apiKey: 'fake', async send() {
      calls++; throw Object.assign(new Error('not sent'), { submitted: false })
    },
  } })
  assert.equal(await preCall.process(first.requestId), 'PRE_CALL_FAILED')
  assert.equal(await getState(first.requestId), 'PRE_CALL_FAILED')
  const second = await queue('uncertain')
  const uncertain = new ScheduleTelegramInviteWorker({ db, config, adapter: {
    baseUrl: 'fake', instance: 'fake', apiKey: 'fake', async send() {
      calls++; throw Object.assign(new Error('timeout'), { submitted: true })
    },
  } })
  assert.deepEqual(await Promise.all([uncertain.process(second.requestId), uncertain.process(second.requestId)]),
    ['UNCERTAIN', 'NOT_SENT'])
  assert.equal(calls, 2)
  assert.equal(await getState(second.requestId), 'UNCERTAIN')
  assert.equal(await uncertain.process(second.requestId), 'NOT_SENT')
  await assert.rejects(queue('replay'), { code: 'inviteRateLimited' })
  const { openToken } = await import('../../../src/app/services/ScheduleTelegramInviteService.js')
  const [secret] = await db.connection.query(`SELECT i.token_secret FROM schedule_telegram_invites i
    JOIN schedule_telegram_invite_outbox o ON o.invite_id=i.id WHERE o.id=:id`,
  { replacements: { id: second.requestId }, type: QueryTypes.SELECT })
  const token = openToken(secret.token_secret, config.encryptionKey)
  assert.ok(await db.connection.transaction(transaction => service.consumeVerified({ token, userId: user.id, transaction })))
  await assert.rejects(db.connection.transaction(transaction => service.consumeVerified({ token, userId: user.id, transaction })),
    { code: 'invalidInvite' })
  await access.set(admin.id, user.id, false)
  assert.equal(await uncertain.process(second.requestId), 'NOT_SENT')
})

test('rolling 24-hour quota rejects a fourth submitted attempt even beyond 15-minute spacing', {
  skip: process.env.RUN_POSTGRES_SCHEDULE_INTEGRATION !== '1',
}, async () => {
  assert.equal(process.env.DB_DATABASE, 'feature006_test')
  const { default: db } = await import('../../../src/database/index.js')
  const { ScheduleTelegramInviteService } = await import('../../../src/app/services/ScheduleTelegramInviteService.js')
  const { ScheduleTelegramInviteWorker } = await import('../../../src/app/services/ScheduleTelegramInviteWorker.js')
  const { createScheduleTelegramAccessService } = await import('../../../src/app/services/ScheduleTelegramAccessService.js')
  const id = randomUUID()
  const admin = await db.models.User.create({ name: `Admin ${id}`, email: `admin-${id}@example.test`, password: `test-${id}`, role: 'admin' })
  const user = await db.models.User.create({ name: `Invite ${id}`, email: `invite-${id}@example.test`,
    password: `test-${id}`, phone: '+5511666666666' })
  const config = { bot: 'TestBot', ttl: 3600, encryptionKey: '78'.repeat(32) }
  const service = new ScheduleTelegramInviteService(db)
  const worker = new ScheduleTelegramInviteWorker({ db, config, adapter: {
    baseUrl: 'fake', instance: 'fake', apiKey: 'fake', async send() {
      return { state: 'ACCEPTED_TECHNICAL', delivered: false }
    },
  } })
  await createScheduleTelegramAccessService(db).set(admin.id, user.id, true)
  const queue = key => db.connection.transaction(async transaction => {
    const locked = await db.models.User.findByPk(user.id, { transaction, lock: transaction.LOCK.UPDATE })
    return service.create({ user: locked, key, transaction, config })
  })
  for (let n = 0; n < 3; n++) {
    const request = await queue(`quota-${n}`)
    assert.equal(await worker.process(request.requestId), 'ACCEPTED_TECHNICAL')
    // Move only this test's own attempt in time to exercise a rolling window.
    await db.connection.query(`UPDATE schedule_telegram_invite_outbox
      SET started_at=now()-((:minutes)::integer * interval '1 minute') WHERE id=:id`,
    { replacements: { minutes: 60 + n * 60, id: request.requestId } })
  }
  await assert.rejects(queue('fourth'), { code: 'inviteRateLimited' })
  await createScheduleTelegramAccessService(db).set(admin.id, user.id, false)
})