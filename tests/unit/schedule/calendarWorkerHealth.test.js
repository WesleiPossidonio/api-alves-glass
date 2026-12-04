import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, writeFile, rm } from 'node:fs/promises'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { scheduleWorkerHealthy } from '../../../src/app/services/ScheduleWorkerHealth.js'

test('healthcheck rejects absent/stale/corrupt cycle and accepts recent completed cycle', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'feature006-health-'))
  const path = join(dir, 'health')
  try {
    assert.equal(await scheduleWorkerHealthy(path), false)
    await writeFile(path, 'invalid')
    assert.equal(await scheduleWorkerHealthy(path), false)
    await writeFile(path, '1000')
    assert.equal(await scheduleWorkerHealthy(path, 20000), false)
    await writeFile(path, '19500')
    assert.equal(await scheduleWorkerHealthy(path, 20000), true)
  } finally { await rm(dir, { recursive: true }) }
})