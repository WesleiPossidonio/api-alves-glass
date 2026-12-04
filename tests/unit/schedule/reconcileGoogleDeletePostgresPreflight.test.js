import test from 'node:test'
import assert from 'node:assert/strict'
import { runFeature006DeleteReconciliation } from '../../../scripts/feature006-reconcile-google-delete.js'

const env = { NODE_ENV: 'test', DB_HOST: '127.0.0.1', DB_PORT: '5433',
  DB_DATABASE: 'feature006_test', RABBITMQ_URL: 'amqp://guest:guest@127.0.0.1:55672',
  SCHEDULE_DELIVERY_MODE: 'local', SCHEDULE_GOOGLE_REMOTE_ENABLED: '0',
  SCHEDULE_GOOGLE_REMOTE_APPROVED: '0', SCHEDULE_GOOGLE_CAMPAIGN_APPROVED: '0',
  GOOGLE_CALENDAR_ID_VIDRACARIA: 'glass@example.invalid',
  GOOGLE_CALENDAR_ID_MARCENARIA: 'wood@example.invalid' }

function fixture(serverVersion) {
  const calls = []
  const database = { connection: {
    authenticate: async () => { calls.push('authenticate') },
    // Sequelize's query('SHOW server_version') returns [row, metadata], not [[row], metadata].
    query: async sql => { assert.equal(sql, 'SHOW server_version'); calls.push('version')
      return [{ server_version: serverVersion }, {}] },
    close: async () => { calls.push('close') },
  }, models: { User: { findOne: async () => { calls.push('user'); return null } } } }
  const app = { listen: () => { calls.push('listen'); throw new Error('unexpected HTTP server') } }
  return { database, app, calls }
}

test('PostgreSQL 17 Sequelize SHOW row passes version preflight without HTTP or database mutation', async () => {
  const f = fixture('17.11 (Debian 17.11-1.pgdg13+2)')
  await assert.rejects(runFeature006DeleteReconciliation({ env, password: 'test',
    authorizationRef: 'authorization-verified', ...f }), { message: 'FEATURE006_IDENTITY_DENIED' })
  assert.deepEqual(f.calls, ['authenticate', 'version', 'user', 'close'])
})

test('version preflight still rejects PostgreSQL other than 17', async () => {
  for (const version of ['16.11', undefined]) {
    const f = fixture(version)
    await assert.rejects(runFeature006DeleteReconciliation({ env, password: 'test',
      authorizationRef: 'authorization-verified', ...f }), { message: 'FEATURE006_POSTGRES_DENIED' })
    assert.deepEqual(f.calls, ['authenticate', 'version', 'close'])
  }
})