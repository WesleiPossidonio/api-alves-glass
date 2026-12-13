import assert from 'node:assert/strict'
import test from 'node:test'
import { randomUUID } from 'node:crypto'

test('T057: implemented browser schedule routes enforce session, grants, admin, Origin and CSRF', {
  skip: process.env.RUN_POSTGRES_SCHEDULE_INTEGRATION !== '1',
}, async () => {
  assert.equal(process.env.NODE_ENV, 'test')
  assert.equal(process.env.DB_HOST, '127.0.0.1')
  assert.equal(process.env.DB_PORT, '5433')
  assert.equal(process.env.DB_DATABASE, 'feature006_test')
  const { default: app } = await import('../../../src/app.js')
  const { default: db } = await import('../../../src/database/index.js')
  const m = db.models
  const id = randomUUID()
  const password = `security-${id}`
  const sector = await m.Sector.create({ code: `S${id.slice(0, 8)}`, name: id })
  const otherSector = await m.Sector.create({ code: `O${id.slice(0, 8)}`, name: id })
  const user = await m.User.create({ name: id, email: `${id}@example.test`, password, role: 'user' })
  const admin = await m.User.create({ name: `Admin ${id}`, email: `admin-${id}@example.test`, password, role: 'admin' })
  const client = await m.Client.create({ name: `Private-${id}`, email: `client-${id}@example.test`,
    phone: '123', cep: '00000', rua: 'Rua', number_house: '1', bairro: 'Centro', cidade: 'SP', uf: 'SP' })
  await m.UserSector.create({ user_id: user.id, sector_id: sector.id, granted_by: admin.id })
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
    const userJar = await login(user)
    const adminJar = await login(admin)
    const request = (path, jar, method = 'GET', body, headers = {}) => fetch(`${base}${path}`, {
      method, headers: { 'content-type': 'application/json', origin: 'http://localhost:5173',
        ...(jar ? { cookie: Object.entries(jar).map(([k, v]) => `${k}=${v}`).join('; '),
          'x-csrf-token': jar.csrf_token } : {}), ...headers },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    })
    const denied = async (res, status) => {
      assert.equal(res.status, status, await res.clone().text())
      const text = await res.text()
      assert.equal(text.includes(client.name) || text.includes(otherSector.id), false)
    }
    const foreign = await request('/schedule/appointments', adminJar, 'POST', {
      sectorId: otherSector.id, clientId: client.id, type: 'VISIT', address: { street: client.name },
      startsAt: '2030-07-01T10:00:00-03:00', endsAt: '2030-07-01T11:00:00-03:00',
      participantIds: [], vehicleIds: [],
    }, { 'Idempotency-Key': randomUUID() })
    assert.equal(foreign.status, 201, await foreign.clone().text())
    const foreignId = (await foreign.json()).appointment.id
    await denied(await request(`/schedule/appointments/${foreignId}`, null), 401)
    await denied(await request(`/schedule/appointments/${foreignId}`, userJar), 404)
    await denied(await request('/schedule/vehicles', userJar, 'POST', { identifier: id }), 403)
    await denied(await request('/schedule/template', userJar), 403)
    await denied(await request('/schedule/appointments', userJar, 'POST', {},
      { origin: 'https://untrusted.example', 'Idempotency-Key': randomUUID() }), 403)
    await denied(await request('/schedule/appointments', userJar, 'POST', {},
      { 'x-csrf-token': 'invalid', 'Idempotency-Key': randomUUID() }), 403)
    await m.User.update({ status_users: 'inactive' }, { where: { id: admin.id } })
    await denied(await request('/schedule/template', adminJar), 403)
    await denied(await request(`/schedule/appointments/${foreignId}`, adminJar), 404)
    await m.UserSector.destroy({ where: { user_id: user.id, sector_id: sector.id } })
    await denied(await request(`/schedule/appointments?sectorId=${sector.id}&from=2030-07-01T00:00:00-03:00&to=2030-07-02T00:00:00-03:00`, userJar), 404)
    await denied(await request('/schedule/appointments', userJar, 'POST', {
      sectorId: sector.id, clientId: client.id, type: 'VISIT', address: { street: id },
      startsAt: '2030-07-01T10:00:00-03:00', endsAt: '2030-07-01T11:00:00-03:00',
      participantIds: [], vehicleIds: [],
    }, { 'Idempotency-Key': randomUUID() }), 403)
  } finally { await new Promise(resolve => server.close(resolve)) }
})