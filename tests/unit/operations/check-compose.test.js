import test from 'node:test'
import assert from 'node:assert/strict'
import { checkCompose } from '../../../deploy/homologation/check-compose.mjs'

const roleSecretNames = {
  api: ['api_DB_PASSWORD', 'api_MONGODB_URI', 'api_MINIO_ACCESS_KEY', 'api_MINIO_SECRET_KEY', 'api_SECRET_KAY', 'api_PIN_LOOKUP_SECRET', 'api_STOCK_REPORT_CURSOR_SECRET', 'api_SERVICE_ORDER_CURSOR_SECRET'],
  'inventory-outbox': ['inventory-outbox_DB_PASSWORD', 'inventory-outbox_RABBITMQ_URL'],
  'inventory-consumer': ['inventory-consumer_DB_PASSWORD', 'inventory-consumer_MONGODB_URI', 'inventory-consumer_RABBITMQ_URL'],
  'service-orders-outbox': ['service-orders-outbox_DB_PASSWORD', 'service-orders-outbox_RABBITMQ_URL'],
  'service-orders-consumer': ['service-orders-consumer_MONGODB_URI', 'service-orders-consumer_RABBITMQ_URL'],
}
const services = {
  postgres: {}, mongodb: {}, rabbitmq: {}, minio: {},
  api: { networks: { pg_net: null, mongo_net: null, minio_net: null, access_net: null, 'tideon-proxy': null }, secrets: roleSecretNames.api, labels: {
    'traefik.enable': 'true', 'traefik.docker.network': 'tideon-proxy',
    'traefik.http.routers.alvesglass.rule': 'Host(`homologation.example.invalid`)',
    'traefik.http.routers.alvesglass.entrypoints': 'websecure', 'traefik.http.routers.alvesglass.tls': 'true',
    'traefik.http.routers.alvesglass.tls.certresolver': 'fixture-resolver',
    'traefik.http.services.alvesglass.loadbalancer.server.port': '3000',
  } },
  'inventory-outbox': { networks: { pg_net: null, rabbit_net: null }, secrets: roleSecretNames['inventory-outbox'] },
  'inventory-consumer': { networks: { pg_net: null, mongo_net: null, rabbit_net: null }, secrets: roleSecretNames['inventory-consumer'] },
  'service-orders-outbox': { networks: { pg_net: null, rabbit_net: null }, secrets: roleSecretNames['service-orders-outbox'] },
  'service-orders-consumer': { networks: { mongo_net: null, rabbit_net: null }, secrets: roleSecretNames['service-orders-consumer'] },
}
for (const role of ['api', 'inventory-outbox', 'inventory-consumer', 'service-orders-outbox', 'service-orders-consumer']) {
  services[role].command = ['node', 'src/operations/launch.js', role]
  services[role].healthcheck = { test: ['CMD', 'node', 'src/operations/probe.js', role, 'live'] }
}
const compose = () => ({ services: structuredClone(services), networks: { ...Object.fromEntries(['pg_net', 'mongo_net', 'minio_net', 'access_net', 'rabbit_net'].map(n => [n, { internal: true }])), 'tideon-proxy': { external: true, name: 'tideon-proxy' } }, volumes: { pg_data: {} }, secrets: Object.fromEntries([...Object.values(roleSecretNames).flat(), 'postgres_admin_password', 'mongo_keyfile', 'mongo_root_user', 'mongo_root_password', 'rabbit_root_user', 'rabbit_root_password', 'minio_root_user', 'minio_root_password'].map(name => [name, {}])) })
const jobs = () => ({ services: { ...structuredClone(services), migrations: { profiles: ['manual-migration'], networks: { pg_net: null }, restart: 'no', command: ['node', 'src/operations/migrate.js', 'status'], secrets: ['migrations_DB_PASSWORD'] }, 'minio-bootstrap': { profiles: ['manual-bootstrap'], networks: { minio_net: null }, restart: 'no', command: ['node', 'src/operations/bootstrap-minio.js'], secrets: ['minio_root_user', 'minio_root_password', 'api_MINIO_ACCESS_KEY', 'api_MINIO_SECRET_KEY'] } }, secrets: Object.fromEntries([...Object.values(roleSecretNames).flat(), 'migrations_DB_PASSWORD', 'minio_root_user', 'minio_root_password', 'api_MINIO_ACCESS_KEY', 'api_MINIO_SECRET_KEY'].map(name => [name, {}])) })

test('compose gate refuses external ports, networks, bind mounts, role leaks and unexpected jobs', () => {
  assert.equal(checkCompose(compose(), jobs()), true)
  for (const mutate of [
    c => { c.services.api.ports = ['3000:3000'] },
    c => { c.networks.pg_net.internal = false },
    c => { c.services.api.volumes = [{ type: 'bind' }] },
    c => { c.services.api.secrets = ['rabbit_root_password'] },
    c => { c.services.api.environment = { SECRET_KAY: 'fixture-leak' } },
    c => { c.services.api.secrets = ['api_DB_PASSWORD'] },
    c => { c.services['service-orders-consumer'].networks.pg_net = null },
    c => { c.services.api.command = ['sh', '-c', 'echo unsafe'] },
    c => { c.networks['tideon-proxy'].name = 'other-edge' },
    c => { delete c.services.api.networks['tideon-proxy'] },
    c => { c.services['inventory-consumer'].networks['tideon-proxy'] = null },
    c => { c.services.api.labels['traefik.http.routers.alvesglass.rule'] = 'Host(``)' },
    c => { c.services['inventory-outbox'].labels = { 'traefik.enable': 'true' } },
  ]) { const c = compose(); mutate(c); assert.throws(() => checkCompose(c, jobs())) }
  const j = jobs(); j.services.auto_migrate = {}; assert.throws(() => checkCompose(compose(), j))
  const badJob = jobs(); badJob.services.migrations.secrets = ['api_DB_PASSWORD']; assert.throws(() => checkCompose(compose(), badJob))
  const undeclaredJobSecret = jobs(); undeclaredJobSecret.services.migrations.secrets = ['missing_secret']; assert.throws(() => checkCompose(compose(), undeclaredJobSecret))
  const badMigration = jobs(); badMigration.services.migrations.command[2] = 'migrate'; assert.throws(() => checkCompose(compose(), badMigration))
})