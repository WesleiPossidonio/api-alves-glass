import test from 'node:test'
import assert from 'node:assert/strict'
import { checkRelease } from '../../../deploy/homologation/release-gate.mjs'

const image = name => `ghcr.io/example/alvesglass/${name}@sha256:${'a'.repeat(64)}`
const receipt = () => ({
  target: 'operator-approved-target', project: 'operator-approved-project', operator: 'operator', approver: 'approver', approvalRecord: 'private-reference',
  sourceCommit: 'f'.repeat(40), runtime: image('runtime'), migrations: image('migrations'), bootstrap: image('bootstrap'), platform: 'linux/amd64',
  testGates: { executed: 1, failed: 0, skipped: 0 }, imageReview: 'approved', inventory: 'approved', secrets: 'approved', backupPolicy: 'approved',
  targetIdentity: 'verified', dataServices: 'ready', backupSet: 'private-reference', backupChecksum: `sha256:${'b'.repeat(64)}`,
  restoreTest: 'passed', schemaStatus: 'verified', sequelizeMeta: 'verified', previousDigestRecorded: true,
  migrationApproval: 'approved', migrationResult: 'applied-or-verified-noop', migrationDigest: image('migrations'), preActivationApproval: 'approved',
  previousRuntime: `ghcr.io/example/alvesglass/runtime@sha256:${'c'.repeat(64)}`, compatibility: 'verified', rollbackApproval: 'approved',
})
const env = r => ({ HOMOLOGATION_RUNTIME_IMAGE: r.runtime, HOMOLOGATION_MIGRATIONS_IMAGE: r.migrations,
  HOMOLOGATION_BOOTSTRAP_IMAGE: r.bootstrap, COMPOSE_PROJECT_NAME: r.project, HOMOLOGATION_TARGET: r.target, HOMOLOGATION_MIGRATION_APPROVED: 'yes' })

test('receipt gate refuses absent target recovery, skipped tests and mutable image refs', () => {
  const r = receipt()
  assert.equal(checkRelease('deploy', r, env(r)), true)
  for (const change of [
    { restoreTest: 'missing' }, { testGates: { executed: 1, failed: 0, skipped: 1 } },
    { runtime: 'ghcr.io/example/alvesglass/runtime:latest' }, { migrationResult: 'pending' },
  ]) assert.throws(() => checkRelease('deploy', { ...r, ...change }, env(r)))
  assert.throws(() => checkRelease('deploy', r, { ...env(r), HOMOLOGATION_TARGET: 'wrong-target' }))
})

test('migration requires separate approval; rollback requires a distinct compatible digest', () => {
  const r = receipt()
  assert.throws(() => checkRelease('migration', r, { ...env(r), HOMOLOGATION_MIGRATION_APPROVED: 'no' }))
  assert.equal(checkRelease('migration', r, env(r)), true)
  assert.throws(() => checkRelease('rollback', { ...r, previousRuntime: r.runtime }, env(r)))
  assert.throws(() => checkRelease('rollback', { ...r, compatibility: 'unknown' }, env(r)))
  assert.equal(checkRelease('rollback', r, env(r)), true)
})