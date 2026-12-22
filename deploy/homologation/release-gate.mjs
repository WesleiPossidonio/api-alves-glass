// Operator-side gate only. No host access, Compose execution or secret loading here.
import { readFileSync } from 'node:fs'

const sha = /^sha256:[0-9a-f]{64}$/
const ref = /^ghcr\.io\/[a-z0-9][a-z0-9._/-]*@sha256:[0-9a-f]{64}$/
const required = (condition, reason) => { if (!condition) throw new Error(reason) }

export function checkRelease(action, receipt, env) {
  required(['preflight', 'migration', 'deploy', 'rollback'].includes(action), 'invalid_action')
  required(receipt && typeof receipt === 'object', 'missing_receipt')
  required(receipt.target && receipt.project && receipt.operator && receipt.approver && receipt.approvalRecord, 'missing_identity_or_approval')
  required(receipt.sourceCommit && /^[0-9a-f]{40}$/.test(receipt.sourceCommit), 'invalid_commit')
  required(receipt.runtime && ref.test(receipt.runtime), 'runtime_digest_required')
  required(receipt.migrations && ref.test(receipt.migrations), 'migration_digest_required')
  required(receipt.bootstrap && ref.test(receipt.bootstrap), 'bootstrap_digest_required')
  required(receipt.platform && /^linux\/(amd64|arm64)$/.test(receipt.platform), 'platform_required')
  required(receipt.testGates?.executed > 0 && receipt.testGates?.failed === 0 && receipt.testGates?.skipped === 0 && receipt.imageReview === 'approved', 'tests_or_image_not_approved')
  required(receipt.inventory === 'approved' && receipt.secrets === 'approved' && receipt.backupPolicy === 'approved', 'operator_decisions_missing')
  required(receipt.targetIdentity === 'verified' && receipt.dataServices === 'ready' && receipt.backupSet && sha.test(receipt.backupChecksum) && receipt.restoreTest === 'passed', 'target_or_restore_not_verified')
  required(receipt.schemaStatus === 'verified' && receipt.sequelizeMeta === 'verified' && receipt.previousDigestRecorded === true, 'schema_or_previous_digest_unverified')
  required(env.HOMOLOGATION_RUNTIME_IMAGE === receipt.runtime && env.HOMOLOGATION_MIGRATIONS_IMAGE === receipt.migrations && env.HOMOLOGATION_BOOTSTRAP_IMAGE === receipt.bootstrap, 'compose_digest_mismatch')
  required(env.COMPOSE_PROJECT_NAME === receipt.project && env.HOMOLOGATION_TARGET === receipt.target, 'target_mismatch')
  if (action === 'migration') required(receipt.migrationApproval === 'approved' && env.HOMOLOGATION_MIGRATION_APPROVED === 'yes', 'migration_not_authorized')
  if (action === 'deploy') required(receipt.migrationResult === 'applied-or-verified-noop' && receipt.migrationDigest === receipt.migrations && receipt.preActivationApproval === 'approved', 'migration_or_activation_unverified')
  if (action === 'rollback') required(receipt.previousRuntime && ref.test(receipt.previousRuntime) && receipt.previousRuntime !== receipt.runtime && receipt.compatibility === 'verified' && receipt.rollbackApproval === 'approved', 'compatible_previous_digest_required')
  return true
}

if (process.argv[1]?.endsWith('/release-gate.mjs')) {
  try {
    const [action, path] = process.argv.slice(2)
    if (!path) throw new Error('receipt_path_required')
    checkRelease(action, JSON.parse(readFileSync(path, 'utf8')), process.env)
    console.log('release gate passed (receipt assertions; operator must verify evidence)')
  } catch (error) {
    console.error(`release gate refused: ${error.message}`)
    process.exitCode = 1
  }
}