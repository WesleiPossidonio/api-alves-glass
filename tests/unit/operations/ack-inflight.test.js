import test from 'node:test'
import assert from 'node:assert/strict'
import { ServiceOrderProjectionConsumer } from '../../../src/app/services/ServiceOrderProjectionConsumer.js'

test('service-order delivery stays unacknowledged until projection settles', async () => {
  let release
  const gate = new Promise(resolve => { release = resolve })
  const calls = []
  const consumer = new ServiceOrderProjectionConsumer({
    connections: {},
    projection: { apply: async () => { calls.push('processing'); await gate; calls.push('committed'); return { status: 'APPLIED' } } },
  })
  const channel = { ack: () => calls.push('ack') }
  const message = { content: Buffer.from(JSON.stringify({ schemaVersion: 1 })), properties: { headers: {} } }
  const operation = consumer.handle(channel, message)
  await Promise.resolve()
  assert.deepEqual(calls, ['processing'], 'delivery remains in flight; no early ACK')
  release()
  await operation
  assert.deepEqual(calls, ['processing', 'committed', 'ack'])
})

test('service-order retry acknowledges only after broker confirms replacement', async () => {
  let release
  const confirmed = new Promise(resolve => { release = resolve })
  const calls = []
  const consumer = new ServiceOrderProjectionConsumer({
    connections: {},
    projection: { apply: async () => { throw new Error('temporary fixture failure') } },
  })
  consumer.publishConfirmed = async () => { calls.push('retry pending'); await confirmed; calls.push('retry confirmed') }
  const operation = consumer.handle({ ack: () => calls.push('ack') }, { content: Buffer.from('{}'), properties: { headers: {} } })
  await new Promise(resolve => setImmediate(resolve))
  assert.deepEqual(calls, ['retry pending'])
  release()
  await operation
  assert.deepEqual(calls, ['retry pending', 'retry confirmed', 'ack'])
})