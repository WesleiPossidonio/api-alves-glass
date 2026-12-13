import { readdirSync } from 'node:fs'
import { spawnSync } from 'node:child_process'

const mode = process.argv[2]
const root = new URL('../', import.meta.url)
const files = directory => readdirSync(new URL(directory, root)).filter(name => name.endsWith('.test.js'))
  .sort().map(name => `${directory}${name}`)
const unit = files('tests/unit/schedule/')
const contracts = files('tests/contract/schedule/')
const postgres = files('tests/integration/schedule/').filter(name => name.endsWith('.postgres.test.js'))
const broker = files('tests/integration/schedule/').filter(name => name.endsWith('.integration.test.js'))
const choices = {
  unit,
  contract: contracts.filter(name => name.endsWith('/calendarEnvironment.test.js')),
  postgres: [...contracts.filter(name => !name.endsWith('/calendarEnvironment.test.js')),
    ...postgres.filter(name => !/googleRemoteDelete|feature006BootstrapE2E/.test(name))],
  broker: broker.filter(name => /calendarDelivery|calendarScopedDelivery/.test(name)),
  google: broker.filter(name => name.endsWith('/calendarDelivery.integration.test.js')),
}
if (!Object.hasOwn(choices, mode)) throw new Error('FEATURE006_UNKNOWN_TEST_SUITE')
if (process.argv.includes('--list')) {
  console.log(JSON.stringify({ mode, discovered: { unit, contracts, postgres, broker }, selected: choices[mode] }, null, 2))
} else {
  if (['postgres', 'broker', 'google'].includes(mode)) {
    if (process.env.FEATURE006_ISOLATED_TEST_APPROVED !== '1' || process.env.NODE_ENV !== 'test' ||
      process.env.DB_HOST !== '127.0.0.1' || process.env.DB_PORT !== '5433' ||
      process.env.DB_DATABASE !== 'feature006_test' || !process.env.DB_USERNAME || !process.env.DB_PASSWORD)
      throw new Error('FEATURE006_ISOLATED_POSTGRES_GATE_CLOSED')
    if (mode !== 'postgres' && (new URL(process.env.RABBITMQ_URL ?? 'http://invalid').host !== '127.0.0.1:55672' ||
      process.env.RUN_POSTGRES_SCHEDULE_DELIVERY !== '1'))
      throw new Error('FEATURE006_ISOLATED_BROKER_GATE_CLOSED')
    if (mode === 'postgres' && (process.env.RUN_POSTGRES_SCHEDULE_INTEGRATION !== '1' ||
      process.env.RUN_POSTGRES_SCHEDULE_DELIVERY !== '1' ||
      process.env.SCHEDULE_DELIVERY_MODE !== 'local' || process.env.SCHEDULE_GOOGLE_REMOTE_ENABLED !== '0' ||
      process.env.SCHEDULE_GOOGLE_PREPARE_FUTURE !== '0' || process.env.SCHEDULE_PREVIEW_TTL_SECONDS !== '900'))
      throw new Error('FEATURE006_POSTGRES_FLAGS_REQUIRED')
    if (mode === 'broker' && (process.env.SCHEDULE_DELIVERY_MODE !== 'local' ||
      process.env.SCHEDULE_GOOGLE_REMOTE_ENABLED !== '0')) throw new Error('FEATURE006_LOCAL_FLAGS_REQUIRED')
    if (mode === 'google' && (process.env.SCHEDULE_DELIVERY_MODE !== 'google-remote' ||
      process.env.SCHEDULE_GOOGLE_REMOTE_ENABLED !== '1' || process.env.SCHEDULE_GOOGLE_REMOTE_APPROVED !== '1' ||
      process.env.SCHEDULE_GOOGLE_CAMPAIGN_APPROVED !== '0' ||
      process.env.SCHEDULE_GOOGLE_SIMULATION_APPROVED !== '0')) throw new Error('FEATURE006_FAKE_GOOGLE_FLAGS_REQUIRED')
  }
  const args = ['--test', '--test-concurrency=1']
  if (mode === 'broker') args.push('--test-name-pattern=T043 scoped recovery|isolated broker:')
  if (mode === 'google') args.push('--test-name-pattern=T043 GOOGLE_REMOTE fake')
  args.push(...choices[mode])
  const result = spawnSync(process.execPath, args, { cwd: root, env: process.env, encoding: 'utf8',
    maxBuffer: 8 * 1024 * 1024 })
  if (result.error) throw result.error
  if (result.stdout) process.stdout.write(result.stdout)
  if (result.stderr) process.stderr.write(result.stderr)
  const count = name => Number(result.stdout?.match(new RegExp(`^# ${name} (\\d+)$`, 'm'))?.[1] ?? -1)
  const filtered = mode === 'broker' ? 2 : mode === 'google' ? 2 : 0
  if (filtered) console.log(`FEATURE006_FILTERED_OLD_TESTS=${filtered}; excluded shared/global publishers, not approvals`)
  const expected = { contract: 1, broker: 2, google: 1 }
  process.exitCode = result.status === 0 && count('fail') === 0 && count('skipped') === 0 &&
    count('pass') > 0 && (expected[mode] === undefined || count('pass') === expected[mode]) ? 0 : 1
}