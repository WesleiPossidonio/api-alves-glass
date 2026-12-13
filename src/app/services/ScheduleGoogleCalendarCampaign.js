import { ScheduleGoogleCalendarAdapter } from './ScheduleGoogleCalendarAdapter.js'

const campaignAdapters = new WeakSet()
export const CALENDAR_EVENT_SCOPE = 'https://www.googleapis.com/auth/calendar.events'
export const CALENDAR_PROBE_SCOPE = 'https://www.googleapis.com/auth/calendar.calendars.readonly'
const reject = () => { throw new Error('GOOGLE_CALENDAR_CAMPAIGN_GATE_CLOSED') }
const validCalendarId = id => typeof id === 'string' && /^[^\s/,]{1,255}$/.test(id) && !id.startsWith('local:')

// Configuration is only an allowlist of destinations; the sector mapping in PostgreSQL
// remains authoritative. Never create or replace a mapping from environment variables.
export function configuredCampaignCalendars(env = process.env) {
  const glass = env.GOOGLE_CALENDAR_ID_VIDRACARIA
  const wood = env.GOOGLE_CALENDAR_ID_MARCENARIA
  if (!validCalendarId(glass) || !validCalendarId(wood) || glass === wood) reject()
  return Object.freeze({ vidracaria: glass, marcenaria: wood })
}

export function assertCampaignSectorMapping(mapping, sectorId, config) {
  if (!sectorId || mapping?.sector_id !== sectorId || mapping?.state !== 'PREPARED' ||
    mapping?.calendar_id !== config?.calendarId ||
    config?.allowedCalendarIds?.length !== 1 || config.allowedCalendarIds[0] !== mapping.calendar_id)
    throw new Error('GOOGLE_CALENDAR_CAMPAIGN_MAPPING_MISMATCH')
}

// No default runner, credentials or network activity on import. This gate is intentionally
// limited to the isolated campaign environment; the application login OAuth client is untouched.
export function calendarCampaignConfig(env = process.env) {
  if (env.NODE_ENV !== 'test' || env.SCHEDULE_DELIVERY_MODE !== 'google-remote' ||
    env.SCHEDULE_GOOGLE_REMOTE_ENABLED !== '1' || env.SCHEDULE_GOOGLE_REMOTE_APPROVED !== '1' ||
    env.SCHEDULE_GOOGLE_CAMPAIGN_APPROVED !== '1' || env.SCHEDULE_GOOGLE_SIMULATION_APPROVED === '1' ||
    env.DB_DATABASE !== 'feature006_test' || env.DB_HOST !== '127.0.0.1' || env.DB_PORT !== '5433') reject()
  let broker
  try { broker = new URL(env.RABBITMQ_URL) } catch { reject() }
  if (broker.protocol !== 'amqp:' || broker.hostname !== '127.0.0.1' || broker.port !== '55672') reject()
  const calendarId = env.SCHEDULE_GOOGLE_TEST_CALENDAR_ID
  const calendars = configuredCampaignCalendars(env)
  if (!validCalendarId(calendarId) || !Object.values(calendars).includes(calendarId) ||
    env.SCHEDULE_GOOGLE_ALLOWED_CALENDARS !== calendarId ||
    !env.SCHEDULE_GOOGLE_CAMPAIGN_AUTHORIZATION_REF?.trim() ||
    env.SCHEDULE_GOOGLE_CAPTURE_MODE !== 'remote') reject()
  return Object.freeze({ mode: 'google-remote-campaign', allowedCalendarIds: [calendarId],
    calendarId, authorizationRef: env.SCHEDULE_GOOGLE_CAMPAIGN_AUTHORIZATION_REF.trim(),
    rabbitmqUrl: broker.href })
}

export function isCampaignCalendarAdapter(adapter) {
  return adapter?.constructor === ScheduleGoogleCalendarAdapter && campaignAdapters.has(adapter)
}

