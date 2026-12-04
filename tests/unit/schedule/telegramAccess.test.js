import test from 'node:test'
import assert from 'node:assert/strict'
import { createScheduleTelegramAccessService } from '../../../src/app/services/ScheduleTelegramAccessService.js'

function fixture() {
  const users = new Map([
    ['admin', { id: 'admin', role: 'admin', status_users: 'active' }],
    ['inactiveAdmin', { id: 'inactiveAdmin', role: 'admin', status_users: 'inactive' }],
    ['user', { id: 'user', role: 'user', status_users: 'active', telegram_access_enabled: false }],
    ['inactiveUser', { id: 'inactiveUser', role: 'user', status_users: 'inactive', telegram_access_enabled: false }],
  ])
  const audits = []
  const db = {
    connection: { transaction: async fn => fn({ LOCK: { UPDATE: 'UPDATE' } }) },
    models: {
      User: { findByPk: async id => {
        const row = users.get(id)
        return row && { ...row, update: async function (values) { Object.assign(row, values); Object.assign(this, values) } }
      } },
      ScheduleAudit: { create: async entry => audits.push(entry) },
    },
  }
  return { service: createScheduleTelegramAccessService(db), users, audits }
}

test('admin enables an existing collaborator, repeats without extra audit, then revokes immediately', async () => {
  const { service, users, audits } = fixture()
  assert.deepEqual(await service.get('admin', 'user'), { userId: 'user', enabled: false })
  assert.deepEqual(await service.set('admin', 'user', true), { userId: 'user', enabled: true })
  assert.equal(users.get('user').telegram_access_enabled, true)
  assert.equal(audits.length, 1)
  assert.deepEqual(audits[0].metadata, { affectedUserId: 'user' })
  await service.set('admin', 'user', true)
  assert.equal(audits.length, 1)
  assert.deepEqual(await service.set('admin', 'user', false), { userId: 'user', enabled: false })
  assert.equal(users.get('user').telegram_access_enabled, false)
  assert.deepEqual(audits.map(a => a.action), ['TELEGRAM_ACCESS_ENABLED', 'TELEGRAM_ACCESS_REVOKED'])
})

test('admin status and target role/status are checked on every change', async () => {
  const { service, users, audits } = fixture()
  await assert.rejects(service.set('user', 'inactiveUser', true), { code: 'forbidden', status: 403 })
  await assert.rejects(service.get('inactiveAdmin', 'user'), { code: 'forbidden', status: 403 })
  await assert.rejects(service.set('inactiveAdmin', 'user', true), { code: 'forbidden', status: 403 })
  await assert.rejects(service.set('admin', 'missing', true), { code: 'userNotFound', status: 404 })
  await assert.rejects(service.set('admin', 'admin', true), { code: 'userNotFound', status: 404 })
  await assert.rejects(service.set('admin', 'inactiveUser', true), { code: 'userNotActive', status: 409 })
  users.get('user').telegram_access_enabled = true
  await service.set('admin', 'inactiveUser', false)
  assert.equal(audits.length, 0)
  users.get('inactiveUser').telegram_access_enabled = true
  await service.set('admin', 'inactiveUser', false)
  assert.equal(users.get('inactiveUser').telegram_access_enabled, false)
})

test('Telegram operations require a locked current grant; revocation denies the next operation', async () => {
  const { service, users } = fixture()
  const transaction = { LOCK: { UPDATE: 'UPDATE' } }
  await assert.rejects(service.authorize('user'), { code: 'forbidden' })
  await assert.rejects(service.authorize('user', transaction), { code: 'forbidden' })
  await service.set('admin', 'user', true)
  assert.equal((await service.authorize('user', transaction)).id, 'user')
  await service.set('admin', 'user', false)
  await assert.rejects(service.authorize('user', transaction), { code: 'forbidden' })
  await service.set('admin', 'user', true)
  users.get('user').status_users = 'inactive'
  await assert.rejects(service.authorize('user', transaction), { code: 'forbidden' })
})