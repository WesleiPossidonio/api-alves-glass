import assert from 'node:assert/strict'
import test from 'node:test'
import { spawnSync } from 'node:child_process'
import { copyFileSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

test('Feature 006 runner honors TAP pass/fail/skip and child exit status', () => {
  const root = mkdtempSync(join(tmpdir(), 'feature006-suite-runner-'))
  try {
    for (const directory of ['scripts', 'tests/unit/schedule', 'tests/contract/schedule', 'tests/integration/schedule']) {
      mkdirSync(join(root, directory), { recursive: true })
    }
    writeFileSync(join(root, 'package.json'), '{"type":"module"}')
    copyFileSync(new URL('../../../scripts/feature006-test-suite.js', import.meta.url),
      join(root, 'scripts/feature006-test-suite.js'))
    const fixture = join(root, 'tests/unit/schedule/fixture.test.js')
    const env = Object.fromEntries(Object.entries(process.env).filter(([key]) =>
      !key.startsWith('NODE_TEST_') && key !== 'NODE_OPTIONS'))
    const run = () => spawnSync(process.execPath, [join(root, 'scripts/feature006-test-suite.js'), 'unit'], {
      cwd: root, encoding: 'utf8', env, timeout: 15000,
    })

    writeFileSync(fixture, "import test from 'node:test'; test('success', () => {})\n")
    const success = run()
    assert.equal(success.error, undefined)
    assert.match(success.stdout, /^# pass 1$/m, success.stderr)
    assert.equal(success.status, 0, success.stderr)

    writeFileSync(fixture, "import test from 'node:test'; test('unexpected skip', { skip: true }, () => {})\n")
    const skipped = run()
    assert.match(skipped.stdout, /^# skipped 1$/m)
    assert.notEqual(skipped.status, 0)

    writeFileSync(fixture, "import test from 'node:test'; test('failure', () => { throw Error('failure') })\n")
    const failed = run()
    assert.match(failed.stdout, /^# fail 1$/m)
    assert.notEqual(failed.status, 0)
  } finally { rmSync(root, { recursive: true, force: true }) }
})