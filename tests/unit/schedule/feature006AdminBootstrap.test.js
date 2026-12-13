import test from 'node:test'
import assert from 'node:assert/strict'
import { bootstrapFeature006Admin, validateFeature006Bootstrap } from '../../../src/app/services/Feature006AdminBootstrap.js'

const env = { NODE_ENV: 'test', DB_HOST: '127.0.0.1', DB_PORT: '5433', DB_DATABASE: 'feature006_test',
  FEATURE006_BOOTSTRAP_ADMIN_APPROVED: '1', FEATURE006_BOOTSTRAP_ADMIN_NAME: 'E2E FEATURE 006 admin',
  FEATURE006_BOOTSTRAP_ADMIN_EMAIL: 'admin-006@example.test', FEATURE006_BOOTSTRAP_ADMIN_PASSWORD: 'secret-for-test' }

test('bootstrap rejects production, other databases and missing operator approval', () => {
  for (const update of [{ NODE_ENV: 'production' }, { DB_DATABASE: 'production' },
    { DB_PORT: '5432' }, { DB_PORT: '55417' }, { FEATURE006_BOOTSTRAP_ADMIN_APPROVED: '0' }])
    assert.throws(() => validateFeature006Bootstrap({ ...env, ...update }), /BOOTSTRAP_NOT_AUTHORIZED/)
})

test('bootstrap rejects missing and invalid credentials', () => {
  for (const update of [{ FEATURE006_BOOTSTRAP_ADMIN_PASSWORD: '' },
    { FEATURE006_BOOTSTRAP_ADMIN_EMAIL: '' }, { FEATURE006_BOOTSTRAP_ADMIN_NAME: '' },
    { FEATURE006_BOOTSTRAP_ADMIN_EMAIL: 'admin@real-domain.com' }])
    assert.throws(() => validateFeature006Bootstrap({ ...env, ...update }), /BOOTSTRAP_CREDENTIALS_INVALID/)
})

test('bootstrap rejects duplicate before creating, including concurrent unique conflict', async () => {
  await assert.rejects(bootstrapFeature006Admin(env, { findByEmail: async () => ({ id: 'existing' }),
    registerUser: async () => { throw new Error('must not create') } }), /BOOTSTRAP_DUPLICATE/)
  await assert.rejects(bootstrapFeature006Admin(env, { findByEmail: async () => null,
    registerUser: async () => { throw Object.assign(new Error('unique'), { name: 'SequelizeUniqueConstraintError' }) } }), /BOOTSTRAP_DUPLICATE/)
})

test('authorized bootstrap delegates to official user registration, never logs password', async () => {
  let registered
  const result = await bootstrapFeature006Admin(env, { findByEmail: async () => null,
    registerUser: async data => { registered = data; return { id: 'created', role: data.role } } })
  assert.equal(result.id, 'created')
  assert.equal(result.role, 'admin')
  assert.equal(registered.email, env.FEATURE006_BOOTSTRAP_ADMIN_EMAIL)
  assert.equal(registered.password, env.FEATURE006_BOOTSTRAP_ADMIN_PASSWORD)
  assert.equal(JSON.stringify(result).includes(registered.password), false)
})