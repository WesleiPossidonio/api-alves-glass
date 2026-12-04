import test from 'node:test'
import assert from 'node:assert/strict'
import { createRemoteDeleteReconciliation } from '../../../src/app/services/ScheduleGoogleRemoteDeleteReconciliation.js'
import { ScheduleGoogleCalendarAdapter } from '../../../src/app/services/ScheduleGoogleCalendarAdapter.js'

const id = '40465f86-5a64-4b43-aa80-f3a77db10ba1'
const confirmation = `CONFIRMO DELETE GOOGLE_REMOTE ${id}`
const calendar = 'glass@example.test', eventId = 'a'.repeat(32), sector = 'sector', appointmentId = 'appointment'

function fixture(change = {}) {
  const calls = [], audit = [], receipts = []
  const row = data => ({ ...data, async update(values) { Object.assign(this, values) } })
  const op = row({ id, provider: 'GOOGLE', delivery_mode: 'GOOGLE_REMOTE', action: 'DELETE',
    appointment_id: appointmentId, appointment_version: 3, state: 'REPAIR_NEEDED',
    last_error_code: 'GOOGLE_UNVERIFIED_RESULT', rendered_payload: { calendarId: calendar, eventId, status: 'CANCELLED' } })
  const link = row({ provider: 'GOOGLE', sector_id: sector, calendar_id: calendar,
    google_event_id: eventId, last_confirmed_operation_id: 'previous', sync_state: 'SYNCED' })
  const out = row({ provider: 'GOOGLE', delivery_mode: 'GOOGLE_REMOTE', operation_id: id,
    message_event_id: 'message', status: 'REPAIR_NEEDED', locked_by: null, locked_until: null })
  const attempt = row({ id: 'attempt', operation_id: id, message_event_id: 'message',
    mapping_version: 1, calendar_id: calendar, event_id: eventId,
    state: 'UNCERTAIN', reason: 'GOOGLE_UNVERIFIED_RESULT' })
  const mapping = { version: 1, state: 'PREPARED', calendar_id: calendar }
  const appointment = { sector_id: sector, version: 3 }
  const actor = { role: 'admin', status_users: 'active' }
  Object.assign({ op, link, out, attempt, mapping, appointment, actor }, change)
  for (const [key, value] of Object.entries(change)) {
    if ({ op, link, out, attempt, mapping, appointment, actor }[key]) Object.assign({ op, link, out, attempt, mapping, appointment, actor }[key], value)
  }
  let latest = op
  if (change.latest === false) latest = { id: 'newer' }
  const models = {
    CalendarOperation: { findByPk: async () => op, findOne: async () => latest },
    CalendarLink: { findByPk: async () => link }, ScheduleOutbox: { findOne: async () => out },
    ScheduleGoogleRemoteAttempt: { findOne: async () => change.noAttempt ? null : attempt },
    ScheduleDeliveryReceipt: { findOne: async () => receipts[0], create: async data => { receipts.push(data); calls.push('receipt') } },
    Appointment: { findByPk: async () => appointment },
    ScheduleSectorCalendarMapping: { findByPk: async () => mapping },
  }
  let pending = Promise.resolve()
  const repository = { lockUsers: async () => [actor], auditBatch: async (...args) => audit.push(args),
    transaction: fn => {
      const task = pending.then(() => fn({ LOCK: { UPDATE: 'UPDATE' } }))
      pending = task.catch(() => {})
      return task
    } }
  const events = { get: async () => {
    calls.push('get')
    if (change.network) throw Error('network')
    if (change.notFound) throw Object.assign(Error('not found'), { code: 404 })
    return { data: { id: change.googleId ?? eventId, status: change.active ? 'confirmed' : 'cancelled',
      ...(change.recurring ? { recurringEventId: 'parent' } : {}),
      extendedProperties: { private: { scheduleEventId: change.correlation ?? eventId } } } }
  }, delete: () => { throw Error('external write') }, insert: () => { throw Error('external write') },
  update: () => { throw Error('external write') } }
  const adapter = new ScheduleGoogleCalendarAdapter({ events, calendars: { get: async () => ({ data: { id: calendar } }) },
    allowedCalendarIds: [calendar] })
  const reconcile = createRemoteDeleteReconciliation({ database: { models }, repository,
    mappingLock: async () => {}, destinationAuthorized: async l => mapping.state === 'PREPARED' && mapping.calendar_id === l.calendar_id,
    authorizeAdapter: () => ({ calendarId: calendar }) })
  const run = extra => reconcile({ actorId: 'admin', operationId: id, confirmation, adapter, ...extra })
  return { run, op, out, link, attempt, receipts, calls, audit, mapping, appointment, actor,
    setLatest: value => { latest = value } }
}

