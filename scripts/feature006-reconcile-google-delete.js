import dotenv from 'dotenv'
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import readline from 'node:readline'
import { readHiddenPassword } from './feature006-provision-responsible-admin.js'
import { FEATURE006_ADMIN_EMAIL, assertFeature006SessionEnvironment,
  withFeature006AdminHttpSession } from '../src/app/services/Feature006InteractiveAdminSession.js'
import { campaignEnvironment } from './feature006-google-calendar-campaign.js'
import { calendarCampaignConfig, assertCampaignSectorMapping } from '../src/app/services/ScheduleGoogleCalendarCampaign.js'

const operationId = '40465f86-5a64-4b43-aa80-f3a77db10ba1'
const confirmation = `CONFIRMO DELETE GOOGLE_REMOTE ${operationId}`
const consumer = 'schedule-google-remote-v1'
const deny = code => { throw new Error(code) }
const campaignKeys = ['SCHEDULE_DELIVERY_MODE', 'SCHEDULE_GOOGLE_REMOTE_ENABLED',
  'SCHEDULE_GOOGLE_REMOTE_APPROVED', 'SCHEDULE_GOOGLE_CAMPAIGN_APPROVED',
  'SCHEDULE_GOOGLE_CAPTURE_MODE', 'SCHEDULE_GOOGLE_TEST_CALENDAR_ID',
  'SCHEDULE_GOOGLE_ALLOWED_CALENDARS', 'SCHEDULE_GOOGLE_CAMPAIGN_AUTHORIZATION_REF']

function prompt(question) {
  const rl = readline.createInterface({ input: process.stdin, output: process.stdout })
  return new Promise(resolve => rl.question(question, answer => { rl.close(); resolve(answer.trim()) }))
}

