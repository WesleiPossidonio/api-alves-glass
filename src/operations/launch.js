// PID 1 stays Node. Only allow fixed roles and fixed file names; never put values in Compose metadata.
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { pathToFileURL } from 'node:url'

const roles = {
  api: ['server.js', ['DB_PASSWORD', 'MONGODB_URI', 'MINIO_ACCESS_KEY', 'MINIO_SECRET_KEY', 'SECRET_KAY', 'PIN_LOOKUP_SECRET', 'STOCK_REPORT_CURSOR_SECRET', 'SERVICE_ORDER_CURSOR_SECRET']],
  'inventory-outbox': ['app/services/InventoryOutboxPublisher.js', ['DB_PASSWORD', 'RABBITMQ_URL']],
  'inventory-consumer': ['app/services/InventoryProjectionConsumer.js', ['DB_PASSWORD', 'MONGODB_URI', 'RABBITMQ_URL']],
  'service-orders-outbox': ['app/services/ServiceOrderOutboxPublisher.js', ['DB_PASSWORD', 'RABBITMQ_URL']],
  'service-orders-consumer': ['app/services/ServiceOrderProjectionConsumer.js', ['MONGODB_URI', 'RABBITMQ_URL']],
}

export function loadRole(role, read = readFileSync, env = process.env) {
  if (!Object.hasOwn(roles, role)) throw new Error('invalid_launch_role')
  for (const name of roles[role][1]) {
    if (Object.hasOwn(env, name) && env[name] !== undefined) throw new Error('secret_must_not_be_in_environment')
    const raw = read(`/run/secrets/${role}_${name}`, 'utf8')
    const value = typeof raw === 'string' ? raw.replace(/\r?\n$/, '') : raw
    if (!value) throw new Error('empty_role_secret')
    env[name] = value
  }
  return roles[role][0]
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  try {
    const file = loadRole(process.argv[2])
    // Existing executable guards compare argv[1] with their own filename.
    process.argv[1] = resolve('src', file)
    await import(pathToFileURL(process.argv[1]).href)
  } catch {
    console.error('role launch failed')
    process.exitCode = 1
  }
}