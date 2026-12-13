import assert from 'node:assert/strict'
import test from 'node:test'
import migration from '../../../src/database/migrations/20261201000000-create-schedule-local-foundation.cjs'

test('requires the preceding migration chain and does not create partial schema on failed preflight', async () => {
  const statements = []
  const transaction = {}
  const queryInterface = { sequelize: {
    async transaction(callback) { return callback(transaction) },
    async query(sql, options) {
      assert.equal(options.transaction, transaction)
      assert.equal(options.replacements.names.length, 29)
      assert.equal(options.replacements.names[0], '20261110000000-create-users.cjs')
      statements.push(sql)
      return [[{ applied: 3 }]]
    },
  } }
  await assert.rejects(migration.up(queryInterface), /SCHEDULE_PRIOR_MIGRATIONS_REQUIRED/)
  assert.equal(statements.length, 1)
  assert.match(statements[0], /SequelizeMeta/)
  assert.match(statements[0], /WHERE name IN \(:names\)/)
})

test('builds additive local tables and uses a transaction, FK guards and narrow indexes', async () => {
  const queries = []
  const tx = {}
  const queryInterface = { sequelize: {
    async transaction(callback) { return callback(tx) },
    async query(sql, options) {
      assert.equal(options.transaction, tx)
      queries.push(sql)
      return [[{ applied: 29 }]]
    },
  } }
  await migration.up(queryInterface)
  assert.equal(queries.length, 2)
  const ddl = queries[1]
  for (const table of [
    'appointments', 'appointment_participants', 'schedule_vehicles', 'appointment_vehicles',
    'schedule_resource_guards', 'schedule_reservations', 'schedule_availability_blocks',
    'schedule_audits', 'schedule_commands',
  ]) assert.match(ddl, new RegExp(`CREATE TABLE public\\.${table} \\(`))
  for (const referenced of ['users', 'client', 'sectors', 'service_orders']) {
    assert.match(ddl, new RegExp(`REFERENCES public\\.${referenced}\\(id\\) ON UPDATE RESTRICT ON DELETE RESTRICT`))
  }
  assert.match(ddl, /PRIMARY KEY \(resource_kind, resource_id\)/)
  assert.match(ddl, /FOREIGN KEY \(resource_kind,resource_id\)/)
  assert.match(ddl, /CREATE UNIQUE INDEX appointment_participants_active_uq[^;]+WHERE removed_at IS NULL/)
  assert.match(ddl, /CREATE UNIQUE INDEX appointment_vehicles_active_uq[^;]+WHERE removed_at IS NULL/)
  assert.match(ddl, /CREATE TRIGGER schedule_audits_append_only/)
  assert.doesNotMatch(ddl, /DROP TABLE|TRUNCATE|ALTER TABLE (?:public\.)?(?:users|client|sectors|service_orders)/i)
  await assert.rejects(migration.down(), /DATA_PRESERVATION/)
})