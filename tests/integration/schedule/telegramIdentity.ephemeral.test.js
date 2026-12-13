import test from 'node:test'
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { QueryTypes } from 'sequelize'

let sharedConnection
test.after(async () => { if (sharedConnection) await sharedConnection.close() })

test('T049: self-contact, phone collision, replay rollback and reactivation require a fresh invitation on PG17', {
  skip: process.env.T049_EPHEMERAL_POSTGRES_APPROVED !== '1',
}, async () => {
  assert.equal(process.env.NODE_ENV, 'test')
  assert.equal(process.env.DB_HOST, '127.0.0.1')
  assert.equal(process.env.DB_PORT, '55449')
  assert.equal(process.env.DB_DATABASE, 'feature006_t049_ephemeral')
  const { default: db } = await import('../../../src/database/index.js')
  const { createScheduleTelegramAccessService } = await import('../../../src/app/services/ScheduleTelegramAccessService.js')
  const { ScheduleTelegramInviteService, openToken } = await import('../../../src/app/services/ScheduleTelegramInviteService.js')
  const { createScheduleTelegramIdentityService } = await import('../../../src/app/services/ScheduleTelegramIdentityService.js')
  const connection = db.connection
  sharedConnection = connection
  const config = { bot: 'TestBot', ttl: 3600, encryptionKey: 'ab'.repeat(32) }
  const uid = randomUUID()
  const base = Number.parseInt(uid.replaceAll('-', '').slice(0, 11), 16)
  const phone = '+5511987654321'
  const update = (telegramId, updateId, contactPhone = phone, contactId = telegramId) => ({
    update_id: updateId, message: { message_id: 1, from: { id: telegramId },
      chat: { id: telegramId, type: 'private' },
      contact: { user_id: contactId, phone_number: contactPhone.slice(1) } },
  })
  const select = (sql, replacements = {}) => connection.query(sql, { type: QueryTypes.SELECT, replacements })
  {
    assert.equal((await select('SELECT count(*)::integer AS n FROM "SequelizeMeta"'))[0].n, 41)
    const admin = await db.models.User.create({ name: `Admin ${uid}`, email: `admin-${uid}@example.test`,
      password: uid, role: 'admin' })
    const user = await db.models.User.create({ name: `Worker ${uid}`, email: `worker-${uid}@example.test`,
      password: uid, role: 'user', phone })
    const access = createScheduleTelegramAccessService(db)
    const invites = new ScheduleTelegramInviteService(db)
    const identity = createScheduleTelegramIdentityService(db, async () => true) // internal test only; never HTTP
    const invite = async key => {
      const request = await connection.transaction(async transaction => {
        const locked = await db.models.User.findByPk(user.id, { transaction, lock: transaction.LOCK.UPDATE })
        return invites.create({ user: locked, key, transaction, config })
      })
      const [row] = await select(`SELECT i.id,i.token_secret,i.consumed_at FROM schedule_telegram_invites i
        JOIN schedule_telegram_invite_outbox o ON o.invite_id=i.id WHERE o.id=:id`, { id: request.requestId })
      return { id: row.id, token: openToken(row.token_secret, config.encryptionKey) }
    }
    await access.set(admin.id, user.id, true)
    const first = await invite('first')
    await assert.rejects(identity.activate({ token: first.token, update: update(base, base, phone, base + 1) }),
      { code: 'invalidContact' })
    // A different, already-claimed update is rejected without consuming the invitation.
    await connection.query('INSERT INTO schedule_telegram_updates(update_id) VALUES (:id)', { replacements: { id: base } })
    await assert.rejects(identity.activate({ token: first.token, update: update(base, base) }),
      { code: 'telegramIdentityConflict' })
    assert.equal((await select('SELECT consumed_at FROM schedule_telegram_invites WHERE id=:id', { id: first.id }))[0].consumed_at, null)
    const firstUpdate = base + 1
    assert.deepEqual(await identity.activate({ token: first.token, update: update(base, firstUpdate) }), { activated: true })
    await assert.rejects(identity.activate({ token: first.token, update: update(base, firstUpdate) }),
      { code: 'invalidInvite' })
    await access.set(admin.id, user.id, false)
    assert.ok((await select('SELECT revoked_at FROM schedule_telegram_bindings WHERE user_id=:id', { id: user.id }))[0].revoked_at)
    await assert.rejects(identity.activate({ token: first.token, update: update(base, base + 2) }),
      { code: 'invalidInvite' })
    await access.set(admin.id, user.id, true)
    const fresh = await invite('reactivate')
    assert.notEqual(fresh.token, first.token)
    await assert.rejects(identity.activate({ token: first.token, update: update(base, base + 3) }),
      { code: 'invalidInvite' })
    assert.deepEqual(await identity.activate({ token: fresh.token, update: update(base + 1, base + 4) }),
      { activated: true })
    assert.equal((await select('SELECT invite_id,revoked_at FROM schedule_telegram_bindings WHERE user_id=:id',
      { id: user.id }))[0].invite_id, fresh.id)
    assert.equal((await select('SELECT count(*)::integer AS n FROM schedule_telegram_updates WHERE update_id=:id',
      { id: base + 3 }))[0].n, 0)
    // A valid self-contact cannot disambiguate two active accounts sharing the registered phone.
    await access.set(admin.id, user.id, false)
    await access.set(admin.id, user.id, true)
    const collisionInvite = await invite('phone-collision')
    await db.models.User.create({ name: `Duplicate ${uid}`, email: `duplicate-${uid}@example.test`,
      password: uid, role: 'user', phone })
    const failedUpdate = base + 5
    const before = (await select('SELECT count(*)::integer AS n FROM schedule_audits WHERE actor_user_id=:id AND action=\'TELEGRAM_BINDING_ACTIVATED\'',
      { id: user.id }))[0].n
    await assert.rejects(identity.activate({ token: collisionInvite.token, update: update(base + 2, failedUpdate) }),
      { code: 'invalidInvite' })
    assert.equal((await select('SELECT consumed_at FROM schedule_telegram_invites WHERE id=:id',
      { id: collisionInvite.id }))[0].consumed_at, null)
    assert.equal((await select('SELECT count(*)::integer AS n FROM schedule_telegram_updates WHERE update_id=:id',
      { id: failedUpdate }))[0].n, 0)
    assert.ok((await select('SELECT revoked_at FROM schedule_telegram_bindings WHERE user_id=:id',
      { id: user.id }))[0].revoked_at)
    assert.equal((await select('SELECT count(*)::integer AS n FROM schedule_audits WHERE actor_user_id=:id AND action=\'TELEGRAM_BINDING_ACTIVATED\'',
      { id: user.id }))[0].n, before)
  }
})

