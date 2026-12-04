import test from 'node:test'
import assert from 'node:assert/strict'
import { RESPONSIBLE_ADMIN_EMAIL, RESPONSIBLE_ADMIN_CONFIRMATION,
  validateResponsibleAdminProvision, provisionResponsibleAdmin } from '../../../src/app/services/Feature006ResponsibleAdminProvision.js'

const env = { NODE_ENV: 'test', DB_HOST: '127.0.0.1', DB_PORT: '5433',
  DB_DATABASE: 'feature006_test', SCHEDULE_DELIVERY_MODE: 'local',
  SCHEDULE_GOOGLE_REMOTE_ENABLED: '0', SCHEDULE_GOOGLE_REMOTE_APPROVED: '0',
  SCHEDULE_GOOGLE_CAMPAIGN_APPROVED: '0' }
const input = { confirmation: RESPONSIBLE_ADMIN_CONFIRMATION,
  name: 'Administrador Feature 006', email: RESPONSIBLE_ADMIN_EMAIL, password: 'test-password-123' }

test('responsible admin refuses production, other database and remote delivery', () => {
  for (const change of [{ NODE_ENV: 'production' }, { DB_PORT: '5432' }, { DB_PORT: '55417' },
    { DB_DATABASE: 'another' }, { DB_HOST: 'localhost' },
    { SCHEDULE_GOOGLE_REMOTE_ENABLED: '1' }, { SCHEDULE_DELIVERY_MODE: 'google-remote' }])
    assert.throws(() => validateResponsibleAdminProvision({ ...env, ...change }, input), /RESPONSIBLE_ADMIN_ENV_DENIED/)
})

test('responsible admin requires exact operator confirmation, only allowed email and valid password', () => {
  assert.throws(() => validateResponsibleAdminProvision(env, { ...input, confirmation: '' }),
    /RESPONSIBLE_ADMIN_CONFIRMATION_REQUIRED/)
  for (const change of [{ email: 'other@example.test' }, { password: '' }, { password: 'short' },
    { name: '' }, { email: '' }])
    assert.throws(() => validateResponsibleAdminProvision(env, { ...input, ...change }),
      /RESPONSIBLE_ADMIN_INPUT_INVALID/)
})

test('responsible admin refuses existing identity and concurrent unique conflict', async () => {
  await assert.rejects(provisionResponsibleAdmin(env, input, { findByEmail: async () => ({ id: 'old' }),
    registerUser: async () => { throw Error('must not create') } }), /RESPONSIBLE_ADMIN_DUPLICATE/)
  await assert.rejects(provisionResponsibleAdmin(env, input, { findByEmail: async () => null,
    registerUser: async () => { throw Object.assign(Error('unique'), { name: 'SequelizeUniqueConstraintError' }) } }),
  /RESPONSIBLE_ADMIN_DUPLICATE/)
})

test('responsible admin delegates hashing and uniqueness to the official registration service', async () => {
  let supplied
  const result = await provisionResponsibleAdmin(env, input, { findByEmail: async () => null,
    registerUser: async data => { supplied = data; return { id: 'new', role: 'admin', status_users: 'active' } } })
  assert.deepEqual(result, { id: 'new', role: 'admin' })
  assert.equal(supplied.email, RESPONSIBLE_ADMIN_EMAIL)
  assert.equal(supplied.password, input.password)
  assert.equal(supplied.role, 'admin')
  assert.ok(!JSON.stringify(result).includes(input.password))
  await assert.rejects(provisionResponsibleAdmin(env, input, { findByEmail: async () => null,
    registerUser: async () => ({ id: 'wrong', role: 'user', status_users: 'active' }) }),
  /RESPONSIBLE_ADMIN_INVALID_ACCOUNT/)
})