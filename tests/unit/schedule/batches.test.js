import assert from 'node:assert/strict'
import test from 'node:test'
import { batchNextDay, batchInternalConflicts, batchPreviewTtl } from '../../../src/app/services/ScheduleBatchService.js'

test('next operational day uses São Paulo civil date rather than UTC date', () => {
  const now = new Date('2026-11-25T02:30:00Z') // 24 Nov, 23:30 in São Paulo
  assert.equal(batchNextDay(new Date('2026-11-25T13:00:00Z'), now), true)
  assert.equal(batchNextDay(new Date('2026-11-26T13:00:00Z'), now), false)
  const yearEnd = new Date('2026-12-31T15:00:00Z')
  assert.equal(batchNextDay(new Date('2027-01-01T15:00:00Z'), yearEnd), true)
})

test('preview TTL is required configuration, not an invented default', () => {
  assert.throws(() => batchPreviewTtl(undefined), { code: 'previewConfigurationRequired' })
  assert.throws(() => batchPreviewTtl('0'), { code: 'previewConfigurationRequired' })
  assert.equal(batchPreviewTtl('900'), 900000)
})

test('internal overlaps use half-open intervals and do not disclose appointment metadata', () => {
  const base = { sectorId: 'a', participantIds: ['p'], vehicleIds: [], startsAt: new Date('2026-11-26T10:00:00Z'), endsAt: new Date('2026-11-26T11:00:00Z') }
  const adjacent = { ...base, startsAt: base.endsAt, endsAt: new Date('2026-11-26T12:00:00Z') }
  assert.deepEqual(batchInternalConflicts([base, adjacent]), [])
  const result = batchInternalConflicts([base, { ...base, sectorId: 'b' }])
  assert.equal(result.length, 2)
  assert.deepEqual(Object.keys(result[0]).sort(), ['itemIndex', 'kind', 'resourceId', 'resourceKind'])
})