import test from 'node:test'
import assert from 'node:assert/strict'
import { bootstrap, bucketNames, appPolicy } from '../../../src/operations/bootstrap-minio.js'
import { migrationCommand } from '../../../src/operations/migrate.js'

const env = { HOMOLOGATION_BOOTSTRAP_APPROVED: 'new-empty-fixture', HOMOLOGATION_PUBLIC_BUCKET: 'catalog-private-fixture', HOMOLOGATION_PRIVATE_BUCKET: 'pdf-private-fixture' }

test('rejects missing approval, identical or invalid buckets and root identity', async () => {
  assert.throws(() => bucketNames({ ...env, HOMOLOGATION_PUBLIC_BUCKET: env.HOMOLOGATION_PRIVATE_BUCKET }), /invalid_bootstrap_buckets/)
  assert.throws(() => bucketNames({ ...env, HOMOLOGATION_PUBLIC_BUCKET: 'A BAD NAME' }), /invalid_bootstrap_buckets/)
  await assert.rejects(bootstrap({ env: { ...env, HOMOLOGATION_BOOTSTRAP_APPROVED: '' } }), /bootstrap_approval_required/)
  await assert.rejects(bootstrap({ env, getSecret: () => 'same' }), /root_identity_not_allowed/)
})

test('provisions only new buckets, imports restricted app identity and verifies private policy', async () => {
  const calls = []
  const secrets = { minio_root_user: 'root', minio_root_password: 'root-password', api_MINIO_ACCESS_KEY: 'app', api_MINIO_SECRET_KEY: 'app-password' }
  const result = await bootstrap({ env, getSecret: key => secrets[key],
    clientFactory: ({ accessKey }) => ({
      bucketExists: async name => { calls.push(['exists', accessKey, name]); return accessKey === 'app' },
      makeBucket: async name => { calls.push(['create', accessKey, name]) },
      getBucketPolicy: async name => { calls.push(['policy', name]); throw Object.assign(new Error(), { code: 'NoSuchBucketPolicy' }) },
    }),
    importPolicy: async (_root, archive) => { assert.ok(archive.length > 0); calls.push(['iam']) },
  })
  assert.deepEqual(result, { bootstrapVerified: true, anonymousPolicy: false })
  assert.equal(calls.filter(([operation]) => operation === 'create').length, 2)
  assert.equal(calls.filter(([operation]) => operation === 'iam').length, 1)
  assert.equal(calls.filter(([operation]) => operation === 'policy').length, 2)
  const policy = appPolicy(env.HOMOLOGATION_PUBLIC_BUCKET, env.HOMOLOGATION_PRIVATE_BUCKET)
  assert.equal(policy.Statement.every(rule => rule.Effect === 'Allow'), true)
  assert.equal(policy.Statement.some(rule => rule.Action.includes('s3:PutBucketPolicy') || rule.Action.includes('s3:CreateBucket') || rule.Resource.some(resource => resource === '*')), false)
  await assert.rejects(bootstrap({ env, getSecret: key => secrets[key], clientFactory: () => ({ bucketExists: async () => true }) }), /bootstrap_refuses_existing_bucket/)
})

test('migration runner accepts only explicit status/migrate modes', () => {
  assert.equal(migrationCommand('status'), 'db:migrate:status')
  assert.equal(migrationCommand('migrate'), 'db:migrate')
  assert.throws(() => migrationCommand('db:migrate:undo'), /invalid_migration_command/)
})