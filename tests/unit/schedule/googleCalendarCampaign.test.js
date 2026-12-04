import test from 'node:test'
import assert from 'node:assert/strict'
import { calendarCampaignConfig, configuredCampaignCalendars, assertCampaignSectorMapping,
  createCampaignCalendarAdapter, isCampaignCalendarAdapter,
  CALENDAR_EVENT_SCOPE, CALENDAR_PROBE_SCOPE } from '../../../src/app/services/ScheduleGoogleCalendarCampaign.js'
import { ScheduleGoogleRemoteWorker } from '../../../src/app/services/ScheduleGoogleRemoteDeliveryService.js'

const base = { NODE_ENV: 'test', SCHEDULE_DELIVERY_MODE: 'google-remote', SCHEDULE_GOOGLE_REMOTE_ENABLED: '1',
  SCHEDULE_GOOGLE_REMOTE_APPROVED: '1', SCHEDULE_GOOGLE_CAMPAIGN_APPROVED: '1',
  SCHEDULE_GOOGLE_CAPTURE_MODE: 'remote', DB_DATABASE: 'feature006_test', DB_HOST: '127.0.0.1', DB_PORT: '5433',
  RABBITMQ_URL: 'amqp://guest:guest@127.0.0.1:55672',
  SCHEDULE_GOOGLE_TEST_CALENDAR_ID: 'private-test@example.invalid',
  SCHEDULE_GOOGLE_ALLOWED_CALENDARS: 'private-test@example.invalid',
  SCHEDULE_GOOGLE_CAMPAIGN_AUTHORIZATION_REF: 'approved-private-calendar',
  GOOGLE_CALENDAR_ID_VIDRACARIA: 'private-test@example.invalid',
  GOOGLE_CALENDAR_ID_MARCENARIA: 'wood-test@example.invalid',
  CLIENT_ID: 'separate-calendar-client', GOOGLE_CALENDAR_CLIENT_SECRET: 'private-client-secret',
  GOOGLE_CALENDAR_REFRESH_TOKEN: 'private-refresh-token' }

test('campaign gate fails closed without individual authorization, isolated broker, or private calendar', () => {
  assert.equal(calendarCampaignConfig(base).mode, 'google-remote-campaign')
  assert.deepEqual(configuredCampaignCalendars(base), {
    vidracaria: base.GOOGLE_CALENDAR_ID_VIDRACARIA, marcenaria: base.GOOGLE_CALENDAR_ID_MARCENARIA })
  assert.equal(calendarCampaignConfig({ ...base, SCHEDULE_GOOGLE_TEST_CALENDAR_ID: base.GOOGLE_CALENDAR_ID_MARCENARIA,
    SCHEDULE_GOOGLE_ALLOWED_CALENDARS: base.GOOGLE_CALENDAR_ID_MARCENARIA }).calendarId,
  base.GOOGLE_CALENDAR_ID_MARCENARIA)
  for (const change of [{ SCHEDULE_GOOGLE_CAMPAIGN_APPROVED: undefined },
    { SCHEDULE_GOOGLE_CAMPAIGN_AUTHORIZATION_REF: undefined },
    { SCHEDULE_GOOGLE_TEST_CALENDAR_ID: 'another@example.invalid' },
    { SCHEDULE_GOOGLE_TEST_CALENDAR_ID: 'other@example.invalid', SCHEDULE_GOOGLE_ALLOWED_CALENDARS: 'other@example.invalid' },
    { GOOGLE_CALENDAR_ID_VIDRACARIA: undefined },
    { GOOGLE_CALENDAR_ID_MARCENARIA: base.GOOGLE_CALENDAR_ID_VIDRACARIA },
    { SCHEDULE_GOOGLE_ALLOWED_CALENDARS: 'private-test@example.invalid,other@example.invalid' },
    { SCHEDULE_GOOGLE_SIMULATION_APPROVED: '1' }, { NODE_ENV: 'production' },
    { DB_PORT: '55417' }, { DB_HOST: 'localhost' }, { DB_DATABASE: 'other' },
    { RABBITMQ_URL: 'amqp://127.0.0.1:5672' }])
    assert.throws(() => calendarCampaignConfig({ ...base, ...change }), /GOOGLE_CALENDAR_CAMPAIGN_GATE_CLOSED/)
})

