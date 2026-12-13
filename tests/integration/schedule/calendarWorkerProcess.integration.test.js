import test from 'node:test'
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'

test('independent local worker entrypoint starts and drains SIGTERM without Google', {
  skip: process.env.RUN_POSTGRES_SCHEDULE_DELIVERY !== '1',
}, async () => {
  assert.equal(process.env.DB_DATABASE, 'feature006_test')
  assert.equal(process.env.DB_PORT, '5433')
  const worker = spawn(process.execPath, ['src/app/services/ScheduleCalendarWorker.js'], {
    cwd: new URL('../../../', import.meta.url), env: { ...process.env, SCHEDULE_DELIVERY_MODE: 'local' },
    stdio: ['ignore', 'pipe', 'pipe'],
  })
  let output = ''
  let ready
  const started = new Promise((resolve, reject) => {
    ready = resolve
    worker.once('error', reject)
    worker.stdout.on('data', chunk => {
      output += chunk
      if (output.includes('schedule.worker.ready')) ready()
    })
    worker.stderr.on('data', chunk => { output += chunk })
  })
  const exited = new Promise(resolve => worker.once('exit', (code, signal) => resolve({ code, signal })))
  try {
    await Promise.race([started, new Promise((_, reject) => setTimeout(() => reject(new Error(output || 'worker did not start')), 8000))])
    worker.kill('SIGTERM')
    assert.deepEqual(await Promise.race([exited, new Promise((_, reject) => setTimeout(() => reject(new Error('worker did not stop')), 8000))]),
      { code: 0, signal: null })
  } finally { if (worker.exitCode === null) worker.kill('SIGKILL') }
})