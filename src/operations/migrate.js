// Manual, one-shot migration runner. Never invoked by API or Compose startup.
import { readFileSync } from 'node:fs'
import { spawn } from 'node:child_process'

export function migrationCommand(mode) {
  if (!['status', 'migrate'].includes(mode)) throw new Error('invalid_migration_command')
  return mode === 'status' ? 'db:migrate:status' : 'db:migrate'
}

if (process.argv[1]?.endsWith('/migrate.js')) {
  try {
    const command = migrationCommand(process.argv[2])
    if (command === 'db:migrate' && process.env.HOMOLOGATION_MIGRATION_APPROVED !== 'yes') throw new Error('migration_approval_required')
    if (process.env.DB_PASSWORD) throw new Error('migration_password_in_environment')
    const password = readFileSync('/run/secrets/migrations_DB_PASSWORD', 'utf8').trimEnd()
    if (!password) throw new Error('migration_password_missing')
    const child = spawn('./node_modules/.bin/sequelize-cli', [command], {
      env: { ...process.env, DB_PASSWORD: password }, stdio: 'inherit',
    })
    child.on('error', () => { console.error('migration runner failed'); process.exitCode = 1 })
    child.on('exit', code => { process.exitCode = code === 0 ? 0 : 1 })
  } catch { console.error('migration runner refused'); process.exitCode = 1 }
}