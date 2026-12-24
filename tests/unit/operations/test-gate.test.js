import test from 'node:test'
import assert from 'node:assert/strict'
import { runTestGate, summarizeTap } from '../../../src/operations/test-gate.js'

const tap = (tests, pass, skipped = 0) => `# tests ${tests}\n# pass ${pass}\n# fail 0\n# cancelled 0\n# skipped ${skipped}\n# todo 0\n`
test('test gate fails closed on skipped, empty and missing TAP summaries', () => {
  assert.deepEqual(summarizeTap(tap(2, 2)), { tests: 2, pass: 2, fail: 0, cancelled: 0, skipped: 0, todo: 0 })
  for (const text of [tap(2, 1, 1), tap(0, 0), '# tests 2\n# pass 2\n']) assert.throws(() => summarizeTap(text))
  assert.throws(() => runTestGate(['unknown']))
  assert.throws(() => runTestGate(['unit'], () => ({ status: 0, stdout: tap(1, 0, 1) })))
  assert.throws(() => runTestGate(['unit'], () => ({ status: 1, stdout: tap(1, 1) })))
})