import test from 'node:test'
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { QueryTypes } from 'sequelize'

// Dedicated, disposable PG17 only. Never point these tests at feature006_test:5433.
test('T050: browser enables and queues a sanitized invitation; machine cannot resend or activate', {
  skip: process.env.T050_EPHEMERAL_POSTGRES_APPROVED !== '1',
}, async () => {
  assert.equal(process.env.NODE_ENV, 'test')
  assert.equal(process.env.DB_HOST, '127.0.0.1')
  assert.equal(process.env.DB_PORT, '55450')
  assert.equal(process.env.DB_DATABASE, 'feature006_t050_ephemeral')
  const prior = Object.fromEntries(['SCHEDULE_TELEGRAM_BOT_USERNAME', 'SCHEDULE_TELEGRAM_INVITE_TTL_SECONDS',
    'SCHEDULE_TELEGRAM_INVITE_ENCRYPTION_KEY', 'SCHEDULE_N8N_API_KEY'].map(key => [key, process.env[key]]))
  process.env.SCHEDULE_TELEGRAM_BOT_USERNAME = 'TestBot'
  process.env.SCHEDULE_TELEGRAM_INVITE_TTL_SECONDS = '3600'
  process.env.SCHEDULE_TELEGRAM_INVITE_ENCRYPTION_KEY = 'ef'.repeat(32)
  process.env.SCHEDULE_N8N_API_KEY = 'm'.repeat(40)
  const { default: db } = await import('../../../src/database/index.js')
  const { default: app } = await import('../../../src/app.js')
  let server
  try {
    const [meta] = await db.connection.query('SELECT count(*)::integer AS n FROM "SequelizeMeta"', { type: QueryTypes.SELECT })
    assert.equal(meta.n, 42)
    server = app.listen(0, '127.0.0.1')
    await new Promise(resolve => server.once('listening', resolve))
    const base = `http://127.0.0.1:${server.address().port}`
    const conversationUrl = `${base}/schedule/telegram/machine/conversation-access`
    const checkConversation = (body, key = 'm'.repeat(40)) => fetch(conversationUrl, { method: 'POST',
      headers: { authorization: `Bearer ${key}`, 'content-type': 'application/json' },
      body: JSON.stringify(body) })
    const expectConversation = async (telegramId, allowed) => {
      const response = await checkConversation({ telegramId })
      assert.equal(response.status, 200)
      const body = await response.json()
      assert.deepEqual(body, { allowed }, 'do not expose user, sector, phone or token')
      assert.deepEqual(Object.keys(body), ['allowed'])
    }
    const invalidKey = await checkConversation({ telegramId: '902' }, 'wrong')
    assert.equal(invalidKey.status, 401)
    assert.deepEqual(Object.keys(await invalidKey.json()), ['error'])
    await expectConversation('902', false)
    assert.deepEqual(await (await checkConversation({ telegramId: '903' })).json(), { allowed: false })
    assert.equal((await checkConversation({ telegramId: '902', from: { id: 902 } })).status, 400)
    await expectConversation('902 OR true', false)
    const id = randomUUID()
    const password = `test-${id}`
    const admin = await db.models.User.create({ name: `Admin ${id}`, email: `admin-${id}@example.test`, password,
      role: 'admin' })
    const user = await db.models.User.create({ name: `Worker ${id}`, email: `worker-${id}@example.test`, password,
      phone: '+5511987654100' })
    const login = async person => {
      const response = await fetch(`${base}/session/user`, { method: 'POST', headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ email: person.email, password }) })
      assert.equal(response.status, 200)
      return Object.fromEntries(response.headers.getSetCookie().map(line => line.split(';')[0].split('=')))
    }
    const adminJar = await login(admin)
    const userJar = await login(user)
    const accessPath = `/schedule/telegram/users/${user.id}/access`
    const invitePath = `/schedule/telegram/users/${user.id}/invitations`
    const send = (path, method, jar, extra = {}) => fetch(`${base}${path}`, { method, headers: {
      origin: 'http://localhost:5173', cookie: Object.entries(jar).map(([key, value]) => `${key}=${value}`).join('; '),
      'x-csrf-token': jar.csrf_token, ...extra,
    } })
    assert.equal((await send(accessPath, 'PUT', userJar)).status, 403)
    assert.equal((await send(accessPath, 'PUT', adminJar, { origin: 'https://evil.invalid' })).status, 403)
    assert.equal((await send(accessPath, 'PUT', adminJar, { 'x-csrf-token': 'wrong' })).status, 403)
    assert.deepEqual(await (await send(accessPath, 'PUT', adminJar)).json(), { userId: user.id, enabled: true })
    assert.deepEqual(await (await send(accessPath, 'PUT', adminJar)).json(),
      { userId: user.id, enabled: true }, 'repeated enable does not queue another invite')
    const pending = await db.connection.query(`SELECT o.id,o.state,i.id AS invite_id,i.token_hash,i.token_secret,i.phone_snapshot
      FROM schedule_telegram_invite_outbox o JOIN schedule_telegram_invites i ON i.id=o.invite_id
      WHERE o.user_id=:id`, { replacements: { id: user.id }, type: QueryTypes.SELECT })
    assert.equal(pending.length, 1, 'enable queues one invitation when configured')
    assert.equal(pending[0].state, 'PENDING')
    assert.equal(pending[0].phone_snapshot, user.phone)
    assert.match(pending[0].token_hash, /^[0-9a-f]{64}$/)
    // Seed only the persisted result of an independently verified activation;
    // this fixture is NOT evidence of a real Telegram-origin ingress.
    await db.connection.query(`INSERT INTO schedule_telegram_bindings
      (user_id,telegram_user_id,invite_id,update_id) VALUES (:userId,902,:inviteId,901)`,
    { replacements: { userId: user.id, inviteId: pending[0].invite_id } })
    await expectConversation('902', false, 'binding alone must not grant a sector')
    const sector = await db.models.Sector.create({ code: `T${id.slice(0, 12)}`, name: `Sector ${id}` })
    await db.models.UserSector.create({ user_id: user.id, sector_id: sector.id, granted_by: admin.id })
    await expectConversation('902', true)
    const { createScheduleTelegramProposalService } = await import('../../../src/app/services/ScheduleTelegramProposalService.js')
    const { createScheduleCalendarAclService } = await import('../../../src/app/services/ScheduleCalendarAclService.js')
    const proposalService = createScheduleTelegramProposalService(db)
    const acl = createScheduleCalendarAclService(db)
    await assert.rejects(acl.eligibleReaders(sector.id), /GOOGLE_ACL_MAPPING_NOT_PREPARED/)
    await db.models.ScheduleSectorCalendarMapping.create({ sector_id: sector.id,
      calendar_id: `t050-${id}@example.test`, state: 'PREPARED', updated_by: admin.id })
    assert.deepEqual((await acl.eligibleReaders(sector.id)).sort(), [admin.id, user.id].sort())
    await assert.rejects(acl.reconcile(), /GOOGLE_ACL_REMOTE_VERIFICATION_REQUIRED/)
    const client = await db.models.Client.create({ name: `Client ${id}`, email: `client-${id}@example.test`,
      phone: '123', cep: '00000', rua: 'Rua', number_house: '1', bairro: 'Centro', cidade: 'SP', uf: 'SP' })
    const appointment = await db.models.Appointment.create({ sector_id: sector.id, client_id: client.id,
      type: 'VISIT', status: 'CONFIRMED', starts_at: new Date(Date.now() + 86400000),
      ends_at: new Date(Date.now() + 90000000), address_snapshot: { street: 'Rua' },
      address_source: 'DIRECT', creator_user_id: user.id, version: 1 })
    const prepare = () => proposalService.prepare({ userId: user.id, sectorId: sector.id, chatId: '902',
      messageId: 12, action: 'CANCEL', appointmentId: appointment.id, appointmentVersion: 1 })
    const proposal = await prepare()
    assert.deepEqual(Object.keys(proposal).sort(), ['action', 'appointmentId', 'appointmentVersion',
      'expiresInSeconds', 'proposalId', 'token'])
    const [storedProposal] = await db.connection.query(`SELECT token_hash,telegram_chat_id,telegram_message_id
      FROM schedule_telegram_proposals WHERE id=:id`,
    { replacements: { id: proposal.proposalId }, type: QueryTypes.SELECT })
    assert.equal(storedProposal.telegram_chat_id, '902')
    assert.equal(storedProposal.telegram_message_id, '12')
    assert.notEqual(storedProposal.token_hash, proposal.token)
    await assert.rejects(proposalService.prepare({ userId: user.id, sectorId: sector.id,
      chatId: '903', messageId: 12, action: 'CANCEL', appointmentId: appointment.id, appointmentVersion: 1 }),
    { code: 'proposalUnavailable' })
    await appointment.update({ version: 2 })
    await assert.rejects(prepare(), { code: 'proposalUnavailable' })
    const consumePrepared = async () => db.connection.transaction(async transaction => {
      await db.connection.query('INSERT INTO schedule_telegram_updates(update_id) VALUES (999001)', { transaction })
      await db.connection.query(`UPDATE schedule_telegram_proposals
        SET consumed_at=now(),consumed_update_id=999001 WHERE id=:id`,
      { replacements: { id: proposal.proposalId }, transaction })
    })
    await assert.rejects(consumePrepared(), /TELEGRAM_PROPOSAL_UNAVAILABLE/,
      'version changed after preparation must deny consumption')
    await appointment.update({ version: 1 })
    await user.update({ status_users: 'inactive' })
    await expectConversation('902', false)
    await assert.rejects(consumePrepared(), /TELEGRAM_PROPOSAL_UNAVAILABLE/,
      'inactive user cannot consume an old proposal')
    await user.update({ status_users: 'active' })
    await expectConversation('902', true)
    await user.reload() // Admin enabled access in a separate HTTP request.
    await user.update({ telegram_access_enabled: false })
    await expectConversation('902', false)
    await assert.rejects(consumePrepared(), /TELEGRAM_PROPOSAL_UNAVAILABLE/,
      'disabled access cannot consume an old proposal')
    await user.update({ telegram_access_enabled: true })
    await expectConversation('902', true)
    await db.models.UserSector.destroy({ where: { user_id: user.id, sector_id: sector.id } })
    await expectConversation('902', false)
    assert.deepEqual(await acl.eligibleReaders(sector.id), [admin.id])
    await assert.rejects(prepare(), { code: 'proposalUnavailable' })
    await assert.rejects(consumePrepared(), /TELEGRAM_PROPOSAL_UNAVAILABLE/,
      'sector removal after preparation must deny consumption')
    await db.models.UserSector.create({ user_id: user.id, sector_id: sector.id, granted_by: admin.id })
    await expectConversation('902', true)
    await db.connection.query('UPDATE schedule_telegram_proposals SET expires_at=now()-interval \'1 second\' WHERE id=:id',
      { replacements: { id: proposal.proposalId } }).then(
      () => assert.fail('proposal expiry is immutable'),
      error => assert.match(String(error), /TELEGRAM_PROPOSAL_IMMUTABLE/))
    await db.connection.query('UPDATE schedule_telegram_proposals SET revoked_at=now() WHERE id=:id',
      { replacements: { id: proposal.proposalId } })
    await assert.rejects(consumePrepared(), /TELEGRAM_PROPOSAL_UNAVAILABLE|consumed_at_check|violates check constraint/,
      'revoked proposal must never be consumed')
    const expiredId = randomUUID()
    await db.connection.query(`INSERT INTO schedule_telegram_proposals
      (id,user_id,action,payload,payload_hash,appointment_version,telegram_chat_id,
        telegram_message_id,token_hash,expires_at,created_at)
      SELECT :expiredId,user_id,action,payload,payload_hash,appointment_version,
        telegram_chat_id,telegram_message_id,:expiredHash,now()-interval '1 second',
        now()-interval '2 minutes' FROM schedule_telegram_proposals WHERE id=:id`,
    { replacements: { expiredId, expiredHash: 'a'.repeat(64), id: proposal.proposalId } })
    await assert.rejects(db.connection.transaction(async transaction => {
      await db.connection.query('INSERT INTO schedule_telegram_updates(update_id) VALUES (999002)', { transaction })
      await db.connection.query(`UPDATE schedule_telegram_proposals
        SET consumed_at=now(),consumed_update_id=999002 WHERE id=:expiredId`,
      { replacements: { expiredId }, transaction })
    }), /TELEGRAM_PROPOSAL_UNAVAILABLE/, 'an expired proposal cannot be consumed')
    await db.connection.query('UPDATE schedule_telegram_bindings SET revoked_at=now() WHERE user_id=:userId',
      { replacements: { userId: user.id } })
    await expectConversation('902', false)
    await expectConversation('903', false)
    await assert.rejects(prepare(), { code: 'proposalUnavailable' })
    const [revokedProposal] = await db.connection.query('SELECT revoked_at FROM schedule_telegram_proposals WHERE id=:id',
      { replacements: { id: proposal.proposalId }, type: QueryTypes.SELECT })
    assert.ok(revokedProposal.revoked_at, 'revoking binding also invalidates prepared proposals')
    await db.connection.query('UPDATE schedule_telegram_bindings SET revoked_at=NULL WHERE user_id=:userId',
      { replacements: { userId: user.id } })
    await expectConversation('902', true)
    assert.equal((await fetch(`${base}${accessPath}`, { method: 'PUT', headers: {
      authorization: `Bearer ${'m'.repeat(40)}`, origin: 'http://localhost:5173',
    } })).status, 401, 'machine credentials cannot enable access')
    const statusPath = `/schedule/telegram/users/${user.id}/invitations/status`
    assert.equal((await send(statusPath, 'GET', userJar)).status, 403)
    assert.equal((await fetch(`${base}${statusPath}`, { headers: {
      authorization: `Bearer ${'m'.repeat(40)}`,
    } })).status, 401)
    const status = await send(statusPath, 'GET', adminJar)
    assert.equal(status.status, 200)
    assert.deepEqual(await status.json(), { userId: user.id, enabled: true, bound: true,
      invitation: { state: 'PENDING', expired: false, consumed: false, revoked: false, deliveryConfirmed: false } })
    const { ScheduleTelegramInviteWorker } = await import('../../../src/app/services/ScheduleTelegramInviteWorker.js')
    const worker = new ScheduleTelegramInviteWorker({ db, config: { bot: 'TestBot', ttl: 3600,
      encryptionKey: 'ef'.repeat(32) }, adapter: { baseUrl: 'fake', instance: 'fake', apiKey: 'fake',
      async send({ number, link }) {
        assert.equal(number, user.phone.slice(1))
        assert.match(link, /^https:\/\/t\.me\/TestBot\?start=[A-Za-z0-9_-]{43}$/)
        return { state: 'ACCEPTED_TECHNICAL', delivered: false }
      } } })
    assert.equal(await worker.process(pending[0].id), 'ACCEPTED_TECHNICAL')
    assert.equal(await worker.process(pending[0].id), 'NOT_SENT', 'technical acceptance is not resent')
    assert.deepEqual((await (await send(statusPath, 'GET', adminJar)).json()).invitation,
      { state: 'ACCEPTED_TECHNICAL', expired: false, consumed: false, revoked: false, deliveryConfirmed: false })
    for (const [path, method] of [
      ['/schedule/telegram/machine/appointments', 'GET'],
      ['/schedule/telegram/machine/availability', 'GET'],
      ['/schedule/telegram/machine/proposals', 'POST'],
      [`/schedule/telegram/machine/proposals/${randomUUID()}`, 'GET'],
    ]) {
      assert.equal((await fetch(`${base}${path}`, { method })).status, 401)
      const denied = await fetch(`${base}${path}`, { method, headers: {
        authorization: `Bearer ${'m'.repeat(40)}`,
      } })
      assert.equal(denied.status, 401, 'machine key alone cannot enter browser-protected routes')
    }
    assert.equal((await fetch(`${base}/schedule/telegram/machine/proposals`, { method: 'POST',
      headers: { authorization: `Bearer ${'m'.repeat(40)}`, 'content-type': 'application/json' },
      body: JSON.stringify({ from: { id: 902 }, update_id: 901, action: 'CANCEL' }),
    })).status, 401, 'no forged machine proposal route is exposed before trusted ingress')
    const response = await send(invitePath, 'POST', adminJar, { 'Idempotency-Key': 'same' })
    assert.equal(response.status, 429, 'submitted enable and resend share the same quota')
    const body = await response.text()
    assert.ok(!body.includes(user.phone) && !body.includes(pending[0].token_hash))
    assert.equal((await db.connection.query(`SELECT count(*)::integer AS n FROM schedule_telegram_invite_outbox
      WHERE user_id=:id`, { replacements: { id: user.id }, type: QueryTypes.SELECT }))[0].n, 1)
    assert.equal((await send(invitePath, 'POST', userJar, { 'Idempotency-Key': 'same' })).status, 403)
    assert.equal((await fetch(`${base}${invitePath}`, { method: 'POST', headers: {
      authorization: `Bearer ${'m'.repeat(40)}`, 'Idempotency-Key': 'machine',
    } })).status, 401, 'machine authority is not a browser session')
    const update = { update_id: 901, message: { message_id: 1, from: { id: 902 },
      chat: { id: 902, type: 'private' }, contact: { user_id: 902, phone_number: user.phone.slice(1) } } }
    const activationUrl = `${base}/schedule/telegram/machine/activation-requests`
    const activate = () => fetch(activationUrl, { method: 'POST', headers: {
      authorization: `Bearer ${'m'.repeat(40)}`, 'content-type': 'application/json',
    }, body: JSON.stringify({ token: 'A'.repeat(43), update }) })
    for (let n = 0; n < 2; n++) {
      const denied = await activate()
      assert.equal(denied.status, 409)
      assert.equal((await denied.json()).error.code, 'telegramOriginUnverified')
    }
    assert.equal((await db.connection.query('SELECT count(*)::integer AS n FROM schedule_telegram_updates WHERE update_id=901',
      { type: QueryTypes.SELECT }))[0].n, 0)
    const unrelated = await db.models.User.create({ name: `No phone ${id}`,
      email: `no-phone-${id}@example.test`, password })
    const missingPhone = `/schedule/telegram/users/${unrelated.id}`
    assert.deepEqual(await (await send(`${missingPhone}/access`, 'PUT', adminJar)).json(),
      { userId: unrelated.id, enabled: true })
    const cannotSend = await send(`${missingPhone}/invitations`, 'POST', adminJar,
      { 'Idempotency-Key': 'not-a-delivery', 'x-recipient-phone': user.phone })
    assert.equal(cannotSend.status, 400, 'caller cannot supply an arbitrary recipient')
    assert.equal((await cannotSend.json()).error.code, 'invalidPhone')
    assert.equal((await db.connection.query(`SELECT count(*)::integer AS n FROM schedule_telegram_invite_outbox
      WHERE user_id=:id`, { replacements: { id: unrelated.id }, type: QueryTypes.SELECT }))[0].n, 0)
    // An enabled account can request a real idempotent invitation once its
    // cadastral phone is present; the browser never supplies the destination.
    assert.equal((await send(`${missingPhone}/access`, 'DELETE', adminJar)).status, 200)
    await unrelated.update({ phone: '+5511987654101' })
    process.env.SCHEDULE_TELEGRAM_BOT_USERNAME = ''
    assert.equal((await send(`${missingPhone}/access`, 'PUT', adminJar)).status, 200)
    process.env.SCHEDULE_TELEGRAM_BOT_USERNAME = 'TestBot'
    const queueRequest = () => send(`${missingPhone}/invitations`, 'POST', adminJar,
      { 'Idempotency-Key': 'admin-queued-once' })
    const queued = await queueRequest()
    assert.equal(queued.status, 200)
    const queuedBody = await queued.json()
    assert.deepEqual(Object.keys(queuedBody).sort(), ['queued', 'requestId'])
    assert.deepEqual(await (await queueRequest()).json(), queuedBody)
    assert.equal((await db.connection.query(`SELECT count(*)::integer AS n FROM schedule_telegram_invite_outbox
      WHERE user_id=:id`, { replacements: { id: unrelated.id }, type: QueryTypes.SELECT }))[0].n, 1)
    assert.equal((await send(`${missingPhone}/invitations`, 'POST', adminJar,
      { 'Idempotency-Key': 'different' })).status, 429)
    const queuedStatus = await send(`${missingPhone}/invitations/status`, 'GET', adminJar)
    assert.equal((await queuedStatus.json()).invitation.state, 'PENDING')
    assert.equal((await send(`${missingPhone}/access`, 'DELETE', adminJar)).status, 200)
    assert.equal((await db.connection.query(`SELECT state FROM schedule_telegram_invite_outbox
      WHERE user_id=:id`, { replacements: { id: unrelated.id }, type: QueryTypes.SELECT }))[0].state, 'REVOKED')

    for (const [suffix, submitted, expected] of [
      ['definitive', false, 'PRE_CALL_FAILED'], ['uncertain', true, 'UNCERTAIN'],
    ]) {
      const target = await db.models.User.create({ name: `Attempt ${suffix} ${id}`,
        email: `${suffix}-${id}@example.test`, password,
        phone: suffix === 'definitive' ? '+5511987654102' : '+5511987654103' })
      const path = `/schedule/telegram/users/${target.id}`
      assert.equal((await send(`${path}/access`, 'PUT', adminJar)).status, 200)
      const [intent] = await db.connection.query(`SELECT id FROM schedule_telegram_invite_outbox
        WHERE user_id=:id`, { replacements: { id: target.id }, type: QueryTypes.SELECT })
      const rejecting = new ScheduleTelegramInviteWorker({ db,
        config: { bot: 'TestBot', ttl: 3600, encryptionKey: 'ef'.repeat(32) },
        adapter: { baseUrl: 'fake', instance: 'fake', apiKey: 'fake', async send() {
          throw Object.assign(new Error('provider failure'), { submitted })
        } } })
      assert.equal(await rejecting.process(intent.id), expected)
      assert.equal(await rejecting.process(intent.id), 'NOT_SENT')
      const state = await send(`${path}/invitations/status`, 'GET', adminJar)
      assert.deepEqual((await state.json()).invitation, { state: expected,
        expired: false, consumed: false, revoked: false, deliveryConfirmed: false })
    }
    assert.equal((await send(accessPath, 'DELETE', adminJar)).status, 200)
    await expectConversation('902', false, 'admin revocation blocks next conversation check')
    const [revoked] = await db.connection.query(`SELECT i.revoked_at,o.state FROM schedule_telegram_invite_outbox o
      JOIN schedule_telegram_invites i ON i.id=o.invite_id WHERE o.user_id=:id`,
    { replacements: { id: user.id }, type: QueryTypes.SELECT })
    assert.ok(revoked.revoked_at)
    assert.equal(revoked.state, 'ACCEPTED_TECHNICAL', 'technical acceptance cannot be unsent')
    assert.deepEqual(await (await send(statusPath, 'GET', adminJar)).json(), { userId: user.id,
      enabled: false, bound: false, invitation: { state: 'ACCEPTED_TECHNICAL', expired: false,
        consumed: false, revoked: true, deliveryConfirmed: false } })
    assert.equal((await send(invitePath, 'POST', adminJar, { 'Idempotency-Key': 'after-revoke' })).status, 403)
  } finally {
    if (server) {
      server.closeAllConnections()
      await new Promise(resolve => server.close(resolve))
    }
    await db.connection.close()
    for (const [key, value] of Object.entries(prior)) {
      if (value === undefined) delete process.env[key]
      else process.env[key] = value
    }
  }
})