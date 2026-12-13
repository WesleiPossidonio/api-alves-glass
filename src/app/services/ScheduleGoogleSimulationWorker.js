import { createCqrsConnections } from '../../config/cqrs.js'
import Database from '../../database/index.js'
import { ScheduleGooglePublisher, ScheduleGoogleWorker } from './ScheduleGoogleDeliveryService.js'
import { ScheduleGoogleSimulatedAdapter } from './ScheduleGoogleSimulatedAdapter.js'
import { writeFile, unlink } from 'node:fs/promises'

const sleep = (ms, signal) => new Promise(resolve => {
  if (signal?.aborted) return resolve()
  const timer = setTimeout(done, ms)
  function done() { clearTimeout(timer); signal?.removeEventListener('abort', done); resolve() }
  signal?.addEventListener('abort', done, { once: true })
})

export function googleSimulationConfig(env = process.env) {
  if (env.NODE_ENV !== 'test' || env.SCHEDULE_DELIVERY_MODE !== 'google-simulated' ||
    env.SCHEDULE_GOOGLE_SIMULATION_APPROVED !== '1' || env.DB_DATABASE !== 'feature006_test' ||
    env.DB_HOST !== '127.0.0.1' || env.DB_PORT !== '5433' ||
    env.SCHEDULE_GOOGLE_REMOTE_ENABLED === '1') throw new Error('GOOGLE_SIMULATION_REQUIRES_ISOLATED_TEST_APPROVAL')
  const url = new URL(env.RABBITMQ_URL)
  if (url.protocol !== 'amqp:' || url.hostname !== '127.0.0.1' || url.port !== '55672')
    throw new Error('GOOGLE_SIMULATION_REQUIRES_ISOLATED_BROKER')
  return { mode: 'google-simulated', database: env.DB_DATABASE, databaseHost: env.DB_HOST,
    databasePort: env.DB_PORT, rabbitmqUrl: url.href, rabbitmqHeartbeatSeconds: 30,
    rabbitmqConnectionTimeoutMs: 5000 }
}

export async function runGoogleSimulation({ signal, config, logger = console,
  connectionsFactory = () => createCqrsConnections({ config }),
  adapter = new ScheduleGoogleSimulatedAdapter(), intervalMs = 1000,
  healthFile = process.env.SCHEDULE_WORKER_HEALTH_FILE } = {}) {
  if (config?.mode !== 'google-simulated' || config.database !== 'feature006_test' ||
    config.databaseHost !== '127.0.0.1' || config.databasePort !== '5433' ||
    !config.rabbitmqUrl || new URL(config.rabbitmqUrl).hostname !== '127.0.0.1' ||
    new URL(config.rabbitmqUrl).port !== '55672' ||
    adapter?.constructor !== ScheduleGoogleSimulatedAdapter) throw new Error('GOOGLE_REMOTE_DELIVERY_BLOCKED')
  while (!signal?.aborted) {
    const connections = connectionsFactory()
    let worker
    let inFlightPublish
    try {
      worker = new ScheduleGoogleWorker({ connections, adapter, logger })
      const publisher = new ScheduleGooglePublisher({ connections, logger })
      const connection = await connections.getRabbitConnection()
      const closed = new Promise(resolve => connection.once('close', resolve))
      await worker.start()
      logger.info?.(JSON.stringify({ event: 'schedule.google.simulation.ready' }))
      while (!signal?.aborted) {
        inFlightPublish = publisher.publishBatch()
        if (await Promise.race([inFlightPublish.then(() => 'ok'), closed.then(() => 'closed')]) === 'closed') break
        if (healthFile) await writeFile(healthFile, String(Date.now()), { mode: 0o600 })
        if (await Promise.race([sleep(intervalMs, signal).then(() => 'tick'), closed.then(() => 'closed')]) === 'closed') break
      }
    } catch {
      logger.warn?.(JSON.stringify({ event: 'schedule.google.simulation.reconnect', code: 'BROKER_OR_DB_UNAVAILABLE' }))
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
  try { config = googleSimulationConfig() } catch (error) {
    console.error(JSON.stringify({ event: 'schedule.google.simulation.config_error', code: error.message }))
    process.exit(1)
  }
  const controller = new AbortController()
  process.once('SIGINT', () => controller.abort())
  process.once('SIGTERM', () => controller.abort())
  runGoogleSimulation({ config, signal: controller.signal }).then(async () => {
    await Database.connection.close()
  }).catch(() => {
    console.error(JSON.stringify({ event: 'schedule.google.simulation.fatal', code: 'UNEXPECTED_FAILURE' }))
    process.exitCode = 1
  })
}