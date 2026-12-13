import dotenv from 'dotenv'
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import readline from 'node:readline'
import { randomUUID } from 'node:crypto'
import { readHiddenPassword } from './feature006-provision-responsible-admin.js'
import { FEATURE006_ADMIN_EMAIL, assertFeature006SessionEnvironment,
  withFeature006AdminHttpSession } from '../src/app/services/Feature006InteractiveAdminSession.js'
import { calendarCampaignConfig, assertCampaignSectorMapping } from '../src/app/services/ScheduleGoogleCalendarCampaign.js'

export const CAMPAIGN_CONFIRMATION = 'AUTORIZO UM EVENTO FICTICIO NA VIDRACARIA'
const uuid = /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i
const remoteKeys = ['SCHEDULE_DELIVERY_MODE', 'SCHEDULE_GOOGLE_REMOTE_ENABLED',
  'SCHEDULE_GOOGLE_REMOTE_APPROVED', 'SCHEDULE_GOOGLE_CAMPAIGN_APPROVED',
  'SCHEDULE_GOOGLE_CAPTURE_MODE', 'SCHEDULE_GOOGLE_TEST_CALENDAR_ID',
  'SCHEDULE_GOOGLE_ALLOWED_CALENDARS', 'SCHEDULE_GOOGLE_CAMPAIGN_AUTHORIZATION_REF']
const deny = () => { throw new Error('FEATURE006_CAMPAIGN_DENIED') }

export function campaignEnvironment(env, authorizationRef) {
  assertFeature006SessionEnvironment(env)
  if (env.SCHEDULE_GOOGLE_SIMULATION_APPROVED === '1' ||
    env.SCHEDULE_GOOGLE_PREPARE_FUTURE === '1' ||
    typeof authorizationRef !== 'string' || !authorizationRef.trim() || authorizationRef !== authorizationRef.trim()) deny()
  const calendarId = env.GOOGLE_CALENDAR_ID_VIDRACARIA
  const campaign = { ...env, SCHEDULE_DELIVERY_MODE: 'google-remote',
    SCHEDULE_GOOGLE_REMOTE_ENABLED: '1', SCHEDULE_GOOGLE_REMOTE_APPROVED: '1',
    SCHEDULE_GOOGLE_CAMPAIGN_APPROVED: '1', SCHEDULE_GOOGLE_CAPTURE_MODE: 'remote',
    SCHEDULE_GOOGLE_TEST_CALENDAR_ID: calendarId, SCHEDULE_GOOGLE_ALLOWED_CALENDARS: calendarId,
    SCHEDULE_GOOGLE_CAMPAIGN_AUTHORIZATION_REF: authorizationRef }
  calendarCampaignConfig(campaign)
  return campaign
}

const restore = (before) => {
  for (const [key, value] of Object.entries(before)) {
    if (value === undefined) delete process.env[key]
    else process.env[key] = value
  }
}

async function requireEmptyRemoteQueue(connections) {
  const connection = await connections.getRabbitConnection()
  const channel = await connection.createChannel()
  // A passive 404 closes this channel; a missing queue is safe before the runner declares it.
  channel.on('error', () => {})
  try {
    const queue = await channel.checkQueue('alves.schedule.delivery.google.remote.v1')
    if (queue.messageCount !== 0 || queue.consumerCount !== 0) deny()
  } catch (error) {
    if (error.code !== 404) throw error
  } finally { await channel.close().catch(() => {}) }
}