test('sector destination is authoritative in PostgreSQL; no cross-sector or revoked mapping', () => {
  const config = calendarCampaignConfig(base)
  const sectorId = '00000000-0000-4000-8000-000000000001'
  const mapping = { sector_id: sectorId, state: 'PREPARED', calendar_id: base.GOOGLE_CALENDAR_ID_VIDRACARIA }
  assert.doesNotThrow(() => assertCampaignSectorMapping(mapping, sectorId, config))
  for (const [row, selected] of [[null, sectorId], [{ ...mapping, state: 'REVOKED' }, sectorId],
    [{ ...mapping, calendar_id: base.GOOGLE_CALENDAR_ID_MARCENARIA }, sectorId],
    [mapping, '00000000-0000-4000-8000-000000000002']])
    assert.throws(() => assertCampaignSectorMapping(row, selected, config), /GOOGLE_CALENDAR_CAMPAIGN_MAPPING_MISMATCH/)
})

test('opt-in Calendar OAuth from env checks granted scopes; never exposes secrets on errors', async () => {
  const env = { ...base }
  const original = Object.fromEntries(['NODE_ENV', 'DB_DATABASE', 'DB_HOST', 'DB_PORT', 'RABBITMQ_URL',
    'SCHEDULE_GOOGLE_CAMPAIGN_APPROVED', 'SCHEDULE_GOOGLE_TEST_CALENDAR_ID',
    'SCHEDULE_GOOGLE_CAMPAIGN_AUTHORIZATION_REF', 'CLIENT_ID', 'GOOGLE_CALENDAR_CLIENT_SECRET',
    'GOOGLE_CALENDAR_ID_VIDRACARIA', 'GOOGLE_CALENDAR_ID_MARCENARIA',
    'GOOGLE_CALENDAR_REFRESH_TOKEN',
    'SCHEDULE_DELIVERY_MODE', 'SCHEDULE_GOOGLE_REMOTE_ENABLED', 'SCHEDULE_GOOGLE_REMOTE_APPROVED',
    'SCHEDULE_GOOGLE_CAPTURE_MODE', 'SCHEDULE_GOOGLE_ALLOWED_CALENDARS',
    'SCHEDULE_GOOGLE_SIMULATION_APPROVED']
    .map(key => [key, process.env[key]]))
  try {
    for (const key of Object.keys(original)) process.env[key] = env[key]
    let credentials, refreshes = 0, selectedClient
    const oauthFactory = (id, secret) => {
      assert.equal(id, 'separate-calendar-client'); assert.equal(secret, 'private-client-secret')
      return { setCredentials(value) { credentials = value }, async getAccessToken() {
        refreshes++; return { token: 'private-access-token' }
      } }
    }
    const calendarFactory = oauth => {
      selectedClient = oauth
      return { events: { get: async () => ({ data: null }) },
        calendars: { get: async ({ calendarId }) => ({ data: { id: calendarId } }) } }
    }
    const adapter = await createCampaignCalendarAdapter(calendarCampaignConfig(env), {
      env, oauthFactory, calendarFactory, tokenInfo: async (_oauth, token) => {
        assert.equal(token, 'private-access-token'); return { scopes: [CALENDAR_EVENT_SCOPE, CALENDAR_PROBE_SCOPE] }
      },
    })
    assert.equal(credentials.refresh_token, 'private-refresh-token')
    assert.equal(refreshes, 1)
    assert.ok(selectedClient)
    assert.ok(isCampaignCalendarAdapter(adapter))
    assert.equal(JSON.stringify(calendarCampaignConfig(env)).includes(env.GOOGLE_CALENDAR_REFRESH_TOKEN), false)
    assert.equal(JSON.stringify(calendarCampaignConfig(env)).includes(env.GOOGLE_CALENDAR_CLIENT_SECRET), false)
    assert.ok(new ScheduleGoogleRemoteWorker({ config: calendarCampaignConfig(env), env, adapter,
      campaignSectorId: '00000000-0000-4000-8000-000000000001',
      campaignOperationIds: ['00000000-0000-4000-8000-000000000002'] }))
    assert.throws(() => new ScheduleGoogleRemoteWorker({ config: calendarCampaignConfig(env), env, adapter,
      campaignSectorId: '00000000-0000-4000-8000-000000000001' }),
    /GOOGLE_CALENDAR_CAMPAIGN_OPERATIONS_REQUIRED/)
    delete process.env.SCHEDULE_GOOGLE_CAMPAIGN_APPROVED
    assert.throws(() => new ScheduleGoogleRemoteWorker({ config: calendarCampaignConfig(env), env, adapter,
      campaignSectorId: '00000000-0000-4000-8000-000000000001',
      campaignOperationIds: ['00000000-0000-4000-8000-000000000002'] }), /GOOGLE_REMOTE_TEST_GATE_CLOSED/)
    process.env.SCHEDULE_GOOGLE_CAMPAIGN_APPROVED = '1'
    await assert.rejects(() => createCampaignCalendarAdapter(calendarCampaignConfig(env), {
      env, oauthFactory, calendarFactory, tokenInfo: async () => ({ scopes: [CALENDAR_EVENT_SCOPE] }),
    }), /GOOGLE_CALENDAR_CAMPAIGN_GATE_CLOSED/)
    await assert.rejects(() => createCampaignCalendarAdapter(calendarCampaignConfig(env), {
      env: { ...env, GOOGLE_CALENDAR_REFRESH_TOKEN: undefined }, oauthFactory, calendarFactory,
      tokenInfo: async () => ({ scopes: [CALENDAR_EVENT_SCOPE, CALENDAR_PROBE_SCOPE] }),
    }), /GOOGLE_CALENDAR_CAMPAIGN_GATE_CLOSED/)
    const sharedClient = { ...env, CLIENT_ID_LOGIN: env.CLIENT_ID, GOOGLE_CLIENT_ID: env.CLIENT_ID }
    assert.ok(isCampaignCalendarAdapter(await createCampaignCalendarAdapter(calendarCampaignConfig(sharedClient), {
      env: sharedClient, oauthFactory, calendarFactory,
      tokenInfo: async () => ({ scopes: [CALENDAR_EVENT_SCOPE, CALENDAR_PROBE_SCOPE] }),
    })))
    await assert.rejects(() => createCampaignCalendarAdapter(calendarCampaignConfig(sharedClient), {
      env: sharedClient, oauthFactory, calendarFactory,
      tokenInfo: async () => ({ scopes: [CALENDAR_PROBE_SCOPE] }),
    }), /GOOGLE_CALENDAR_CAMPAIGN_GATE_CLOSED/)
    await assert.rejects(() => createCampaignCalendarAdapter(calendarCampaignConfig(env), {
      env: { ...env, CLIENT_ID: 'different-client' }, oauthFactory, calendarFactory,
    }), /GOOGLE_CALENDAR_CAMPAIGN_GATE_CLOSED/)
    await assert.rejects(() => createCampaignCalendarAdapter(calendarCampaignConfig(env), {
      env: { ...env, GOOGLE_CALENDAR_CLIENT_SECRET: 'another-secret' }, oauthFactory, calendarFactory,
    }), /GOOGLE_CALENDAR_CAMPAIGN_GATE_CLOSED/)
    await assert.rejects(() => createCampaignCalendarAdapter(calendarCampaignConfig(env), {
      env: { ...env, GOOGLE_CALENDAR_CLIENT_SECRET: undefined }, oauthFactory, calendarFactory,
    }), /GOOGLE_CALENDAR_CAMPAIGN_GATE_CLOSED/)
    await assert.rejects(() => createCampaignCalendarAdapter(calendarCampaignConfig(env), {
      env: { ...env, CLIENT_ID: undefined }, oauthFactory, calendarFactory,
    }), /GOOGLE_CALENDAR_CAMPAIGN_GATE_CLOSED/)
    await assert.rejects(() => createCampaignCalendarAdapter(calendarCampaignConfig(env), {
      env: { ...env, GOOGLE_CALENDAR_ID_VIDRACARIA: 'changed@example.invalid' }, oauthFactory, calendarFactory,
    }), /GOOGLE_CALENDAR_CAMPAIGN_GATE_CLOSED/)
    await assert.rejects(() => createCampaignCalendarAdapter(calendarCampaignConfig(env), {
      env, oauthFactory: () => { throw new Error(env.GOOGLE_CALENDAR_CLIENT_SECRET) }, calendarFactory,
    }), error => error.message === 'GOOGLE_CALENDAR_CAMPAIGN_GATE_CLOSED')
    await assert.rejects(() => createCampaignCalendarAdapter(calendarCampaignConfig(env), {
      env, oauthFactory, tokenInfo: async () => ({ scopes: [CALENDAR_EVENT_SCOPE, CALENDAR_PROBE_SCOPE] }),
      calendarFactory: () => { throw new Error(env.GOOGLE_CALENDAR_REFRESH_TOKEN) },
    }), error => error.message === 'GOOGLE_CALENDAR_CAMPAIGN_GATE_CLOSED')
    await assert.rejects(() => createCampaignCalendarAdapter(calendarCampaignConfig(env), {
      env, oauthFactory, tokenInfo: async () => ({ scopes: [CALENDAR_EVENT_SCOPE, CALENDAR_PROBE_SCOPE] }),
      calendarFactory: () => ({ events: {}, calendars: { get: async () => ({ data: { id: 'wrong' } }) } }),
    }), /GOOGLE_CALENDAR_CAMPAIGN_GATE_CLOSED/)
  } finally {
    for (const [key, value] of Object.entries(original)) {
      if (value === undefined) delete process.env[key]
      else process.env[key] = value
    }
  }
})