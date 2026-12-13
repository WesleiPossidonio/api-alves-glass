import { createCqrsConnections } from '../../config/cqrs.js'
import Database from '../../database/index.js'
import { ScheduleCalendarPublisher, ScheduleCalendarWorker } from './ScheduleCalendarDeliveryService.js'
import { ScheduleLocalCalendarAdapter } from './ScheduleLocalCalendarAdapter.js'
import { writeFile, unlink } from 'node:fs/promises'

const sleep = (ms, signal) => new Promise(resolve => {
  if (signal?.aborted) return resolve()
  const timer = setTimeout(done, ms)
  function done() { clearTimeout(timer); signal?.removeEventListener('abort', done); resolve() }
  signal?.addEventListener('abort', done, { once: true })
})

export function scheduleWorkerConfig(env = process.env) {
  if (env.NODE_ENV === 'production' || env.SCHEDULE_DELIVERY_MODE !== 'local')
    throw new Error('Schedule worker requires explicit non-production local mode; Google disabled')
  const url = new URL(env.RABBITMQ_URL)
  if (!['amqp:', 'amqps:'].includes(url.protocol)) throw new Error('RABBITMQ_URL must be amqp(s)')
  return { mode: 'local', rabbitmqUrl: url.href, rabbitmqHeartbeatSeconds: 30, rabbitmqConnectionTimeoutMs: 5000 }
}

export function selectScheduleAdapter(config) {
  if (config.mode === 'local') return new ScheduleLocalCalendarAdapter()
  if (config.mode !== 'google') throw new Error('SCHEDULE_DELIVERY_MODE_INVALID')
  // No existing operation has a sector-mapped Google calendar: links are local:<sector>.
  // A real Google worker must not consume the local queue or relabel its receipts as remote.
  if (config.googleEnabled !== true || config.googleApproved !== true)
    throw new Error('GOOGLE_DELIVERY_NOT_AUTHORIZED')
  throw new Error('GOOGLE_LINK_ROUTING_NOT_CONFIGURED')
}

export async function runScheduleWorker({ signal, logger = console, config = scheduleWorkerConfig(),
  connectionsFactory = () => createCqrsConnections({ config }), adapter = selectScheduleAdapter(config),
  intervalMs = 1000, healthFile = process.env.SCHEDULE_WORKER_HEALTH_FILE } = {}) {
  while (!signal?.aborted) {
    const connections = connectionsFactory()
    let worker
    let closed
    let inFlightPublish
    try {
      const publisher = new ScheduleCalendarPublisher({ connections, logger })
      worker = new ScheduleCalendarWorker({ connections, adapter, logger })
      const connection = await connections.getRabbitConnection()
      closed = new Promise(resolve => connection.once('close', resolve))
      await worker.start()
      logger.info?.(JSON.stringify({ event: 'schedule.worker.ready' }))
      while (!signal?.aborted) {
        // Check connection health before claiming. A new connection is created after any close.
        inFlightPublish = publisher.publishBatch()
        const outcome = await Promise.race([inFlightPublish.then(() => 'ok'), closed.then(() => 'closed')])
        if (outcome === 'closed') break
        if (healthFile) await writeFile(healthFile, String(Date.now()), { mode: 0o600 })
        if (await Promise.race([sleep(intervalMs, signal).then(() => 'tick'), closed.then(() => 'closed')]) === 'closed') break
      }
    } catch (error) {
      logger.warn?.(JSON.stringify({ event: 'schedule.worker.reconnect', code: 'BROKER_OR_DB_UNAVAILABLE' }))
    } finally {
      if (healthFile) await unlink(healthFile).catch(() => {})
      await worker?.stop()
      await inFlightPublish?.catch(() => {})
      await connections.close()
    }
    if (!signal?.aborted) await sleep(1000, signal)
  }
}

if (process.argv[1] && import.meta.url === new URL(`file://${process.argv[1]}`).href) {
  let config
  try { config = scheduleWorkerConfig() } catch (error) {
    console.error(JSON.stringify({ event: 'schedule.worker.config_error', code: error.message }))
    process.exit(1)
  }
  const controller = new AbortController()
  process.once('SIGINT', () => controller.abort())
  process.once('SIGTERM', () => controller.abort())
  runScheduleWorker({ config, signal: controller.signal }).then(async () => {
    await Database.connection.close()
  }).catch(error => {
    console.error(JSON.stringify({ event: 'schedule.worker.fatal', code: 'UNEXPECTED_FAILURE' }))
    process.exitCode = 1
  })
}