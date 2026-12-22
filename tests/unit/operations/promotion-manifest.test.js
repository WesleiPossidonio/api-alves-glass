import test from 'node:test'
import assert from 'node:assert/strict'
import { createPromotionManifest, parsePromotionArgs, parsePromotionPayload, validatePromotionManifest } from '../../../deploy/homologation/promotion-manifest.mjs'

const ref = name => `ghcr.io/wesleipossidonio/alvesglass-homologation-${name}@sha256:${'a'.repeat(64)}`
const input = () => ({
  application: 'alves-glass', target: '/opt/tideon/apps/alves-glass', project: 'alvesglass-homologation', platform: 'linux/amd64', sourceCommit: 'b'.repeat(40),
  images: { runtime: ref('runtime'), migrations: ref('migrations'), bootstrap: ref('bootstrap') },
  compose: { base: 'deploy/homologation/compose.yml', jobs: 'deploy/homologation/compose.jobs.yml' },
})

test('promotion manifest contains three immutable images and isolated execution policy', () => {
  const manifest = createPromotionManifest(input())
  assert.deepEqual(manifest.images, input().images)
  assert.equal(manifest.compose.migrationProfile, 'manual-migration')
  assert.equal(manifest.policy.allowDownVolumes, false)
  assert.equal(manifest.policy.touchSharedServices, false)
  assert.equal(validatePromotionManifest(manifest).schemaVersion, 1)
})

test('promotion manifest refuses mutable refs, unsafe targets and wrong platform', () => {
  for (const mutate of [
    value => { value.images.runtime = 'ghcr.io/example/runtime:latest' },
    value => { value.images.runtime = `ghcr.io/wesleipossidonio/other-runtime@sha256:${'a'.repeat(64)}` },
    value => { value.target = '/opt/tideon/apps/alves-glass-previous' },
    value => { value.project = 'another-tideon-project' },
    value => { value.platform = 'linux/arm64' },
    value => { value.compose.jobs = 'compose.yml' },
  ]) {
    const value = input()
    mutate(value)
    assert.throws(() => createPromotionManifest(value))
  }
})

test('promotion command accepts exactly the approved application and three repository-specific digests', () => {
  const payload = ['b'.repeat(40), ref('runtime'), ref('migrations'), ref('bootstrap')]
  const manifest = parsePromotionPayload(payload)
  assert.equal(manifest.target, '/opt/tideon/apps/alves-glass')
  assert.equal(manifest.project, 'alvesglass-homologation')
  assert.equal(parsePromotionArgs(['deploy', 'alves-glass', ...payload]).application, 'alves-glass')
  for (const args of [
    ['deploy', 'ci-smoke', 'b'.repeat(40), ref('runtime'), ref('migrations'), ref('bootstrap')],
    ['deploy', 'alves-glass', 'bad-commit', ref('runtime'), ref('migrations'), ref('bootstrap')],
    ['deploy', 'alves-glass', 'b'.repeat(40), ref('runtime'), ref('migrations')],
  ]) assert.throws(() => parsePromotionArgs(args))
  assert.throws(() => parsePromotionPayload(['b'.repeat(40), ref('runtime'), ref('migrations')]))
})