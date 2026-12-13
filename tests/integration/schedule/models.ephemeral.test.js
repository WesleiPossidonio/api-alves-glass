import test from 'node:test'
import assert from 'node:assert/strict'
import { QueryTypes } from 'sequelize'

test('T009: registered schedule models match PG17 columns, foreign keys and persistent Telegram constraints', {
  skip: process.env.T009_EPHEMERAL_POSTGRES_APPROVED !== '1',
}, async () => {
  assert.equal(process.env.NODE_ENV, 'test')
  assert.equal(process.env.DB_HOST, '127.0.0.1')
  assert.equal(process.env.DB_PORT, '55409')
  assert.equal(process.env.DB_DATABASE, 'feature006_t009_ephemeral')
  const { default: db } = await import('../../../src/database/index.js')
  const { connection, models } = db
  try {
    const meta = await connection.query('SELECT count(*)::integer AS n FROM "SequelizeMeta"', { type: QueryTypes.SELECT })
    assert.equal(meta[0].n, 41)
    const columns = await connection.query(`SELECT table_name,column_name,data_type,udt_name,is_nullable
      FROM information_schema.columns WHERE table_schema='public'`, { type: QueryTypes.SELECT })
    const byTable = new Map()
    for (const row of columns) {
      if (!byTable.has(row.table_name)) byTable.set(row.table_name, new Map())
      byTable.get(row.table_name).set(row.column_name, row)
    }
    const schedule = Object.values(models).filter(model =>
      /^(Appointment|Schedule|Calendar)/.test(model.name) && byTable.has(model.getTableName()))
    assert.equal(schedule.length, 17)
    for (const model of schedule) {
      const table = model.getTableName()
      const actual = byTable.get(table)
      assert.deepEqual(Object.keys(model.rawAttributes).sort(), [...actual.keys()].sort(), table)
      for (const [name, attribute] of Object.entries(model.rawAttributes)) {
        const column = actual.get(name)
        const key = attribute.type.key
        const expected = { UUID: 'uuid', BIGINT: 'int8', INTEGER: 'int4', JSONB: 'jsonb',
          BOOLEAN: 'bool', DATE: 'timestamptz' }[key]
        if (expected) assert.equal(column.udt_name, expected, `${table}.${name}`)
        else assert.ok((key === 'TEXT' || key === 'STRING') &&
          ['text', 'varchar', 'bpchar'].includes(column.udt_name), `${table}.${name} (${key}/${column.udt_name})`)
        if (attribute.allowNull === false) assert.equal(column.is_nullable, 'NO', `${table}.${name} nullable`)
      }
    }
    const fks = await connection.query(`SELECT c.conrelid::regclass::text AS source,
      a.attname AS column_name,c.confrelid::regclass::text AS target
      FROM pg_constraint c JOIN unnest(c.conkey) AS k(attnum) ON true
      JOIN pg_attribute a ON a.attrelid=c.conrelid AND a.attnum=k.attnum
      WHERE c.contype='f' AND c.connamespace='public'::regnamespace`, { type: QueryTypes.SELECT })
    for (const model of schedule) {
      for (const relation of Object.values(model.associations)) {
        const source = relation.associationType === 'BelongsTo' ? model.getTableName() : relation.target.getTableName()
        const target = relation.associationType === 'BelongsTo' ? relation.target.getTableName() : model.getTableName()
        assert.ok(fks.some(fk => fk.source === source && fk.target === target &&
          fk.column_name === relation.foreignKey), `${source}.${relation.foreignKey} -> ${target}`)
      }
    }
    const telegram = ['schedule_telegram_invites', 'schedule_telegram_invite_outbox',
      'schedule_telegram_bindings', 'schedule_telegram_updates', 'schedule_telegram_proposals']
    for (const table of telegram) assert.ok(byTable.has(table), table)
    const required = {
      schedule_telegram_invites: ['user_id', 'token_hash', 'token_secret', 'expires_at', 'consumed_at', 'revoked_at'],
      schedule_telegram_invite_outbox: ['user_id', 'invite_id', 'idempotency_key', 'state', 'started_at', 'finished_at'],
      schedule_telegram_bindings: ['user_id', 'telegram_user_id', 'invite_id', 'update_id', 'revoked_at'],
      schedule_telegram_updates: ['update_id'],
      schedule_telegram_proposals: ['user_id', 'token_hash', 'payload_hash', 'expires_at', 'consumed_at',
        'consumed_update_id', 'revoked_at'],
    }
    for (const [table, names] of Object.entries(required)) {
      for (const name of names) assert.ok(byTable.get(table).has(name), `${table}.${name}`)
    }
    for (const [source, column, target] of [
      ['schedule_telegram_invites', 'user_id', 'users'],
      ['schedule_telegram_invite_outbox', 'invite_id', 'schedule_telegram_invites'],
      ['schedule_telegram_invite_outbox', 'user_id', 'users'],
      ['schedule_telegram_bindings', 'user_id', 'users'],
      ['schedule_telegram_bindings', 'invite_id', 'schedule_telegram_invites'],
      ['schedule_telegram_proposals', 'user_id', 'schedule_telegram_bindings'],
      ['schedule_telegram_proposals', 'consumed_update_id', 'schedule_telegram_updates'],
    ]) {
      assert.ok(fks.some(fk => fk.source === source && fk.column_name === column && fk.target === target),
        `${source}.${column} -> ${target}`)
    }
    const indexes = await connection.query(`SELECT tablename,indexname,indexdef FROM pg_indexes
      WHERE schemaname='public'`, { type: QueryTypes.SELECT })
    for (const name of ['appointment_participants_active_uq', 'appointment_vehicles_active_uq',
      'schedule_vehicles_identifier_uq', 'schedule_calendar_template_active_idx',
      'schedule_telegram_invites_active_user_uq', 'schedule_telegram_bindings_invite_uq']) {
      assert.match(indexes.find(index => index.indexname === name)?.indexdef ?? '', /CREATE UNIQUE INDEX/, name)
    }
    const constraints = await connection.query(`SELECT conrelid::regclass::text AS table_name,conname,
      pg_get_constraintdef(oid) AS definition FROM pg_constraint
      WHERE connamespace='public'::regnamespace`, { type: QueryTypes.SELECT })
    for (const model of schedule) {
      const primary = Object.values(model.rawAttributes).filter(attribute => attribute.primaryKey)
        .map(attribute => attribute.field).sort()
      const definition = constraints.find(item => item.table_name === model.getTableName() &&
        item.definition.startsWith('PRIMARY KEY'))?.definition
      assert.deepEqual(primary, definition?.slice('PRIMARY KEY ('.length, -1).split(', ').sort(),
        `${model.getTableName()} primary key`)
    }
    for (const [table, name] of [['schedule_telegram_updates', 'schedule_telegram_updates_pkey'],
      ['schedule_telegram_proposals', 'schedule_telegram_proposals_token_hash_key'],
      ['schedule_telegram_invite_outbox', 'schedule_telegram_invite_outbox_user_id_idempotency_key_key'],
      ['schedule_commands', 'schedule_commands_dedup_uq'],
      ['schedule_calendar_operations', 'schedule_calendar_operations_appointment_id_appointment_ver_key']]) {
      assert.ok(constraints.some(item => item.table_name === table && item.conname === name), `${table}.${name}`)
    }
    const checks = table => constraints.filter(item => item.table_name === table && item.definition.startsWith('CHECK'))
      .map(item => item.definition).join(' ')
    for (const state of ['PENDING', 'IN_FLIGHT', 'ACCEPTED_TECHNICAL', 'UNCERTAIN',
      'PRE_CALL_FAILED', 'REVOKED']) assert.ok(checks('schedule_telegram_invite_outbox').includes(state), state)
    for (const action of ['CREATE', 'UPDATE', 'RESCHEDULE', 'CANCEL', 'BATCH']) {
      assert.ok(checks('schedule_telegram_proposals').includes(action), action)
    }
    assert.match(checks('schedule_telegram_proposals'), /consumed_update_id/)
    assert.match(checks('schedule_telegram_proposals'), /revoked_at/)
    assert.match(checks('schedule_telegram_updates'), /update_id/)
    assert.equal(models.User.rawAttributes.telegram_access_enabled.type.key, 'BOOLEAN')
    assert.equal(models.User.rawAttributes.phone.type.options.length, 16)
  } finally {
    await connection.close()
  }
})