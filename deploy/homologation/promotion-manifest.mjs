// Local, transportable handoff for an executor extension. It never connects to a host.
import { readFileSync, writeFileSync } from 'node:fs'

const digestRef = /^ghcr\.io\/[a-z0-9][a-z0-9._/-]*@sha256:[0-9a-f]{64}$/
const commit = /^[0-9a-f]{40}$/
const approvedTarget = '/opt/tideon/apps/alves-glass'
const approvedProject = 'alvesglass-homologation'
const approvedRepositories = {
  runtime: 'ghcr.io/wesleipossidonio/alvesglass-homologation-runtime',
  migrations: 'ghcr.io/wesleipossidonio/alvesglass-homologation-migrations',
  bootstrap: 'ghcr.io/wesleipossidonio/alvesglass-homologation-bootstrap',
}

const required = (condition, reason) => {
  if (!condition) throw new Error(reason)
}

export function createPromotionManifest(input) {
  required(input && typeof input === 'object', 'manifest_input_required')
  required(input.application === 'alves-glass', 'application_not_allowed')
  required(input.target === approvedTarget, 'target_must_be_approved_alves_glass_directory')
  required(input.project === approvedProject, 'project_must_be_approved_alves_glass_project')
  required(input.platform === 'linux/amd64', 'platform_must_be_linux_amd64')
  required(commit.test(input.sourceCommit || ''), 'source_commit_required')
  for (const name of ['runtime', 'migrations', 'bootstrap']) {
    required(digestRef.test(input.images?.[name] || ''), `${name}_digest_required`)
    required(input.images[name].startsWith(`${approvedRepositories[name]}@sha256:`), `${name}_repository_not_allowed`)
  }
  required(input.compose?.base === 'deploy/homologation/compose.yml', 'invalid_base_compose')
  required(input.compose?.jobs === 'deploy/homologation/compose.jobs.yml', 'invalid_jobs_compose')
  return {
    schemaVersion: 1,
    application: 'alves-glass',
    target: input.target,
    project: input.project,
    platform: input.platform,
    sourceCommit: input.sourceCommit,
    images: { runtime: input.images.runtime, migrations: input.images.migrations, bootstrap: input.images.bootstrap },
    compose: {
      base: 'deploy/homologation/compose.yml',
      jobs: 'deploy/homologation/compose.jobs.yml',
      migrationProfile: 'manual-migration',
      bootstrapProfile: 'manual-bootstrap',
    },
    policy: {
      deployMode: 'compose-project-only',
      migrationMode: 'manual-status-migrate-status',
      bootstrapMode: 'manual-idempotent-run-rm',
      pullMode: 'never',
      allowDownVolumes: false,
      touchSharedServices: false,
    },
  }
}

export function validatePromotionManifest(manifest) {
  required(manifest?.schemaVersion === 1, 'invalid_schema_version')
  return createPromotionManifest(manifest)
}

export function parsePromotionArgs(argv) {
  required(Array.isArray(argv) && argv.length === 6, 'usage: deploy alves-glass <source-commit> <runtime-ref> <migrations-ref> <bootstrap-ref>')
  const [command, application, sourceCommit, runtime, migrations, bootstrap] = argv
  required(command === 'deploy', 'command_not_allowed')
  required(application === 'alves-glass', 'application_not_allowed')
  return validatePromotionManifest({
    schemaVersion: 1,
    application,
    target: approvedTarget,
    project: approvedProject,
    platform: 'linux/amd64',
    sourceCommit,
    images: { runtime, migrations, bootstrap },
    compose: { base: 'deploy/homologation/compose.yml', jobs: 'deploy/homologation/compose.jobs.yml' },
  })
}

export function parsePromotionPayload(payload) {
  required(Array.isArray(payload) && payload.length === 4, 'usage: alves-glass-handler <source-commit> <runtime-ref> <migrations-ref> <bootstrap-ref>')
  return parsePromotionArgs(['deploy', 'alves-glass', ...payload])
}

if (process.argv[1]?.endsWith('/promotion-manifest.mjs')) {
  try {
    const args = process.argv.slice(2)
    if (args.length === 6) {
      console.log(JSON.stringify(parsePromotionArgs(args)))
    } else {
      const [inputPath, outputPath] = args
      required(inputPath && outputPath, 'input_and_output_required')
      writeFileSync(outputPath, `${JSON.stringify(validatePromotionManifest(JSON.parse(readFileSync(inputPath, 'utf8'))), null, 2)}\n`, { mode: 0o600 })
      console.log('promotion manifest validated')
    }
  } catch (error) {
    console.error(`promotion manifest refused: ${error.message}`)
    process.exitCode = 1
  }
}