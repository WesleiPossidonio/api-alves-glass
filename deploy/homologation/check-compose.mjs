// Validate the rendered configuration without printing file paths or secret values.
import { readFileSync } from 'node:fs'

export function checkCompose(compose, jobs) {
  const services = compose?.services
  const names = ['postgres', 'mongodb', 'rabbitmq', 'minio', 'api', 'inventory-outbox', 'inventory-consumer', 'service-orders-outbox', 'service-orders-consumer']
  const roleSecrets = {
    api: ['api_DB_PASSWORD', 'api_MONGODB_URI', 'api_MINIO_ACCESS_KEY', 'api_MINIO_SECRET_KEY', 'api_SECRET_KAY', 'api_PIN_LOOKUP_SECRET', 'api_STOCK_REPORT_CURSOR_SECRET', 'api_SERVICE_ORDER_CURSOR_SECRET'],
    'inventory-outbox': ['inventory-outbox_DB_PASSWORD', 'inventory-outbox_RABBITMQ_URL'],
    'inventory-consumer': ['inventory-consumer_DB_PASSWORD', 'inventory-consumer_MONGODB_URI', 'inventory-consumer_RABBITMQ_URL'],
    'service-orders-outbox': ['service-orders-outbox_DB_PASSWORD', 'service-orders-outbox_RABBITMQ_URL'],
    'service-orders-consumer': ['service-orders-consumer_MONGODB_URI', 'service-orders-consumer_RABBITMQ_URL'],
  }
  const networkNames = service => Array.isArray(service?.networks) ? service.networks : Object.keys(service?.networks || {})
  if (!services || names.some(name => !services[name]) || Object.keys(services).some(name => !names.includes(name))) throw new Error('unexpected_services')
  const networks = compose.networks || {}
  for (const [name, network] of Object.entries(networks)) {
    if (name === 'tideon-proxy') {
      if (!network.external || network.name !== 'tideon-proxy') throw new Error('invalid_edge_network')
    } else if (!network.internal || network.external) throw new Error('external_network')
  }
  if (!networks['tideon-proxy']) throw new Error('missing_edge_network')
  if (!compose.volumes || Object.values(compose.volumes).some(vol => vol?.external)) throw new Error('external_volume')
  if (Object.values(jobs?.networks || {}).some(net => !net.internal || net.external)) throw new Error('job_external_network')
  if (Object.values(jobs?.volumes || {}).some(vol => vol?.external)) throw new Error('job_external_volume')
  if (Object.values(services).some(service => service.ports?.length || service.network_mode || service.privileged || service.volumes?.some(volume => volume.type === 'bind'))) throw new Error('external_surface_or_bind')
  const edgeUsers = Object.entries(services).filter(([, service]) => Object.keys(service.labels || {}).some(label => /^traefik\./i.test(label))).map(([name]) => name)
  if (edgeUsers.some(name => name !== 'api') || edgeUsers.length !== 1) throw new Error('invalid_traefik_service')
  const apiLabels = services.api.labels || {}
  const routerLabels = Object.entries(apiLabels).filter(([key]) => /^traefik\.http\.routers\.[^.]+\./.test(key))
  const routerName = routerLabels[0]?.[0]?.match(/^traefik\.http\.routers\.([^.]+)\./)?.[1]
  const requiredLabels = [
    ['traefik.enable', 'true'],
    ['traefik.docker.network', 'tideon-proxy'],
  ]
  if (requiredLabels.some(([key, value]) => apiLabels[key] !== value) || routerName !== 'alvesglass' ||
      !/^Host\(`[^`]+`\)$/.test(apiLabels[`traefik.http.routers.${routerName}.rule`] || '') ||
      apiLabels[`traefik.http.routers.${routerName}.entrypoints`] !== 'websecure' ||
      apiLabels[`traefik.http.routers.${routerName}.tls`] !== 'true' ||
      !apiLabels[`traefik.http.routers.${routerName}.tls.certresolver`] ||
      apiLabels[`traefik.http.services.${routerName}.loadbalancer.server.port`] !== '3000') throw new Error('invalid_traefik_labels')
  const declaredSecrets = new Set(Object.keys(compose.secrets || {}))
  for (const service of Object.values(services)) {
    if ((service.secrets || []).some(secret => !declaredSecrets.has(String(secret.source || secret)))) throw new Error('undeclared_service_secret')
    if (Object.keys(service.environment || {}).some(key => /(?:PASSWORD|SECRET(?:_[A-Z0-9_]+)?|TOKEN|MONGODB_URI|RABBITMQ_URL|MINIO_ACCESS_KEY|MINIO_SECRET_KEY)$/.test(key) && !key.endsWith('_FILE'))) throw new Error('secret_in_environment')
  }
  const required = {
    api: ['pg_net', 'mongo_net', 'minio_net', 'access_net', 'tideon-proxy'],
    'inventory-outbox': ['pg_net', 'rabbit_net'], 'inventory-consumer': ['pg_net', 'mongo_net', 'rabbit_net'],
    'service-orders-outbox': ['pg_net', 'rabbit_net'], 'service-orders-consumer': ['mongo_net', 'rabbit_net'],
  }
  for (const [role, networks] of Object.entries(required)) {
    if (JSON.stringify(networkNames(services[role]).sort()) !== JSON.stringify(networks.sort())) throw new Error('role_network_mismatch')
    if (services[role].environment?.DB_PASSWORD || services[role].environment?.MONGODB_URI || services[role].environment?.RABBITMQ_URL) throw new Error('secret_in_environment')
    const mounted = (services[role].secrets || []).map(secret => String(secret.source || secret))
    if (JSON.stringify(mounted) !== JSON.stringify(roleSecrets[role]) || mounted.some(secret => !declaredSecrets.has(secret))) throw new Error('role_secret_mismatch')
    if (!services[role].healthcheck || !Array.isArray(services[role].command) || services[role].command[0] !== 'node' || services[role].command[1] !== 'src/operations/launch.js' || services[role].command[2] !== role) throw new Error('role_command_or_health_missing')
  }
  for (const [name, service] of Object.entries(services)) {
    if (name !== 'api' && networkNames(service).includes('tideon-proxy')) throw new Error('dependency_on_edge_network')
  }
  if (!jobs?.services?.migrations || !jobs?.services?.['minio-bootstrap'] || Object.keys(jobs.services).some(name => ![...names, 'migrations', 'minio-bootstrap'].includes(name))) throw new Error('unexpected_jobs')
  const jobDeclaredSecrets = new Set(Object.keys(jobs.secrets || {}))
  for (const service of Object.values(jobs.services)) {
    if ((service.secrets || []).some(secret => !jobDeclaredSecrets.has(String(secret.source || secret)))) throw new Error('undeclared_job_secret')
  }
  if (jobs.services.migrations.profiles?.join(',') !== 'manual-migration' || jobs.services['minio-bootstrap'].profiles?.join(',') !== 'manual-bootstrap') throw new Error('job_profile_mismatch')
  if (jobs.services.migrations?.ports?.length || jobs.services.migrations?.networks && networkNames(jobs.services.migrations).join(',') !== 'pg_net') throw new Error('migration_network_mismatch')
  if (jobs.services.migrations?.environment?.DB_PASSWORD) throw new Error('migration_secret_in_environment')
  if (jobs.services.migrations?.secrets?.map(secret => secret.source || secret).join(',') !== 'migrations_DB_PASSWORD') throw new Error('migration_secret_mismatch')
  if (jobs.services['minio-bootstrap'].secrets?.map(secret => secret.source || secret).join(',') !== 'minio_root_user,minio_root_password,api_MINIO_ACCESS_KEY,api_MINIO_SECRET_KEY') throw new Error('bootstrap_secret_mismatch')
  if (Object.values(jobs.services).some(service => service.ports?.length || service.network_mode || service.privileged || service.volumes?.some(volume => volume.type === 'bind'))) throw new Error('unsafe_job')
  if (jobs.services.migrations.restart !== 'no' || jobs.services['minio-bootstrap'].restart !== 'no' ||
      JSON.stringify(jobs.services.migrations.command) !== JSON.stringify(['node', 'src/operations/migrate.js', 'status']) ||
      networkNames(jobs.services['minio-bootstrap']).join(',') !== 'minio_net') throw new Error('job_command_or_network_mismatch')
  return true
}

if (process.argv[1]?.endsWith('/check-compose.mjs')) {
  try {
    checkCompose(JSON.parse(readFileSync(process.argv[2], 'utf8')), JSON.parse(readFileSync(process.argv[3], 'utf8')))
    console.log('isolated compose structure verified')
  } catch {
    console.error('compose structure refused')
    process.exitCode = 1
  }
}