import { createCqrsConnections } from '../../config/cqrs.js'
import { ScheduleGoogleRemotePublisher, ScheduleGoogleRemoteWorker, remoteTestConfig,
  assertRemoteTestGate } from './ScheduleGoogleRemoteDeliveryService.js'

const sleep = (ms, signal) => new Promise(resolve => {
  if (signal?.aborted) return resolve()
  const timer = setTimeout(done, ms)
  function done() { clearTimeout(timer); signal?.removeEventListener('abort', done); resolve() }
  signal?.addEventListener('abort', done, { once: true })
})

// No CLI entry point: a fake calendar client must be explicitly injected by the test harness.
// Never imports credentials or calls fromApplicationCredentials.
export async function runGoogleRemoteTest({ env = process.env, adapter, signal, intervalMs = 1000,
  connectionsFactory = () => createCqrsConnections(), logger = console } = {}) {
  const config = remoteTestConfig(env)
  assertRemoteTestGate(config, adapter, env)
  while (!signal?.aborted) {
    const connections = connectionsFactory()
    let worker
    let publishing
    try {
      worker = new ScheduleGoogleRemoteWorker({ config, env, adapter, connections })
      const publisher = new ScheduleGoogleRemotePublisher({ config, env, adapter, connections })
      const broker = await connections.getRabbitConnection()
      const closed = new Promise(resolve => broker.once('close', resolve))
      await worker.start()
      const consumerClosed = new Promise(resolve => worker.channel.once('close', resolve))
      logger.info?.(JSON.stringify({ event: 'schedule.google.remote.test.ready' }))
      while (!signal?.aborted) {
        publishing = publisher.publishBatch()
        if (await Promise.race([publishing.then(() => 'ok'), closed.then(() => 'closed'),
          consumerClosed.then(() => 'closed')]) === 'closed') break
        if (await Promise.race([sleep(intervalMs, signal).then(() => 'tick'), closed.then(() => 'closed'),
          consumerClosed.then(() => 'closed')]) === 'closed') break
      }
    } catch {
      logger.warn?.(JSON.stringify({ event: 'schedule.google.remote.test.reconnect', code: 'BROKER_OR_DB_UNAVAILABLE' }))
    } finally {
      await worker?.stop()
      await publishing?.catch(() => {})
      await connections.close()
    }
    if (!signal?.aborted) await sleep(1000, signal)
  }
}