test('T049: concurrent phone update commits before activation rechecks uniqueness', {
  skip: process.env.T049_EPHEMERAL_POSTGRES_APPROVED !== '1',
}, async () => {
  assert.equal(process.env.DB_PORT, '55449')
  assert.equal(process.env.DB_DATABASE, 'feature006_t049_ephemeral')
  const { default: db } = await import('../../../src/database/index.js')
  const { ScheduleTelegramInviteService, openToken } = await import('../../../src/app/services/ScheduleTelegramInviteService.js')
  const { createScheduleTelegramIdentityService } = await import('../../../src/app/services/ScheduleTelegramIdentityService.js')
  const { createScheduleTelegramAccessService } = await import('../../../src/app/services/ScheduleTelegramAccessService.js')
  const connection = db.connection
  const uid = randomUUID()
  const phone = '+5511987654311'
  const telegramId = Number.parseInt(uid.replaceAll('-', '').slice(0, 11), 16)
  const updateId = telegramId + 10
  const config = { bot: 'TestBot', ttl: 3600, encryptionKey: 'cd'.repeat(32) }
  let writer
  try {
    const admin = await db.models.User.create({ name: `Admin ${uid}`, email: `admin-${uid}@example.test`, password: uid, role: 'admin' })
    const invited = await db.models.User.create({ name: `Invited ${uid}`, email: `invited-${uid}@example.test`, password: uid, phone })
    const other = await db.models.User.create({ name: `Other ${uid}`, email: `other-${uid}@example.test`, password: uid,
      phone: '+5511987654312' })
    await createScheduleTelegramAccessService(db).set(admin.id, invited.id, true)
    const request = await connection.transaction(async transaction => {
      const user = await db.models.User.findByPk(invited.id, { transaction, lock: transaction.LOCK.UPDATE })
      return new ScheduleTelegramInviteService(db).create({ user, key: uid, transaction, config })
    })
    const [secret] = await connection.query(`SELECT i.id,i.token_secret FROM schedule_telegram_invites i
      JOIN schedule_telegram_invite_outbox o ON o.invite_id=i.id WHERE o.id=:id`,
    { replacements: { id: request.requestId }, type: QueryTypes.SELECT })
    const token = openToken(secret.token_secret, config.encryptionKey)
    const update = { update_id: updateId, message: { message_id: 1, from: { id: telegramId },
      chat: { id: telegramId, type: 'private' }, contact: { user_id: telegramId, phone_number: phone.slice(1) } } }
    // A committed User UPDATE holds ROW EXCLUSIVE, which conflicts with the
    // activation's SHARE table lock even though the invited row is different.
    writer = await connection.transaction()
    await other.update({ phone }, { transaction: writer })
    const [owner] = await connection.query('SELECT pg_backend_pid() AS pid', { transaction: writer, type: QueryTypes.SELECT })
    let settled = false
    const attempt = createScheduleTelegramIdentityService(db, async () => true)
      .activate({ token, update }).then(value => { settled = true; return { value } },
        error => { settled = true; return { error } })
    try {
      let waiting = false
      for (let n = 0; n < 100; n++) {
        const [rows] = await connection.query(`SELECT 1 FROM pg_stat_activity
          WHERE cardinality(pg_blocking_pids(pid))>0 AND :owner = ANY(pg_blocking_pids(pid))`,
        { replacements: { owner: owner.pid } })
        if (rows.length) { waiting = true; break }
        await new Promise(resolve => setTimeout(resolve, 20))
      }
      assert.equal(waiting, true, 'activation must wait for the phone writer')
      assert.equal(settled, false)
    } finally { await writer.commit(); writer = null }
    assert.equal((await attempt).error?.code, 'invalidInvite')
    const [invite] = await connection.query('SELECT consumed_at FROM schedule_telegram_invites WHERE id=:id',
      { replacements: { id: secret.id }, type: QueryTypes.SELECT })
    assert.equal(invite.consumed_at, null)
    const [binding] = await connection.query('SELECT count(*)::integer AS n FROM schedule_telegram_bindings WHERE user_id=:id',
      { replacements: { id: invited.id }, type: QueryTypes.SELECT })
    assert.equal(binding.n, 0)
    const [replay] = await connection.query('SELECT count(*)::integer AS n FROM schedule_telegram_updates WHERE update_id=:id',
      { replacements: { id: updateId }, type: QueryTypes.SELECT })
    assert.equal(replay.n, 0)
  } finally {
    if (writer) await writer.rollback()
  }
})