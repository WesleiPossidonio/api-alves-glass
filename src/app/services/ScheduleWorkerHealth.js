import { readFile } from 'node:fs/promises'

export async function scheduleWorkerHealthy(path, now = Date.now()) {
  try {
    const last = Number(await readFile(path, 'utf8'))
    return Number.isSafeInteger(last) && last <= now && now - last < 10000
  } catch { return false }
}

if (process.argv[1] && import.meta.url === new URL(`file://${process.argv[1]}`).href) {
  process.exitCode = await scheduleWorkerHealthy(process.env.SCHEDULE_WORKER_HEALTH_FILE) ? 0 : 1
}