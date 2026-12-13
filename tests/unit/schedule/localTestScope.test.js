import test from 'node:test'
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { ScheduleCalendarPublisher, ScheduleCalendarWorker } from '../../../src/app/services/ScheduleCalendarDeliveryService.js'
import { ScheduleLocalCalendarAdapter } from '../../../src/app/services/ScheduleLocalCalendarAdapter.js'

test('isolated local delivery rejects missing isolation and production before connecting', () => {
  const keys = ['NODE_ENV', 'DB_HOST', 'DB_PORT', 'DB_DATABASE', 'SCHEDULE_DELIVERY_MODE', 'SCHEDULE_GOOGLE_REMOTE_ENABLED']
  const old = Object.fromEntries(keys.map(key => [key, process.env[key]]))
  const id = randomUUID()
  try {
    Object.assign(process.env, { NODE_ENV: 'test', DB_HOST: '127.0.0.1', DB_PORT: '5433',
      DB_DATABASE: 'feature006_test', SCHEDULE_DELIVERY_MODE: 'local', SCHEDULE_GOOGLE_REMOTE_ENABLED: '0' })
    assert.throws(() => new ScheduleCalendarPublisher({ testOperationId: 'not-an-id' }), /SCHEDULE_LOCAL_TEST_SCOPE_DENIED/)
    for (const update of [{ NODE_ENV: 'production' }, { DB_DATABASE: 'other' },
      { DB_PORT: '55417' }, { DB_HOST: 'localhost' },
      { SCHEDULE_DELIVERY_MODE: 'google-remote' }, { SCHEDULE_GOOGLE_REMOTE_ENABLED: '1' }]) {
      Object.assign(process.env, update)
      assert.throws(() => new ScheduleCalendarPublisher({ testOperationId: id }), /SCHEDULE_LOCAL_TEST_SCOPE_DENIED/)
      assert.throws(() => new ScheduleCalendarWorker({ testOperationId: id,
        adapter: new ScheduleLocalCalendarAdapter() }), /SCHEDULE_LOCAL_TEST_SCOPE_DENIED/)
      Object.assign(process.env, { NODE_ENV: 'test', DB_HOST: '127.0.0.1', DB_PORT: '5433', DB_DATABASE: 'feature006_test',
        SCHEDULE_DELIVERY_MODE: 'local', SCHEDULE_GOOGLE_REMOTE_ENABLED: '0' })
    }
    const worker = new ScheduleCalendarWorker({ testOperationId: id, adapter: new ScheduleLocalCalendarAdapter() })
    const publisher = new ScheduleCalendarPublisher({ testOperationId: id })
    assert.equal(worker.scope.operationId, id)
    assert.equal(publisher.scope.operationId, id)
    assert.equal(worker.scope.queue, `alves.schedule.delivery.local.v1.e2e.${id}`)
    assert.equal(worker.scope.exchange, `alves.schedule.events.v1.e2e.${id}`)
    assert.deepEqual(publisher.scope, worker.scope)
    assert.throws(() => new ScheduleCalendarPublisher({ testOperationId: null }), /SCHEDULE_LOCAL_TEST_SCOPE_DENIED/)
  } finally {
    for (const key of keys) if (old[key] === undefined) delete process.env[key]
    else process.env[key] = old[key]
  }
})