import assert from 'node:assert/strict'
import test from 'node:test'
import { randomUUID, createHash } from 'node:crypto'
import { batchNextDay, batchInternalConflicts, batchPreviewTtl, scheduleBatchService } from '../../../src/app/services/ScheduleBatchService.js'
import { scheduleRepository, scheduleAuthorization } from '../../../src/app/services/AppointmentService.js'
import Database from '../../../src/database/index.js'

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

test('T031: preview hashes input, authorizes every item, reports internal/external conflicts without reserving', async () => {
  const previous = { transaction: scheduleRepository.transaction, claim: scheduleRepository.claim,
    finish: scheduleRepository.finish, users: scheduleRepository.lockUsers,
    conflicts: scheduleRepository.conflicts, preview: scheduleRepository.addPreview,
    audit: scheduleRepository.auditBatch, authorize: scheduleAuthorization.authorizeMutation,
    sector: Database.models.Sector.findByPk, client: Database.models.Client.findByPk,
    ttl: process.env.SCHEDULE_PREVIEW_TTL_SECONDS }
  const tx = { id: 'isolated-unit-transaction' }
  const id = randomUUID(), sector = randomUUID(), otherSector = randomUUID(), client = randomUUID(), actor = randomUUID(), worker = randomUUID()
  const parts = Object.fromEntries(new Intl.DateTimeFormat('en-US', { timeZone: 'America/Sao_Paulo',
    year: 'numeric', month: '2-digit', day: '2-digit' }).formatToParts(new Date()).map(p => [p.type, p.value]))
  const tomorrow = new Date(Date.UTC(Number(parts.year), Number(parts.month) - 1, Number(parts.day) + 1))
    .toISOString().slice(0, 10)
  const item = hour => ({ sectorId: sector, clientId: client, type: 'VISIT',
    address: { street: 'Test street' }, startsAt: `${tomorrow}T${hour}:00:00-03:00`,
    endsAt: `${tomorrow}T${Number(hour) + 1}:00:00-03:00`, participantIds: [worker], vehicleIds: [] })
  const payload = { items: [item('10'), { ...item('10'), sectorId: otherSector }] }
  const events = []
  let stored, persistedHash, persistedBody, denyOtherSector = false
  try {
    process.env.SCHEDULE_PREVIEW_TTL_SECONDS = '900'
    scheduleRepository.transaction = fn => fn(tx)
    scheduleRepository.claim = async (who, scope, key, hash, transaction) => {
      assert.deepEqual([who, scope, transaction], [actor, 'batch:preview', tx])
      assert.ok(['key', 'denied-key'].includes(key))
      events.push('claim')
      persistedHash = hash
      return { id: randomUUID() }
    }
    scheduleRepository.finish = async (commandId, hash, status, body, transaction) => {
      assert.equal(transaction, tx)
      assert.equal(hash, persistedHash)
      assert.equal(status, 201)
      persistedBody = body
      events.push('finish')
    }
    scheduleRepository.lockUsers = async (ids, transaction) => {
      assert.equal(transaction, tx)
      assert.deepEqual(ids, [actor, worker].sort())
    }
    scheduleAuthorization.authorizeMutation = async ({ actorId, sectorId, participantIds }, transaction) => {
      assert.equal(transaction, tx)
      assert.equal(actorId, actor)
      assert.equal(sectorId, (events.filter(event => event === 'authorize').length % 2 === 0 ? sector : otherSector))
      assert.deepEqual(participantIds, [worker])
      events.push('authorize')
      if (denyOtherSector && sectorId === otherSector) throw Object.assign(new Error('forbidden'), { code: 'forbidden' })
    }
    Database.models.Sector.findByPk = async (_, { transaction }) => {
      assert.equal(transaction, tx)
      return { id: sector }
    }
    Database.models.Client.findByPk = async (_, { transaction }) => {
      assert.equal(transaction, tx)
      return { id: client }
    }
    scheduleRepository.conflicts = async (resources, start, end, transaction) => {
      assert.equal(transaction, tx)
      assert.deepEqual(resources, [{ kind: 'USER', id: worker }])
      assert.ok(start < end)
      events.push('external-conflicts')
      return [{ resourceKind: 'USER', resourceId: worker, kind: 'RESERVATION', startsAt: start,
        endsAt: end, secretClient: 'private-other-sector' }]
    }
    scheduleRepository.addPreview = async (data, transaction) => {
      assert.equal(transaction, tx)
      stored = { ...data, id }
      events.push('preview-only')
      return stored
    }
    scheduleRepository.auditBatch = async (who, action, metadata, transaction) => {
      assert.equal(transaction, tx)
      assert.equal(action, 'BATCH_PREVIEW_CREATED')
      assert.deepEqual(metadata, { previewId: id, itemCount: 2, conflictCount: 4 })
    }
    const result = await scheduleBatchService.preview(payload, actor, 'key')
    assert.equal(result.status, 201)
    assert.equal(stored.status, 'OPEN')
    assert.equal(stored.version, 1)
    assert.equal(stored.payload_hash.length, 64)
    const canonical = value => Array.isArray(value) ? value.map(canonical)
      : value && typeof value === 'object' ? Object.fromEntries(Object.keys(value).sort().map(key => [key, canonical(value[key])])) : value
    assert.equal(stored.payload_hash, createHash('sha256').update(JSON.stringify(canonical(payload.items))).digest('hex'))
    assert.ok(stored.expires_at.getTime() - Date.now() > 890000)
    assert.ok(stored.expires_at.getTime() - Date.now() <= 900000)
    assert.deepEqual(stored.payload, payload.items)
    assert.deepEqual(result.body.items.map(entry => entry.available), [false, false])
    assert.equal(result.body.conflicts.length, 4)
    assert.deepEqual(result.body, persistedBody)
    assert.equal(JSON.stringify(result).includes('private-other-sector'), false)
    assert.deepEqual(events, ['claim', 'authorize', 'authorize', 'external-conflicts', 'external-conflicts', 'preview-only', 'finish'])
    const originalHash = stored.payload_hash
    const alternate = { ...payload, items: [{ ...payload.items[0], address: { street: 'Different street' } }, payload.items[1]] }
    await scheduleBatchService.preview(alternate, actor, 'key')
    assert.notEqual(stored.payload_hash, originalHash)
    assert.equal(events.filter(event => event === 'preview-only').length, 2)
    denyOtherSector = true
    await assert.rejects(scheduleBatchService.preview(payload, actor, 'denied-key'), { code: 'forbidden' })
    assert.equal(events.filter(event => event === 'preview-only').length, 2)
  } finally {
    scheduleRepository.transaction = previous.transaction
    scheduleRepository.claim = previous.claim
    scheduleRepository.finish = previous.finish
    scheduleRepository.lockUsers = previous.users
    scheduleRepository.conflicts = previous.conflicts
    scheduleRepository.addPreview = previous.preview
    scheduleRepository.auditBatch = previous.audit
    scheduleAuthorization.authorizeMutation = previous.authorize
    Database.models.Sector.findByPk = previous.sector
    Database.models.Client.findByPk = previous.client
    if (previous.ttl === undefined) delete process.env.SCHEDULE_PREVIEW_TTL_SECONDS
    else process.env.SCHEDULE_PREVIEW_TTL_SECONDS = previous.ttl
  }
})

