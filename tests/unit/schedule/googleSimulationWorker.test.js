import test from 'node:test'
import assert from 'node:assert/strict'
import { googleSimulationConfig, runGoogleSimulation } from '../../../src/app/services/ScheduleGoogleSimulationWorker.js'
import { ScheduleGoogleWorker } from '../../../src/app/services/ScheduleGoogleDeliveryService.js'
import { ScheduleGoogleCalendarAdapter } from '../../../src/app/services/ScheduleGoogleCalendarAdapter.js'
import { ScheduleGoogleSimulatedAdapter } from '../../../src/app/services/ScheduleGoogleSimulatedAdapter.js'

const env = { NODE_ENV: 'test', SCHEDULE_DELIVERY_MODE: 'google-simulated',
  SCHEDULE_GOOGLE_SIMULATION_APPROVED: '1', DB_DATABASE: 'feature006_test',
  DB_HOST: '127.0.0.1', DB_PORT: '5433', RABBITMQ_URL: 'amqp://guest:guest@127.0.0.1:55672' }

test('Google simulator requires isolated approval; no production or remote env can enable it', () => {
  assert.equal(googleSimulationConfig(env).rabbitmqUrl, env.RABBITMQ_URL)
  for (const change of [{ NODE_ENV: 'production' }, { SCHEDULE_GOOGLE_REMOTE_ENABLED: '1' },
    { SCHEDULE_GOOGLE_SIMULATION_APPROVED: undefined }, { SCHEDULE_DELIVERY_MODE: 'google' },
    { DB_DATABASE: 'other' }, { DB_PORT: '55417' }, { DB_HOST: 'localhost' },
    { RABBITMQ_URL: 'amqp://other:5672' }])
    assert.throws(() => googleSimulationConfig({ ...env, ...change }))
})

test('Google HTTP adapter and local adapter cannot be injected into simulated worker', async () => {
  const real = new ScheduleGoogleCalendarAdapter({ events: {}, calendars: {}, allowedCalendarIds: ['test@example.invalid'] })
  assert.throws(() => new ScheduleGoogleWorker({ adapter: real }), /GOOGLE_REMOTE_DELIVERY_BLOCKED/)
  assert.throws(() => new ScheduleGoogleWorker({ adapter: {} }), /GOOGLE_REMOTE_DELIVERY_BLOCKED/)
  await assert.rejects(() => runGoogleSimulation({ config: googleSimulationConfig(env), adapter: real }),
    /GOOGLE_REMOTE_DELIVERY_BLOCKED/)
  await assert.rejects(() => runGoogleSimulation({ config: { rabbitmqUrl: env.RABBITMQ_URL },
    adapter: new ScheduleGoogleSimulatedAdapter() }), /GOOGLE_REMOTE_DELIVERY_BLOCKED/)
  await assert.rejects(() => runGoogleSimulation({ config: {
    ...googleSimulationConfig(env), databasePort: '55417' }, adapter: new ScheduleGoogleSimulatedAdapter() }),
  /GOOGLE_REMOTE_DELIVERY_BLOCKED/)
  class UnsafeAdapter extends ScheduleGoogleSimulatedAdapter { async apply() { throw new Error('remote effect') } }
  assert.throws(() => new ScheduleGoogleWorker({ adapter: new UnsafeAdapter() }), /GOOGLE_REMOTE_DELIVERY_BLOCKED/)
  assert.ok(new ScheduleGoogleWorker({ adapter: new ScheduleGoogleSimulatedAdapter() }))
})