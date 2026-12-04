import test from 'node:test'
import assert from 'node:assert/strict'
import { remoteTestConfig, ScheduleGoogleRemoteWorker } from '../../../src/app/services/ScheduleGoogleRemoteDeliveryService.js'
import { ScheduleGoogleCalendarAdapter } from '../../../src/app/services/ScheduleGoogleCalendarAdapter.js'
import { ScheduleGoogleSimulatedAdapter } from '../../../src/app/services/ScheduleGoogleSimulatedAdapter.js'

const env = { NODE_ENV: 'test', SCHEDULE_DELIVERY_MODE: 'google-remote', SCHEDULE_GOOGLE_REMOTE_ENABLED: '1',
  SCHEDULE_GOOGLE_REMOTE_APPROVED: '1', DB_DATABASE: 'feature006_test', DB_HOST: '127.0.0.1', DB_PORT: '5433',
  RABBITMQ_URL: 'amqp://guest:guest@127.0.0.1:55672', SCHEDULE_GOOGLE_ALLOWED_CALENDARS: 'team@example.test' }

test('remote cannot be enabled by simulator flags or a non-isolated runtime', () => {
  assert.equal(remoteTestConfig(env).mode, 'google-remote-test')
  for (const change of [{ SCHEDULE_GOOGLE_SIMULATION_APPROVED: '1' }, { NODE_ENV: 'production' },
    { SCHEDULE_DELIVERY_MODE: 'google-simulated' }, { SCHEDULE_GOOGLE_REMOTE_ENABLED: undefined },
    { SCHEDULE_GOOGLE_REMOTE_APPROVED: undefined }, { DB_DATABASE: 'development' },
    { DB_PORT: '55417' }, { DB_HOST: 'localhost' },
    { RABBITMQ_URL: 'amqp://127.0.0.1:5672' }, { SCHEDULE_GOOGLE_ALLOWED_CALENDARS: 'local:sector' }])
    assert.throws(() => remoteTestConfig({ ...env, ...change }))
})

test('remote requires explicitly injected fake Google API; simulator and real client are rejected', () => {
  const config = remoteTestConfig(env)
  const adapter = new ScheduleGoogleCalendarAdapter({ events: {}, calendars: {},
    allowedCalendarIds: config.allowedCalendarIds })
  assert.throws(() => new ScheduleGoogleRemoteWorker({ config, adapter, env }), /GOOGLE_REMOTE_TEST_GATE_CLOSED/)
  assert.throws(() => new ScheduleGoogleRemoteWorker({ config, adapter: new ScheduleGoogleSimulatedAdapter(), env }),
    /GOOGLE_REMOTE_TEST_GATE_CLOSED/)
  assert.throws(() => new ScheduleGoogleRemoteWorker({ config: { ...config, allowedCalendarIds: ['other'] },
    adapter, env }), /GOOGLE_REMOTE_TEST_GATE_CLOSED/)
})