test('T031: reading an expired preview increments only its version and does not touch reservations', async () => {
  const previous = { transaction: scheduleRepository.transaction, preview: scheduleRepository.preview,
    users: scheduleRepository.lockUsers, authorize: scheduleAuthorization.authorizeMutation,
    audit: scheduleRepository.auditBatch }
  const actor = randomUUID(), id = randomUUID(), sector = randomUUID(), client = randomUUID()
  const tx = { id: 'expired-preview-unit' }
  const payload = [{ sectorId: sector, clientId: client, type: 'VISIT', address: { street: 'Test' },
    startsAt: '2030-06-12T10:00:00-03:00', endsAt: '2030-06-12T11:00:00-03:00',
    participantIds: [], vehicleIds: [] }]
  const canonical = value => Array.isArray(value) ? value.map(canonical)
    : value && typeof value === 'object' ? Object.fromEntries(Object.keys(value).sort().map(key => [key, canonical(value[key])])) : value
  const hash = createHash('sha256').update(JSON.stringify(canonical(payload))).digest('hex')
  const changes = []
  const row = { id, actor_user_id: actor, payload, payload_hash: hash, status: 'OPEN', version: 3,
    expires_at: new Date(0), result_operation_id: null,
    async update(fields, { transaction }) {
      assert.equal(transaction, tx)
      changes.push(fields)
      Object.assign(this, fields)
    } }
  try {
    scheduleRepository.transaction = fn => fn(tx)
    scheduleRepository.preview = async (key, transaction) => {
      assert.deepEqual([key, transaction], [id, tx])
      return row
    }
    scheduleRepository.lockUsers = async (ids, transaction) => {
      assert.deepEqual(ids, [actor])
      assert.equal(transaction, tx)
    }
    scheduleAuthorization.authorizeMutation = async ({ actorId, sectorId }, transaction) => {
      assert.deepEqual([actorId, sectorId, transaction], [actor, sector, tx])
    }
    scheduleRepository.auditBatch = async (who, action, details, transaction) => {
      assert.deepEqual([who, action, details, transaction], [actor, 'BATCH_PREVIEW_EXPIRED', { previewId: id }, tx])
    }
    const result = await scheduleBatchService.get(id, actor)
    assert.equal(result.status, 'EXPIRED')
    assert.equal(result.version, 3)
    assert.deepEqual(changes, [{ status: 'EXPIRED', version: 4 }])
    assert.equal(row.version, 4)
    assert.equal(row.status, 'EXPIRED')
  } finally {
    scheduleRepository.transaction = previous.transaction
    scheduleRepository.preview = previous.preview
    scheduleRepository.lockUsers = previous.users
    scheduleAuthorization.authorizeMutation = previous.authorize
    scheduleRepository.auditBatch = previous.audit
  }
})