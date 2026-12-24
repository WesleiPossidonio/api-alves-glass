import test from 'node:test'
import assert from 'node:assert/strict'
import { registerHooks } from 'node:module'

// Only intercept imports made by these two publishers; load their real code and lifecycle.
const mockDependencies = new Map([
  ['InventoryOutboxDeliveryRepository.js', 'export default {}'],
  ['ServiceOrderOutbox.js', 'export default {}'],
  ['/config/cqrs.js', 'export const cqrsConnections = {}; export const createCqrsConnections = () => ({})'],
  ['/database/index.js', 'export default {}'],
  ['sequelize', 'export const Op = {}'],
  ['serviceOrderMessagingTopology.js', 'export const SERVICE_ORDER_EXCHANGE = "fixture"; export const ensureServiceOrderTopology = async () => {}; export const publishServiceOrderConfirmed = async () => {}'],
])
registerHooks({ resolve(specifier, context, nextResolve) {
  if (context.parentURL && /\/(InventoryOutboxPublisher|ServiceOrderOutboxPublisher)\.js$/.test(context.parentURL)) {
    for (const [suffix, source] of mockDependencies) {
      if (specifier.endsWith(suffix)) return { url: `data:text/javascript,${encodeURIComponent(source)}`, shortCircuit: true }
    }
  }
  return nextResolve(specifier, context)
} })

async function loadPublisher(file, exportName) {
  return (await import(new URL(`../../../src/app/services/${file}`, import.meta.url)))[exportName]
}

const cases = [
  ['inventory', 'InventoryOutboxPublisher.js', 'InventoryOutboxPublisher'],
  ['service orders', 'ServiceOrderOutboxPublisher.js', 'ServiceOrderOutboxPublisher'],
]

for (const [name, file, exportName] of cases) {
  test(`${name}: failed cycle handled by loop must not fail shutdown`, async () => {
    const Publisher = await loadPublisher(file, exportName)
    const calls = []
    const publisher = new Publisher({ database: {}, repository: {}, logger: { error() {} }, connections: {
      close: async () => calls.push('connections closed'),
    } })
    let cycleStarted
    const started = new Promise(resolve => { cycleStarted = resolve })
    publisher.publishBatch = async () => { cycleStarted(); throw new Error('fixture missing table') }
    const controller = new AbortController()
    const running = publisher.start({ intervalMs: 10000, signal: controller.signal })
    await started
    controller.abort()
    await assert.doesNotReject(publisher.stop())
    await running
    assert.deepEqual(calls, ['connections closed'])
  })

  test(`${name}: shutdown waits for active batch before closing connection`, async () => {
    const Publisher = await loadPublisher(file, exportName)
    const calls = []
    const publisher = new Publisher({ database: {}, repository: {}, connections: {
      close: async () => calls.push('connections closed'),
    } })
    let resolveBatch
    const batch = new Promise(resolve => { resolveBatch = resolve })
    let started
    const entered = new Promise(resolve => { started = resolve })
    publisher.publishBatch = () => { calls.push('batch started'); started(); return batch.then(() => { calls.push('batch finished') }) }
    const controller = new AbortController()
    const running = publisher.start({ intervalMs: 10000, signal: controller.signal })
    await entered
    controller.abort()
    const stopping = publisher.stop()
    await Promise.resolve()
    assert.deepEqual(calls, ['batch started'])
    resolveBatch()
    await stopping
    await running
    assert.deepEqual(calls, ['batch started', 'batch finished', 'connections closed'])
  })

  test(`${name}: failed in-flight batch settles before resources close`, async () => {
    const Publisher = await loadPublisher(file, exportName)
    const calls = []
    const publisher = new Publisher({ database: {}, repository: {}, logger: { error() {} }, connections: {
      close: async () => calls.push('connections closed'),
    } })
    let rejectBatch
    let entered
    const pending = new Promise((_, reject) => { rejectBatch = reject })
    const started = new Promise(resolve => { entered = resolve })
    publisher.publishBatch = () => { entered(); return pending }
    const controller = new AbortController()
    const running = publisher.start({ intervalMs: 10000, signal: controller.signal })
    await started
    controller.abort()
    const stopping = publisher.stop()
    await Promise.resolve()
    assert.deepEqual(calls, [])
    rejectBatch(new Error('fixture batch rejected'))
    await assert.doesNotReject(stopping)
    await running
    assert.deepEqual(calls, ['connections closed'])
  })

  test(`${name}: shutdown after a failed cycle waits for the next batch`, async () => {
    const Publisher = await loadPublisher(file, exportName)
    const calls = []
    const publisher = new Publisher({ database: {}, repository: {}, logger: { error() {} }, connections: {
      close: async () => calls.push('connections closed'),
    } })
    let finishBatch
    const batch = new Promise(resolve => { finishBatch = resolve })
    let secondStarted
    const entered = new Promise(resolve => { secondStarted = resolve })
    publisher.publishBatch = () => {
      if (!calls.length) { calls.push('first failed'); return Promise.reject(new Error('fixture cycle failure')) }
      calls.push('second started')
      secondStarted()
      return batch.then(() => calls.push('second finished'))
    }
    const controller = new AbortController()
    const running = publisher.start({ intervalMs: 0, signal: controller.signal })
    await entered
    controller.abort()
    const stopping = publisher.stop()
    await Promise.resolve()
    assert.deepEqual(calls, ['first failed', 'second started'])
    finishBatch()
    await stopping
    await running
    assert.deepEqual(calls, ['first failed', 'second started', 'second finished', 'connections closed'])
  })

  test(`${name}: connection close failure is not disguised as a handled cycle failure`, async () => {
    const Publisher = await loadPublisher(file, exportName)
    const publisher = new Publisher({ database: {}, repository: {}, connections: {
      close: async () => { throw new Error('fixture close failure') },
    } })
    await assert.rejects(publisher.stop(), /fixture close failure/)
  })
}