export async function createCampaignCalendarAdapter(config, {
  env = process.env, oauthFactory, calendarFactory, tokenInfo,
} = {}) {
  const approved = calendarCampaignConfig(env)
  if (config?.mode !== approved.mode || config.calendarId !== approved.calendarId ||
    config.authorizationRef !== approved.authorizationRef ||
    config.rabbitmqUrl !== approved.rabbitmqUrl ||
    process.env.SCHEDULE_GOOGLE_CAMPAIGN_APPROVED !== '1' ||
    process.env.SCHEDULE_DELIVERY_MODE !== 'google-remote' ||
    process.env.SCHEDULE_GOOGLE_REMOTE_ENABLED !== '1' ||
    process.env.SCHEDULE_GOOGLE_REMOTE_APPROVED !== '1' ||
    process.env.SCHEDULE_GOOGLE_CAPTURE_MODE !== 'remote' ||
    process.env.SCHEDULE_GOOGLE_SIMULATION_APPROVED === '1' ||
    process.env.SCHEDULE_GOOGLE_ALLOWED_CALENDARS !== approved.calendarId ||
    process.env.SCHEDULE_GOOGLE_TEST_CALENDAR_ID !== approved.calendarId ||
    process.env.SCHEDULE_GOOGLE_CAMPAIGN_AUTHORIZATION_REF !== approved.authorizationRef ||
    process.env.GOOGLE_CALENDAR_ID_VIDRACARIA !== env.GOOGLE_CALENDAR_ID_VIDRACARIA ||
    process.env.GOOGLE_CALENDAR_ID_MARCENARIA !== env.GOOGLE_CALENDAR_ID_MARCENARIA ||
    process.env.NODE_ENV !== 'test' || process.env.DB_DATABASE !== env.DB_DATABASE ||
    process.env.DB_HOST !== env.DB_HOST || process.env.DB_PORT !== env.DB_PORT ||
    process.env.RABBITMQ_URL !== env.RABBITMQ_URL) reject()
  // Only the explicit campaign process reads Calendar credentials from its own environment.
  // Never return them in config, logs, exceptions or persisted receipts.
  const clientId = env.CLIENT_ID
  const clientSecret = env.GOOGLE_CALENDAR_CLIENT_SECRET
  const refreshToken = env.GOOGLE_CALENDAR_REFRESH_TOKEN
  // A single OAuth client may issue separate grants for login and Calendar. Scope and
  // calendar access are verified below; equality with the login audience is not authorization.
  if (![clientId, clientSecret, refreshToken].every(s => typeof s === 'string' && s.trim()) ||
    clientId !== process.env.CLIENT_ID || clientSecret !== process.env.GOOGLE_CALENDAR_CLIENT_SECRET ||
    refreshToken !== process.env.GOOGLE_CALENDAR_REFRESH_TOKEN) reject()
  let oauth, google
  try {
    if (!oauthFactory || !calendarFactory) ({ google } = await import('googleapis'))
    oauth = oauthFactory ? oauthFactory(clientId, clientSecret) : new google.auth.OAuth2(clientId, clientSecret)
    oauth.setCredentials({ refresh_token: refreshToken })
  } catch { reject() }
  // Refresh and check the *granted* scopes, not the scopes requested by this process.
  let accessToken, scopes
  try {
    accessToken = (await oauth.getAccessToken()).token
    if (!accessToken) reject()
    const info = tokenInfo ? await tokenInfo(oauth, accessToken) : await oauth.getTokenInfo(accessToken)
    scopes = info.scopes ?? info.scope?.split(' ')
  } catch { reject() }
  if (!Array.isArray(scopes) || ![CALENDAR_EVENT_SCOPE, CALENDAR_PROBE_SCOPE].every(s => scopes.includes(s))) reject()
  let calendar
  try { calendar = calendarFactory ? calendarFactory(oauth) : google.calendar({ version: 'v3', auth: oauth }) }
  catch { reject() }
  if (!calendar?.events || !calendar?.calendars) reject()
  // Read-only preflight: an OAuth token with valid scopes does not prove access to the
  // explicitly approved calendar. Never write when this lookup fails or is ambiguous.
  let metadata
  try { metadata = (await calendar.calendars.get({ calendarId: approved.calendarId },
    { timeout: 10000, retry: false })).data } catch { reject() }
  if (metadata?.id !== approved.calendarId) reject()
  const adapter = new ScheduleGoogleCalendarAdapter({ events: calendar.events,
    calendars: calendar.calendars, allowedCalendarIds: [approved.calendarId] })
  campaignAdapters.add(adapter)
  return adapter
}