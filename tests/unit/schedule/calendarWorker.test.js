import test from 'node:test'
import assert from 'node:assert/strict'
import { scheduleWorkerConfig } from '../../../src/app/services/ScheduleCalendarWorker.js'

test('local worker refuses production, implicit mode and invalid broker URL', () => {
  const base = { SCHEDULE_DELIVERY_MODE: 'local', RABBITMQ_URL: 'amqp://127.0.0.1:55672' }
  assert.equal(scheduleWorkerConfig({ ...base, NODE_ENV: 'test' }).rabbitmqConnectionTimeoutMs, 5000)
  assert.throws(() => scheduleWorkerConfig({ ...base, NODE_ENV: 'production' }), /non-production/)
  assert.throws(() => scheduleWorkerConfig({ ...base, SCHEDULE_DELIVERY_MODE: 'google' }), /local mode/)
  assert.throws(() => scheduleWorkerConfig({ ...base, RABBITMQ_URL: 'https://127.0.0.1' }), /amqp/)
})