// One-shot, explicitly invoked only after confirming a new, owned MinIO instance.
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import http from 'node:http'
import { createHash } from 'node:crypto'
import { iamZip } from '../../tests/support/budgets/iam-zip.js'

const secret = name => {
  if (process.env[name]) throw new Error('bootstrap_secret_in_environment')
  const value = readFileSync(`/run/secrets/${name}`, 'utf8').trimEnd()
  if (!value) throw new Error('bootstrap_secret_missing')
  return value
}

export function bucketNames(env) {
  const names = [env.HOMOLOGATION_PUBLIC_BUCKET, env.HOMOLOGATION_PRIVATE_BUCKET]
  if (names.some(name => !/^[a-z0-9][a-z0-9.-]{1,61}[a-z0-9]$/.test(name ?? '')) || names[0] === names[1]) {
    throw new Error('invalid_bootstrap_buckets')
  }
  return names
}

export function appPolicy(publicBucket, privateBucket) {
  return { Version: '2012-10-17', Statement: [
    { Effect: 'Allow', Action: ['s3:GetBucketLocation', 's3:ListBucket'], Resource: [`arn:aws:s3:::${publicBucket}`, `arn:aws:s3:::${privateBucket}`] },
    { Effect: 'Allow', Action: ['s3:GetObject', 's3:PutObject', 's3:DeleteObject', 's3:AbortMultipartUpload', 's3:ListMultipartUploadParts'], Resource: [`arn:aws:s3:::${publicBucket}/*`, `arn:aws:s3:::${privateBucket}/*`] },
  ] }
}

async function importIam(root, archive) {
  // Same SDK signer and import-iam endpoint already exercised by the 005 isolated fixture.
  const { signV4 } = await import(new URL('./signing.mjs', import.meta.resolve('minio')))
  const date = new Date()
  const sha = createHash('sha256').update(archive).digest('hex')
  const options = { method: 'PUT', hostname: 'minio', port: 9000, path: '/minio/admin/v3/import-iam', headers: {
    host: 'minio:9000', 'x-amz-date': date.toISOString().replace(/[:-]|\.\d{3}/g, ''),
    'x-amz-content-sha256': sha, 'content-length': String(archive.length),
  } }
  options.headers.authorization = signV4(options, root.accessKey, root.secretKey, 'us-east-1', date, sha)
  await new Promise((resolve, reject) => {
    const request = http.request({ ...options, signal: AbortSignal.timeout(10000) }, response => {
      response.resume()
      response.on('end', () => response.statusCode === 200 ? resolve() : reject(new Error('minio_iam_import_failed')))
      response.on('error', reject)
    })
    request.on('error', reject)
    request.end(archive)
  })
}

export async function bootstrap({ env = process.env, getSecret = secret, clientFactory, importPolicy = importIam } = {}) {
  if (env.HOMOLOGATION_BOOTSTRAP_APPROVED !== 'new-empty-fixture') throw new Error('bootstrap_approval_required')
  const [publicBucket, privateBucket] = bucketNames(env)
  const rootUser = getSecret('minio_root_user'), rootPassword = getSecret('minio_root_password')
  const user = getSecret('api_MINIO_ACCESS_KEY'), password = getSecret('api_MINIO_SECRET_KEY')
  if (user === rootUser || password === rootPassword) throw new Error('root_identity_not_allowed')
  if (!clientFactory) throw new Error('minio_client_factory_required')
  const factory = clientFactory
  const client = options => factory({ endPoint: 'minio', port: 9000, useSSL: false, region: 'us-east-1', ...options })
  const root = client({ accessKey: rootUser, secretKey: rootPassword })
  for (const name of [publicBucket, privateBucket]) {
    if (await root.bucketExists(name)) throw new Error('bootstrap_refuses_existing_bucket')
  }
  // Never set an anonymous bucket policy, including for the catalog bucket.
  for (const name of [publicBucket, privateBucket]) await root.makeBucket(name, 'us-east-1')
  const policyName = `app-${privateBucket}`
  const archive = iamZip({ 'policies.json': { [policyName]: appPolicy(publicBucket, privateBucket) },
    'users.json': { [user]: { secretKey: password, status: 'enabled' } },
    'user_mappings.json': { [user]: { version: 1, policy: policyName } },
  })
  await importPolicy(root, archive)
  const app = client({ accessKey: user, secretKey: password })
  assert.equal(await app.bucketExists(privateBucket), true)
  assert.equal(await app.bucketExists(publicBucket), true)
  for (const name of [publicBucket, privateBucket]) {
    try {
      const policy = await root.getBucketPolicy(name)
      if (policy && JSON.parse(policy).Statement?.length) throw new Error('anonymous_bucket_policy_forbidden')
    }
    catch (error) { if (error.code !== 'NoSuchBucketPolicy') throw error }
  }
  return { bootstrapVerified: true, anonymousPolicy: false }
}

if (process.argv[1]?.endsWith('/bootstrap-minio.js')) {
  const { Client } = await import('minio')
  bootstrap({ clientFactory: options => new Client(options) }).then(result => console.log(JSON.stringify(result)), () => {
    console.error('minio bootstrap failed')
    process.exitCode = 1
  })
}