test('confirmed tombstone creates real receipt, updates states and audits administrator; repeated call is idempotent', async () => {
  const f = fixture()
  assert.equal((await f.run()).state, 'SYNCED')
  assert.equal(f.receipts.length, 1)
  assert.deepEqual([f.receipts[0].consumer, f.receipts[0].attempt_id, f.receipts[0].outcome],
    ['schedule-google-remote-v1', 'attempt', 'SYNCED'])
  assert.deepEqual([f.op.state, f.out.status, f.attempt.state, f.link.last_confirmed_operation_id],
    ['SYNCED', 'PUBLISHED', 'CONFIRMED', id])
  assert.equal(f.audit[0][0], 'admin')
  assert.equal(f.audit[0][1], 'SCHEDULE_GOOGLE_REMOTE_DELETE_RECONCILED')
  assert.equal((await f.run()).state, 'SYNCED')
  assert.equal(f.calls.filter(c => c === 'get').length, 1)
  assert.equal(f.receipts.length, 1)
  assert.equal(f.audit.length, 1)
})

for (const [name, change] of Object.entries({ active: { active: true }, recurring: { recurring: true },
  calendarMismatch: { attempt: { calendar_id: 'other' } }, eventMismatch: { googleId: 'b'.repeat(32) },
  correlationMismatch: { correlation: 'b'.repeat(32) }, noAttempt: { noAttempt: true },
  laterOperation: { latest: false }, network: { network: true }, notFound: { notFound: true },
  unauthorized: { actor: { role: 'user' } }, revoked: { mapping: { state: 'REVOKED' } },
  existingReceipt: { existingReceipt: true } })) {
  test(`reject ${name} without mutation`, async () => {
    const f = fixture(change)
    if (change.existingReceipt) f.receipts.push({ consumer: 'other', operation_id: id })
    await assert.rejects(f.run())
    assert.equal(f.op.state, 'REPAIR_NEEDED')
    assert.equal(f.audit.length, 0)
    assert.equal(f.receipts.length, change.existingReceipt ? 1 : 0)
  })
}

test('concurrent reconcilers serialize and write a single receipt and audit', async () => {
  const f = fixture()
  const [a, b] = await Promise.all([f.run(), f.run()])
  assert.equal(a.state, 'SYNCED'); assert.equal(b.state, 'SYNCED')
  assert.equal(f.receipts.length, 1); assert.equal(f.audit.length, 1)
})

test('rechecks after remote read and rejects a later intent or mapping change', async () => {
  const f = fixture()
  await assert.rejects(f.run({ afterRead: () => { f.mapping.version = 2 } }))
  assert.equal(f.receipts.length, 0)
  assert.equal(f.op.state, 'REPAIR_NEEDED')
})

test('rejects a later operation created after the Google read', async () => {
  const f = fixture()
  await assert.rejects(f.run({ afterRead: () => f.setLatest({ id: 'newer' }) }))
  assert.equal(f.receipts.length, 0)
  assert.equal(f.audit.length, 0)
})

test('rejects a receipt inserted by another transaction after Google read', async () => {
  const f = fixture()
  await assert.rejects(f.run({ afterRead: () => f.receipts.push({ consumer: 'other', operation_id: id }) }))
  assert.equal(f.op.state, 'REPAIR_NEEDED')
  assert.equal(f.audit.length, 0)
})

test('requires explicit exact operation authorization before any database or Google access', async () => {
  const f = fixture()
  await assert.rejects(f.run({ confirmation: 'yes' }), { code: 'reconciliationAuthorizationRequired' })
  await assert.rejects(f.run({ operationId: 'other' }), { code: 'reconciliationAuthorizationRequired' })
  assert.deepEqual(f.calls, [])
})