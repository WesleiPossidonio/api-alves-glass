// Only infrastructure-free suites. Integration suites require their own approved fixture.
import { spawnSync } from 'node:child_process'

const suites = Object.freeze({
  unit: ['yarn', 'test'],
  'budgets-unit': ['yarn', 'test:budgets:unit'],
  'budgets-contract': ['yarn', 'test:budgets:contract'],
  operations: [process.execPath, '--test', 'tests/unit/operations/ack-inflight.test.js', 'tests/unit/operations/bootstrap-minio.test.js', 'tests/unit/operations/budget-pdf-availability.test.js', 'tests/unit/operations/check-compose.test.js', 'tests/unit/operations/launch.test.js', 'tests/unit/operations/lifecycle.test.js', 'tests/unit/operations/publisher-shutdown.test.js', 'tests/unit/operations/release-gate.test.js', 'tests/unit/operations/test-gate.test.js'],
})

export function summarizeTap(text) {
  const match = [...text.matchAll(/^# (tests|pass|fail|skipped|cancelled|todo) (\d+)\s*$/gm)]
  const counts = Object.fromEntries(match.map(([, key, value]) => [key, Number(value)]))
  if (match.length !== 6 || Object.keys(counts).length !== 6 || counts.tests < 1 ||
      counts.pass !== counts.tests || counts.fail !== 0 || counts.skipped !== 0 ||
      counts.cancelled !== 0 || counts.todo !== 0) throw new Error('test_gate_incomplete')
  return counts
}

export function runTestGate(selected, execute = spawnSync) {
  if (!Array.isArray(selected) || !selected.length || selected.some(name => !Object.hasOwn(suites, name))) throw new Error('unknown_test_suite')
  const totals = { tests: 0, pass: 0, fail: 0, skipped: 0, cancelled: 0, todo: 0 }
  for (const name of selected) {
    const [cmd, ...args] = suites[name]
    const env = { PATH: process.env.PATH, HOME: process.env.HOME, NODE_ENV: 'test', TZ: 'UTC' }
    const result = execute(cmd, args, { env, encoding: 'utf8', maxBuffer: 16 * 1024 * 1024, shell: false })
    if (result.status !== 0 || result.signal || result.error) throw new Error(`test_gate_failed:${name}`)
    const counts = summarizeTap(result.stdout)
    for (const key of Object.keys(totals)) totals[key] += counts[key]
    console.log(`${name}: executed=${counts.tests} failed=0 skipped=0`)
  }
  return totals
}

if (process.argv[1]?.endsWith('/test-gate.js')) {
  try { console.log(JSON.stringify(runTestGate(process.argv.slice(2)))) }
  catch (error) { console.error(error.message); process.exitCode = 1 }
}