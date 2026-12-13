import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { calendarCampaignConfig, configuredCampaignCalendars } from '../../../src/app/services/ScheduleGoogleCalendarCampaign.js'

const example = readFileSync(fileURLToPath(new URL('../../../.env.example', import.meta.url)), 'utf8')
const declared = Object.fromEntries([...example.matchAll(/^([A-Z][A-Z0-9_]*)=(.*)$/gm)]
  .map(([, name, value]) => [name, value]))

test('tracked configuration documents Calendar keys without enabling remote delivery', () => {
  for (const key of ['NODE_ENV', 'DB_HOST', 'DB_PORT', 'DB_DATABASE', 'DB_USERNAME', 'DB_PASSWORD',
    'RABBITMQ_URL', 'SCHEDULE_DELIVERY_MODE', 'SCHEDULE_PREVIEW_TTL_SECONDS',
    'SCHEDULE_GOOGLE_REMOTE_ENABLED', 'SCHEDULE_GOOGLE_REMOTE_APPROVED',
    'SCHEDULE_GOOGLE_CAMPAIGN_APPROVED', 'SCHEDULE_GOOGLE_SIMULATION_APPROVED'])
    assert.ok(Object.hasOwn(declared, key), `${key} must be documented`)
  for (const key of ['CLIENT_ID', 'GOOGLE_CALENDAR_CLIENT_SECRET', 'GOOGLE_CALENDAR_REFRESH_TOKEN',
    'GOOGLE_CALENDAR_ID_VIDRACARIA', 'GOOGLE_CALENDAR_ID_MARCENARIA',
    'SCHEDULE_GOOGLE_TEST_CALENDAR_ID', 'SCHEDULE_GOOGLE_ALLOWED_CALENDARS',
    'SCHEDULE_GOOGLE_CAMPAIGN_AUTHORIZATION_REF', 'SCHEDULE_GOOGLE_CAPTURE_MODE']) {
    assert.match(example, new RegExp(`^# ${key}=`, 'm'))
    assert.equal(Object.hasOwn(declared, key), false, `${key} must stay opt-in`)
  }
  assert.equal(declared.SCHEDULE_DELIVERY_MODE, 'local')
  for (const key of ['SCHEDULE_GOOGLE_REMOTE_ENABLED', 'SCHEDULE_GOOGLE_REMOTE_APPROVED',
    'SCHEDULE_GOOGLE_CAMPAIGN_APPROVED', 'SCHEDULE_GOOGLE_SIMULATION_APPROVED'])
    assert.equal(declared[key], '0')
  assert.throws(() => calendarCampaignConfig(declared), /GOOGLE_CALENDAR_CAMPAIGN_GATE_CLOSED/)
  assert.throws(() => configuredCampaignCalendars(declared), /GOOGLE_CALENDAR_CAMPAIGN_GATE_CLOSED/)
})