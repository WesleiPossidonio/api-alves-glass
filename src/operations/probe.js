// Run inside the container. Dependency readiness is not a claim of CQRS progress.
const roles = {
  api: ['http', 'postgres', 'mongo', 'minio'],
  'inventory-outbox': ['postgres', 'rabbit'],
  'inventory-consumer': ['rabbit', 'mongo', 'postgres'],
  'service-orders-outbox': ['postgres', 'rabbit'],
  'service-orders-consumer': ['rabbit', 'mongo'],
}

export async function checkRole(role, mode, checks, isAlive = () => process.kill(1, 0)) {
  if (!Object.hasOwn(roles, role) || !['live', 'ready'].includes(mode)) throw new Error('invalid_probe_role_or_mode')
  // PID 1 is the Node entrypoint only when started with the documented exec-array.
  isAlive()
  if (mode === 'ready') for (const dependency of roles[role]) {
    if (!checks[dependency]) throw new Error('missing_probe_dependency')
    await checks[dependency]()
  }
}

async function main() {
  const [role, mode] = process.argv.slice(2)
  if (mode === 'ready') {
    const { loadRole } = await import('./launch.js')
    loadRole(role)
  }
  const checks = {
    async http() {
      const { request } = await import('node:http')
      await new Promise((resolve, reject) => {
        const requestRef = request({ host: '127.0.0.1', port: 3000, path: '/health/live', method: 'GET', timeout: 3000 }, response => {
          response.resume()
          response.once('end', () => response.statusCode === 200 ? resolve() : reject(new Error('api_http_unhealthy')))
        })
        requestRef.once('timeout', () => { requestRef.destroy(); reject(new Error('api_http_timeout')) })
        requestRef.once('error', reject)
        requestRef.end()
      })
    },
    async postgres() {
      const { Client } = await import('pg')
      const client = new Client({ host: process.env.DB_HOST, port: process.env.DB_PORT || 5432,
        user: process.env.DB_USERNAME, password: process.env.DB_PASSWORD, database: process.env.DB_DATABASE,
        connectionTimeoutMillis: 3000 })
      try { await client.connect(); await client.query('SELECT 1') } finally { await client.end().catch(() => {}) }
    },
    async mongo() {
      const { MongoClient } = await import('mongodb')
      const client = new MongoClient(process.env.MONGODB_URI, { serverSelectionTimeoutMS: 3000 })
      try {
        await client.connect()
        const db = client.db(process.env.MONGODB_DATABASE || undefined)
        const status = await db.command({ hello: 1 })
        if (!status.isWritablePrimary || !status.setName) throw new Error('mongo_replica_primary_unavailable')
      } finally { await client.close().catch(() => {}) }
    },
    async rabbit() {
      const { default: amqp } = await import('amqplib')
      const connection = await amqp.connect(process.env.RABBITMQ_URL, { timeout: 3000 })
      await connection.close()
    },
    async minio() {
      const { createMinioClient } = await import('../config/minio.js')
      const bucket = process.env.MINIO_PRIVATE_BUCKET || process.env.MINIO_BUCKET_PRIVATE
      if (!bucket || !await createMinioClient().bucketExists(bucket)) throw new Error('minio_private_bucket_unavailable')
    },
  }
  await checkRole(role, mode, checks)
}

if (process.argv[1] && import.meta.url === new URL(`file://${process.argv[1]}`).href) {
  main().catch(() => { console.error('role probe failed'); process.exitCode = 1 })
}