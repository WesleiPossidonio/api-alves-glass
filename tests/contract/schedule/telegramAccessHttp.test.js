import test from 'node:test'
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'

test('admin-only Telegram access routes persist state and audit transitions', {
  skip: process.env.RUN_POSTGRES_SCHEDULE_INTEGRATION !== '1',
}, async () => {
  assert.equal(process.env.DB_HOST, '127.0.0.1')
  assert.equal(process.env.DB_PORT, '5433')
  assert.equal(process.env.DB_DATABASE, 'feature006_test')
  const { default: app } = await import('../../../src/app.js')
  const { default: db } = await import('../../../src/database/index.js')
  const { User, ScheduleAudit } = db.models
  const id = randomUUID()
  const password = `telegram-${id}`
  const admin = await User.create({ name: `Admin ${id}`, email: `admin-${id}@example.test`, password, role: 'admin' })
  const member = await User.create({ name: `Member ${id}`, email: `member-${id}@example.test`, password, role: 'user' })
  const server = app.listen(0, '127.0.0.1')
  try {
    await new Promise(resolve => server.once('listening', resolve))
    const base = `http://127.0.0.1:${server.address().port}`
    const login = async person => {
      const res = await fetch(`${base}/session/user`, { method: 'POST', headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ email: person.email, password }) })
      assert.equal(res.status, 200)
      return Object.fromEntries(res.headers.getSetCookie().map(line => line.split(';')[0].split('=')))
    }
    const adminJar = await login(admin)
    const memberJar = await login(member)
    const path = `/schedule/telegram/users/${member.id}/access`
    const request = (jar, method = 'GET', headers = {}) => fetch(`${base}${path}`, { method,
      headers: { origin: 'http://localhost:5173', cookie: Object.entries(jar).map(([k, v]) => `${k}=${v}`).join('; '),
        'x-csrf-token': jar.csrf_token, ...headers },
    })
    assert.equal((await request(memberJar)).status, 403)
    assert.equal((await request(memberJar, 'PUT')).status, 403)
    assert.equal((await fetch(`${base}${path}`)).status, 401)
    assert.equal((await request(adminJar, 'PUT', { 'x-csrf-token': 'wrong' })).status, 403)
    assert.deepEqual(await (await request(adminJar)).json(), { userId: member.id, enabled: false })
    const enabled = await request(adminJar, 'PUT')
    assert.equal(enabled.status, 200, await enabled.clone().text())
    assert.deepEqual(await enabled.json(), { userId: member.id, enabled: true })
    assert.equal((await request(adminJar, 'PUT')).status, 200)
    assert.equal((await User.findByPk(member.id)).telegram_access_enabled, true)
    const invitationPath = `/schedule/telegram/users/${member.id}/invitations`
    const inviteRequest = (jar, headers = {}) => fetch(`${base}${invitationPath}`, { method: 'POST',
      headers: { origin: 'http://localhost:5173', cookie: Object.entries(jar).map(([k, v]) => `${k}=${v}`).join('; '),
        'x-csrf-token': jar.csrf_token, ...headers },
    })
    assert.equal((await inviteRequest(memberJar)).status, 403)
    assert.equal((await fetch(`${base}${invitationPath}`, { method: 'POST' })).status, 401)
    assert.equal((await inviteRequest(adminJar, { 'x-csrf-token': 'bad' })).status, 403)
    assert.equal((await inviteRequest(adminJar, { 'Idempotency-Key': `test-${id}` })).status, 409)
    assert.equal(await ScheduleAudit.count({ where: { actor_user_id: admin.id, action: 'TELEGRAM_ACCESS_ENABLED' } }), 1)
    const { default: telegramAccess } = await import('../../../src/app/services/ScheduleTelegramAccessService.js')
    await db.connection.transaction(async transaction => {
      assert.equal((await telegramAccess.authorize(member.id, transaction)).id, member.id)
    })
    assert.equal((await request(adminJar, 'DELETE')).status, 200)
    assert.deepEqual(await (await request(adminJar)).json(), { userId: member.id, enabled: false })
    assert.equal(await ScheduleAudit.count({ where: { actor_user_id: admin.id, action: 'TELEGRAM_ACCESS_REVOKED' } }), 1)
    await db.connection.transaction(async transaction => {
      await assert.rejects(telegramAccess.authorize(member.id, transaction), { code: 'forbidden' })
    })
    await User.update({ status_users: 'inactive' }, { where: { id: admin.id } })
    assert.equal((await request(adminJar, 'PUT')).status, 403)
    assert.equal((await User.findByPk(member.id)).telegram_access_enabled, false)
  } finally { await new Promise(resolve => server.close(resolve)) }
})