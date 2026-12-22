import test from 'node:test'
import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { supervise, waitForStop, pauseUntilNextCycle, stopConsumerChannel } from '../../../src/operations/lifecycle.js'
import { checkRole } from '../../../src/operations/probe.js'

test('signal cancels an active role, awaits stop once and removes listeners without exit()', async () => {
  const processRef = Object.assign(new EventEmitter(), { exitCode: undefined })
  const calls = []
  const role = supervise({ processRef, name: 'fixture', logger: { error: () => assert.fail('unexpected error') },
    start: async signal => { calls.push('start'); await waitForStop(signal); calls.push('cancelled') },
    stop: async () => { calls.push('stop') },
  })
  processRef.emit('SIGTERM')
  processRef.emit('SIGINT')
  await role.running
  assert.deepEqual(calls, ['start', 'stop', 'cancelled'])
  assert.equal(processRef.exitCode, undefined)
  assert.equal(processRef.listenerCount('SIGTERM'), 0)
})

test('failed startup closes resources and signals failure to supervisor', async () => {
  const processRef = Object.assign(new EventEmitter(), { exitCode: undefined })
  let closed = 0
  const role = supervise({ processRef, name: 'fixture', logger: { error() {} },
    start: async () => { throw new Error('startup') }, stop: async () => { closed++ },
  })
  await role.running
  assert.equal(processRef.exitCode, 1)
  assert.equal(closed, 1)
})

test('broker channel closure ends the wait, but signal cancels it normally', async () => {
  const channel = new EventEmitter()
  const controller = new AbortController()
  const pending = waitForStop(controller.signal, channel)
  channel.emit('close')
  await assert.rejects(pending, /supervised resource closed/)
  assert.equal(channel.listenerCount('close'), 0)
  const pendingStop = waitForStop(controller.signal, channel)
  controller.abort()
  await pendingStop
})

test('publisher cycle timer remains referenced and releases abort listener on tick', async () => {
  const controller = new AbortController()
  const pending = pauseUntilNextCycle(1, controller.signal)
  await pending
  assert.equal(controller.signal.aborted, false)
  const cancelled = pauseUntilNextCycle(1000, controller.signal)
  controller.abort()
  await cancelled
})

test('role readiness checks only its dependencies and propagates failures; live is not ready', async () => {
  const calls = []
  const checks = Object.fromEntries(['http', 'postgres', 'mongo', 'rabbit', 'minio'].map(name => [name, async () => { calls.push(name) }]))
  await checkRole('service-orders-outbox', 'live', checks, () => calls.push('pid'))
  assert.deepEqual(calls, ['pid'])
  await checkRole('inventory-consumer', 'ready', checks, () => calls.push('pid'))
  assert.deepEqual(calls, ['pid', 'pid', 'rabbit', 'mongo', 'postgres'])
  await assert.rejects(checkRole('invalid', 'ready', checks, () => {}), /invalid_probe/)
  await assert.rejects(checkRole('api', 'ready', { ...checks, postgres: async () => { throw new Error('down') } }, () => {}), /down/)
})

test('already closed broker channel skips cancel/close but drains delivery and connections', async () => {
  const calls = []
  let finish
  const pending = new Promise(resolve => { finish = resolve })
  const stopping = stopConsumerChannel({
    channel: { cancel: () => assert.fail('cancel closed channel'), close: () => assert.fail('close closed channel') },
    consumerTag: 'consumer', channelState: { closed: true }, inFlight: new Set([pending]),
    connections: { close: async () => { calls.push('connections') } },
  })
  await Promise.resolve()
  assert.deepEqual(calls, [])
  finish()
  await stopping
  assert.deepEqual(calls, ['connections'])
})

test('real cancellation/closing errors propagate while still closing connections', async () => {
  const failure = new Error('cancel failed')
  const calls = []
  await assert.rejects(stopConsumerChannel({
    channel: { cancel: async () => { throw failure }, close: async () => { calls.push('channel') } },
    consumerTag: 'consumer', channelState: { closed: false }, inFlight: new Set(),
    connections: { close: async () => { calls.push('connections') } },
  }), error => error === failure)
  assert.deepEqual(calls, ['channel', 'connections'])
  const closeFailure = new Error('close failed')
  await assert.rejects(stopConsumerChannel({
    channel: { close: async () => { throw closeFailure } }, channelState: { closed: false }, inFlight: new Set(),
    connections: { close: async () => { calls.push('after failure') } },
  }), error => error === closeFailure)
  assert.equal(calls.at(-1), 'after failure')
})

test('broker close during cancellation suppresses only its stale cancel error', async () => {
  const channelState = { closed: false }
  const calls = []
  await stopConsumerChannel({
    channel: {
      cancel: async () => { channelState.closed = true; throw new Error('already closed') },
      close: async () => assert.fail('must not close a closed channel'),
    },
    consumerTag: 'consumer', channelState, inFlight: new Set(),
    connections: { close: async () => { calls.push('connections') } },
  })
  assert.deepEqual(calls, ['connections'])
})