// Only one operation is exposed to the existing runner at a time; no general publisher is started.
export async function runInteractiveGoogleCampaign({ env, password, confirmation, clientId, authorizationRef,
  database, app, runCampaign, connectionsFactory, withSession = withFeature006AdminHttpSession,
  checkQueue = requireEmptyRemoteQueue, timeoutMs = 60000 } = {}) {
  const campaign = campaignEnvironment(env, authorizationRef)
  if (confirmation !== CAMPAIGN_CONFIRMATION || !uuid.test(clientId ?? '') ||
    typeof password !== 'string' || !password || !Number.isInteger(timeoutMs) || timeoutMs < 1000) deny()
  const m = database.models
  let server
  try {
    await database.connection.authenticate()
    const [version] = await database.connection.query('SHOW server_version')
    if (!String(version?.server_version).startsWith('17.')) deny()
    const sector = await m.Sector.findOne({ where: { code: 'VIDRACARIA' } })
    const user = await m.User.findOne({ where: { email: FEATURE006_ADMIN_EMAIL } })
    const client = await m.Client.findByPk(clientId)
    if (!sector || user?.role !== 'admin' || user.status_users !== 'active' ||
      !client?.email?.endsWith('@example.test') || !client.name?.startsWith('E2E FEATURE 006')) deny()
    assertCampaignSectorMapping(await m.ScheduleSectorCalendarMapping.findByPk(sector.id), sector.id,
      calendarCampaignConfig(campaign))
    server = app.listen(0, '127.0.0.1')
    await new Promise((resolve, reject) => { server.once('listening', resolve); server.once('error', reject) })
    const base = `http://127.0.0.1:${server.address().port}`
    return await withSession({ base, password, expectedUserId: user.id, run: async ({ call }) => {
      const before = Object.fromEntries(remoteKeys.map(key => [key, process.env[key]]))
      const connections = connectionsFactory()
      try {
        // Fail before creating any remote intent if a shared queue or older remote work exists.
        await checkQueue(connections)
        if (await m.ScheduleOutbox.count({ where: { delivery_mode: 'GOOGLE_REMOTE' } })) deny()
        for (const key of remoteKeys) process.env[key] = campaign[key]
        calendarCampaignConfig(process.env)
        const day = new Date(Date.now() + 14 * 86400000).toLocaleDateString('en-CA', { timeZone: 'America/Sao_Paulo' })
        const start = `${day}T10:00:00-03:00`, end = `${day}T11:00:00-03:00`
        const idempotency = randomUUID()
        const http = async (path, method, body, headers = {}) => {
          const response = await call(path, { method, body, headers })
          if (![200, 201].includes(response.status)) deny()
          return response.json()
        }
        const created = await http('/schedule/appointments', 'POST', {
          sectorId: sector.id, clientId, type: 'VISIT', address: { street: `E2E FEATURE 006 ${idempotency}` },
          startsAt: start, endsAt: end, participantIds: [], vehicleIds: [],
        }, { 'Idempotency-Key': `${idempotency}-create` })
        const appointmentId = created.appointment?.id
        if (!uuid.test(appointmentId ?? '')) deny()
        const deliver = async (action, version) => {
          const op = await m.CalendarOperation.findOne({ where: {
            appointment_id: appointmentId, appointment_version: version, action } })
          const out = op && await m.ScheduleOutbox.findOne({ where: { operation_id: op.id } })
          const link = await m.CalendarLink.findByPk(appointmentId)
          if (op?.provider !== 'GOOGLE' || op.delivery_mode !== 'GOOGLE_REMOTE' ||
            op.actor_user_id !== user.id || op.state !== 'PENDING' || out?.status !== 'PENDING' ||
            out.delivery_mode !== 'GOOGLE_REMOTE' || link?.sector_id !== sector.id ||
            link.calendar_id !== campaign.GOOGLE_CALENDAR_ID_VIDRACARIA ||
            op.rendered_payload.calendarId !== link.calendar_id ||
            op.rendered_payload.eventId !== link.google_event_id) deny()
          await checkQueue(connections)
          const controller = new AbortController()
          const running = runCampaign({ env: campaign, sectorId: sector.id,
            operationIds: [op.id], signal: controller.signal })
          let finished = false
          running.then(() => { finished = true }, () => { finished = true })
          try {
            const until = Date.now() + timeoutMs
            while (Date.now() < until) {
              const receipt = await m.ScheduleDeliveryReceipt.findOne({ where: {
                operation_id: op.id, message_event_id: out.message_event_id,
                consumer: 'schedule-google-remote-v1', provider: 'GOOGLE' } })
              if (receipt?.outcome === 'SYNCED') {
                if ((await m.CalendarOperation.findByPk(op.id)).state !== 'SYNCED') deny()
                return { action, operationId: op.id, outcome: receipt.outcome }
              }
              if (finished) deny()
              await new Promise(resolve => setTimeout(resolve, 250))
            }
            deny()
          } finally { controller.abort(); await running }
        }
        const results = [await deliver('CREATE', 1)]
        const patch = await http(`/schedule/appointments/${appointmentId}`, 'PATCH',
          { address: { street: `E2E FEATURE 006 atualizado ${idempotency}` } },
          { 'If-Match': `"schedule-${appointmentId}-1"`, 'Idempotency-Key': `${idempotency}-update` })
        if (Number(patch.appointment?.version) !== 2) deny()
        results.push(await deliver('UPDATE', 2))
        const cancelled = await http(`/schedule/appointments/${appointmentId}/cancel`, 'POST', {},
          { 'If-Match': `"schedule-${appointmentId}-2"`, 'Idempotency-Key': `${idempotency}-delete` })
        if (Number(cancelled.appointment?.version) !== 3) deny()
        results.push(await deliver('DELETE', 3))
        return { appointmentId, results }
      } finally { restore(before); await connections.close() }
    } })
  } finally {
    if (server) await new Promise(resolve => server.close(resolve))
    await database.connection.close()
  }
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  const prompt = question => new Promise(resolve => {
    const rl = readline.createInterface({ input: process.stdin, output: process.stdout })
    rl.question(question, answer => { rl.close(); resolve(answer.trim()) })
  })
  try {
    if (!process.stdin.isTTY || !process.stdout.isTTY || typeof process.stdin.setRawMode !== 'function') deny()
    const env = dotenv.parse(readFileSync(new URL('../.env', import.meta.url)))
    assertFeature006SessionEnvironment(env)
    const authorizationRef = await prompt('Referência da autorização e privacidade verificadas: ')
    campaignEnvironment(env, authorizationRef)
    const clientId = await prompt('UUID de cliente fictício @example.test já cadastrado: ')
    const confirmation = await prompt(`Digite ${CAMPAIGN_CONFIRMATION} para autorizar CREATE/UPDATE/DELETE reais: `)
    if (confirmation !== CAMPAIGN_CONFIRMATION) deny()
    const password = await readHiddenPassword()
    Object.assign(process.env, env)
    const [{ default: database }, { default: app }, { runGoogleCalendarCampaign },
      { createCqrsConnections }] = await Promise.all([
      import('../src/database/index.js'), import('../src/app.js'),
      import('../src/app/services/ScheduleGoogleCalendarCampaignRunner.js'),
      import('../src/config/cqrs.js'),
    ])
    const result = await runInteractiveGoogleCampaign({ env, password, confirmation, clientId,
      authorizationRef, database, app, runCampaign: runGoogleCalendarCampaign,
      connectionsFactory: createCqrsConnections })
    console.log(JSON.stringify({ event: 'feature006.google.campaign.completed', ...result }))
  } catch {
    console.error(JSON.stringify({ event: 'feature006.google.campaign.rejected', code: 'FEATURE006_CAMPAIGN_DENIED' }))
    process.exitCode = 1
  }
}