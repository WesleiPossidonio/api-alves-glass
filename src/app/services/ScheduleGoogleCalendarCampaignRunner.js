import Database from '../../database/index.js'
import { QueryTypes } from 'sequelize'
import { createCqrsConnections } from '../../config/cqrs.js'
import { calendarCampaignConfig, createCampaignCalendarAdapter, assertCampaignSectorMapping } from './ScheduleGoogleCalendarCampaign.js'
import { ScheduleGoogleRemotePublisher, ScheduleGoogleRemoteWorker } from './ScheduleGoogleRemoteDeliveryService.js'

const sleep = (ms, signal) => new Promise(resolve => {
  if (signal?.aborted) return resolve()
  const timer = setTimeout(done, ms)
  function done() { clearTimeout(timer); signal?.removeEventListener('abort', done); resolve() }
  signal?.addEventListener('abort', done, { once: true })
})

// Explicit import only; never invoked by the API, default Compose or a package script.
export async function runGoogleCalendarCampaign({ env = process.env, sectorId, operationIds, signal,
  connectionsFactory = () => createCqrsConnections(), logger = console,
  oauthFactory, calendarFactory, tokenInfo, intervalMs = 1000 } = {}) {
  const config = calendarCampaignConfig(env)
  if (!sectorId || !/^[0-9a-f-]{36}$/i.test(sectorId)) throw new Error('GOOGLE_CALENDAR_CAMPAIGN_SECTOR_REQUIRED')
  if (!Array.isArray(operationIds) || operationIds.length === 0 || operationIds.length > 3 ||
    new Set(operationIds).size !== operationIds.length ||
    operationIds.some(id => typeof id !== 'string' || !/^[0-9a-f-]{36}$/i.test(id)))
    throw new Error('GOOGLE_CALENDAR_CAMPAIGN_OPERATIONS_REQUIRED')
  const mapping = await Database.models.ScheduleSectorCalendarMapping.findByPk(sectorId)
  assertCampaignSectorMapping(mapping, sectorId, config)
  // Do not allow this campaign runner to dispatch another sector's existing intents.
  const other = await Database.connection.query(`SELECT 1 FROM schedule_outbox o
    JOIN schedule_calendar_operations op ON op.id=o.operation_id
    JOIN schedule_calendar_links l ON l.appointment_id=op.appointment_id
    WHERE op.id IN (:operationIds) AND (o.delivery_mode<>'GOOGLE_REMOTE' OR
      l.sector_id <> :sectorId OR l.calendar_id <> :calendarId) LIMIT 1`, {
    replacements: { sectorId, calendarId: config.calendarId, operationIds },
    type: QueryTypes.SELECT,
  })
  if (other.length) throw new Error('GOOGLE_CALENDAR_CAMPAIGN_OTHER_SECTOR_PENDING')
  const found = await Database.models.CalendarOperation.count({ where: { id: operationIds,
    delivery_mode: 'GOOGLE_REMOTE' } })
  if (found !== operationIds.length) throw new Error('GOOGLE_CALENDAR_CAMPAIGN_OPERATIONS_REQUIRED')
  const adapter = await createCampaignCalendarAdapter(config, { env, oauthFactory, calendarFactory, tokenInfo })
  while (!signal?.aborted) {
    const connections = connectionsFactory()
    let worker, publishing
    try {
      worker = new ScheduleGoogleRemoteWorker({ config, env, adapter, connections,
        campaignSectorId: sectorId, campaignOperationIds: operationIds })
      const publisher = new ScheduleGoogleRemotePublisher({ config, env, adapter, connections,
        campaignSectorId: sectorId, campaignOperationIds: operationIds })
      const broker = await connections.getRabbitConnection()
      const closed = new Promise(resolve => broker.once('close', resolve))
      await worker.start()
      const consumerClosed = new Promise(resolve => worker.channel.once('close', resolve))
      logger.info?.(JSON.stringify({ event: 'schedule.google.calendar.campaign.ready', sectorId }))
      while (!signal?.aborted) {
        publishing = publisher.publishBatch()
        if (await Promise.race([publishing.then(() => 'ok'), closed.then(() => 'closed'),
          consumerClosed.then(() => 'closed')]) === 'closed') break
        if (await Promise.race([sleep(intervalMs, signal).then(() => 'tick'), closed.then(() => 'closed'),
          consumerClosed.then(() => 'closed')]) === 'closed') break
      }
    } catch {
      logger.warn?.(JSON.stringify({ event: 'schedule.google.calendar.campaign.reconnect', code: 'BROKER_OR_DB_UNAVAILABLE' }))
    } finally {
      await worker?.stop()
      await publishing?.catch(() => {})
      await connections.close()
    }
    if (!signal?.aborted) await sleep(1000, signal)
  }
}