// Never invoked on import. No worker, broker connection or Google write path.
export async function runFeature006DeleteReconciliation({ env, password, authorizationRef,
  database, app, withSession = withFeature006AdminHttpSession } = {}) {
  assertFeature006SessionEnvironment(env)
  const campaign = campaignEnvironment(env, authorizationRef)
  const config = calendarCampaignConfig(campaign)
  const m = database.models
  let server
  const inspect = async () => {
    const op = await m.CalendarOperation.findByPk(operationId)
    const out = op && await m.ScheduleOutbox.findOne({ where: { operation_id: operationId } })
    const attempt = op && await m.ScheduleGoogleRemoteAttempt.findOne({ where: { operation_id: operationId } })
    const link = op && await m.CalendarLink.findByPk(op.appointment_id)
    const mapping = link && await m.ScheduleSectorCalendarMapping.findByPk(link.sector_id)
    const appointment = op && await m.Appointment.findByPk(op.appointment_id)
    const newest = op && await m.CalendarOperation.findOne({ where: { appointment_id: op.appointment_id,
      provider: 'GOOGLE' }, order: [['appointment_version', 'DESC'], ['created_at', 'DESC']] })
    const receipt = op && await m.ScheduleDeliveryReceipt.findOne({ where: { operation_id: operationId } })
    return { op, out, attempt, link, mapping, appointment, newest, receipt }
  }
  try {
    await database.connection.authenticate()
    const [version] = await database.connection.query('SHOW server_version')
    if (!String(version?.server_version).startsWith('17.')) deny('FEATURE006_POSTGRES_DENIED')
    const user = await m.User.findOne({ where: { email: FEATURE006_ADMIN_EMAIL } })
    if (user?.role !== 'admin' || user.status_users !== 'active') deny('FEATURE006_IDENTITY_DENIED')
    const sector = await m.Sector.findOne({ where: { code: 'VIDRACARIA' } })
    assertCampaignSectorMapping(await m.ScheduleSectorCalendarMapping.findByPk(sector?.id), sector?.id, config)
    const before = await inspect()
    if (!before.op || before.op.provider !== 'GOOGLE' || before.op.delivery_mode !== 'GOOGLE_REMOTE' ||
      before.op.action !== 'DELETE' || before.op.state !== 'REPAIR_NEEDED' ||
      before.op.last_error_code !== 'GOOGLE_UNVERIFIED_RESULT' ||
      before.op.rendered_payload?.status !== 'CANCELLED' || before.out?.status !== 'REPAIR_NEEDED' ||
      before.out.delivery_mode !== 'GOOGLE_REMOTE' || before.out.provider !== 'GOOGLE' ||
      before.attempt?.state !== 'UNCERTAIN' || before.attempt.reason !== 'GOOGLE_UNVERIFIED_RESULT' ||
      before.attempt.message_event_id !== before.out.message_event_id ||
      before.attempt.operation_id !== operationId || before.link?.sector_id !== sector.id ||
      before.link.provider !== 'GOOGLE' || before.link.calendar_id !== config.calendarId ||
      before.link.google_event_id !== before.attempt.event_id ||
      before.attempt.calendar_id !== config.calendarId ||
      before.op.rendered_payload.calendarId !== config.calendarId ||
      before.op.rendered_payload.eventId !== before.attempt.event_id ||
      Number(before.mapping?.version) !== Number(before.attempt.mapping_version) ||
      before.appointment?.sector_id !== sector.id ||
      Number(before.appointment.version) !== Number(before.op.appointment_version) ||
      before.newest?.id !== operationId || before.receipt)
      deny('FEATURE006_DELETE_PRECONDITION_DENIED')
    server = app.listen(0, '127.0.0.1')
    await new Promise((resolve, reject) => { server.once('listening', resolve); server.once('error', reject) })
    const base = `http://127.0.0.1:${server.address().port}`
    const previous = Object.fromEntries(campaignKeys.map(key => [key, process.env[key]]))
    try {
      for (const key of campaignKeys) process.env[key] = campaign[key]
      calendarCampaignConfig(process.env)
      // The official session helper performs login, identity check, CSRF-protected call and logout.
      const result = await withSession({ base, password, expectedUserId: user.id, run: async ({ call }) => {
        const response = await call(`/schedule/google-remote/operations/${operationId}/reconcile-delete`, {
          method: 'POST', body: { confirmation },
        }) // Exactly one POST. Never retry a refusal or uncertain HTTP outcome.
        let body
        try { body = await response.json() } catch { body = null }
        return { httpStatus: response.status, code: body?.error?.code ?? null,
          state: body?.state ?? null }
      } })
      const after = await inspect()
      const receipts = await m.ScheduleDeliveryReceipt.findAll({ where: {
        operation_id: operationId, consumer, provider: 'GOOGLE' } })
      const audit = await m.ScheduleAudit.findAll({ where: {
        actor_user_id: user.id, action: 'SCHEDULE_GOOGLE_REMOTE_DELETE_RECONCILED' },
        order: [['occurred_at', 'DESC']] })
      const matchingAudit = audit.filter(row => row.metadata?.operationId === operationId)
      const operations = await m.CalendarOperation.findAll({ where: {
        appointment_id: before.op.appointment_id, provider: 'GOOGLE' },
        order: [['appointment_version', 'ASC']] })
      const campaignReceipts = await Promise.all(operations.map(async op => ({ action: op.action,
        operationId: op.id, outcome: (await m.ScheduleDeliveryReceipt.findOne({ where: {
          operation_id: op.id, consumer, provider: 'GOOGLE' } }))?.outcome ?? null })))
      return { ...result, operationId, operationState: after.op?.state ?? null,
        outboxState: after.out?.status ?? null, attemptState: after.attempt?.state ?? null,
        receipt: receipts.length === 1 ? { outcome: receipts[0].outcome,
          attemptMatches: receipts[0].attempt_id === after.attempt?.id } : null,
        receiptCount: receipts.length, administrativeAudits: matchingAudit.length,
        campaignReceipts, synced: result.httpStatus === 200 && after.op?.state === 'SYNCED' &&
          after.out?.status === 'PUBLISHED' && after.attempt?.state === 'CONFIRMED' &&
          receipts.length === 1 && receipts[0].outcome === 'SYNCED' &&
          receipts[0].attempt_id === after.attempt?.id && matchingAudit.length === 1 }
    } finally {
      for (const [key, value] of Object.entries(previous)) {
        if (value === undefined) delete process.env[key]
        else process.env[key] = value
      }
    }
  } finally {
    if (server) await new Promise(resolve => server.close(resolve))
    await database.connection.close()
  }
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  try {
    if (!process.stdin.isTTY || !process.stdout.isTTY || typeof process.stdin.setRawMode !== 'function')
      deny('FEATURE006_TTY_REQUIRED')
    const env = dotenv.parse(readFileSync(new URL('../.env', import.meta.url)))
    assertFeature006SessionEnvironment(env)
    const authorizationRef = await prompt('Referência da autorização verificada: ')
    campaignEnvironment(env, authorizationRef)
    const typed = await prompt(`Digite ${confirmation} para autorizar UMA leitura e reconciliação: `)
    if (typed !== confirmation) deny('FEATURE006_CONFIRMATION_DENIED')
    const password = await readHiddenPassword()
    Object.assign(process.env, env)
    const [{ default: database }, { default: app }] = await Promise.all([
      import('../src/database/index.js'), import('../src/app.js'),
    ])
    const result = await runFeature006DeleteReconciliation({ env, password, authorizationRef, database, app })
    console.log(JSON.stringify({ event: 'feature006.google.delete.reconciliation', ...result }))
    if (!result.synced || result.campaignReceipts.length !== 3 ||
      result.campaignReceipts.some(row => row.outcome !== 'SYNCED')) process.exitCode = 1
  } catch (error) {
    const allowed = new Set(['FEATURE006_TTY_REQUIRED', 'FEATURE006_CONFIRMATION_DENIED',
      'FEATURE006_DELETE_PRECONDITION_DENIED', 'FEATURE006_POSTGRES_DENIED',
      'FEATURE006_IDENTITY_DENIED', 'FEATURE006_LOGIN_DENIED', 'FEATURE006_LOGOUT_UNCONFIRMED',
      'RESPONSIBLE_ADMIN_INPUT_CANCELLED', 'GOOGLE_CALENDAR_CAMPAIGN_GATE_CLOSED',
      'GOOGLE_CALENDAR_CAMPAIGN_MAPPING_MISMATCH', 'FEATURE006_SESSION_ENV_DENIED'])
    console.error(JSON.stringify({ event: 'feature006.google.delete.reconciliation.rejected',
      code: allowed.has(error.message) ? error.message : 'FEATURE006_RECONCILIATION_UNCONFIRMED' }))
    process.exitCode = 1
  }
}