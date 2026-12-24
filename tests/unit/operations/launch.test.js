import test from 'node:test'
import assert from 'node:assert/strict'
import { loadRole } from '../../../src/operations/launch.js'

test('role launcher reads only fixed private files before importing its entrypoint', () => {
  const paths = []
  const env = {}
  const entry = loadRole('inventory-consumer', (path) => { paths.push(path); return 'private\n' }, env)
  assert.equal(entry, 'app/services/InventoryProjectionConsumer.js')
  assert.deepEqual(paths, ['/run/secrets/inventory-consumer_DB_PASSWORD', '/run/secrets/inventory-consumer_MONGODB_URI', '/run/secrets/inventory-consumer_RABBITMQ_URL'])
  assert.deepEqual(Object.keys(env), ['DB_PASSWORD', 'MONGODB_URI', 'RABBITMQ_URL'])
  for (const publisher of ['inventory-outbox', 'service-orders-outbox']) {
    const publisherPaths = []
    const publisherEnv = {}
    loadRole(publisher, path => { publisherPaths.push(path); return 'private' }, publisherEnv)
    assert.deepEqual(Object.keys(publisherEnv), ['DB_PASSWORD', 'RABBITMQ_URL'])
    assert.equal(publisherPaths.some(path => path.includes('MONGODB_URI')), false)
  }
  assert.throws(() => loadRole('../etc/passwd', () => 'value', {}), /invalid_launch_role/)
  assert.throws(() => loadRole('inventory-consumer', () => '', {}), /empty_role_secret/)
  assert.throws(() => loadRole('inventory-consumer', () => 'value', { DB_PASSWORD: '' }), /secret_must_not_be_in_environment/)
  assert.throws(() => loadRole('inventory-consumer', () => 'value', { DB_PASSWORD: 'inherited' }), /secret_must_not_be_in_environment/)
  const preserved = {}
  loadRole('inventory-consumer', () => ' value with spaces \n', preserved)
  assert.equal(preserved.DB_PASSWORD, ' value with spaces ')
})