import test from 'node:test'
import assert from 'node:assert/strict'
import { ScheduleGoogleCalendarAdapter, CalendarDeliveryError } from '../../../src/app/services/ScheduleGoogleCalendarAdapter.js'
import { selectScheduleAdapter, scheduleWorkerConfig } from '../../../src/app/services/ScheduleCalendarWorker.js'
import { ScheduleLocalCalendarAdapter } from '../../../src/app/services/ScheduleLocalCalendarAdapter.js'
import { ScheduleCalendarWorker } from '../../../src/app/services/ScheduleCalendarDeliveryService.js'

const calendarId = 'sector-test@example.invalid'
const eventId = 'abcdefghijklmnopqrst'
const payload = { calendarId, eventId, title: 'VISIT Client', description: 'Rua', colorId: '1',
  startsAt: '2026-12-10T13:00:00.000Z', endsAt: '2026-12-10T14:00:00.000Z', status: 'CONFIRMED' }

function fake() {
  const state = new Map()
  const calls = []
  const absent = () => { throw Object.assign(new Error('not found'), { code: 404 }) }
  const events = {
    async get(input) { calls.push(['get', input]); return { data: state.get(input.eventId) ?? absent() } },
    async insert(input) {
      calls.push(['insert', input]); state.set(input.requestBody.id, { ...input.requestBody, etag: '"one"' })
      return { data: state.get(input.requestBody.id) }
    },
    async update(input, options) {
      calls.push(['update', input, options]); state.set(input.eventId, { ...input.requestBody, etag: '"two"' })
    },
    async delete(input, options) { calls.push(['delete', input, options]); state.delete(input.eventId) },
  }
  const calendars = { async get() { return { data: { id: calendarId } } } }
  return { state, calls, events, calendars, adapter: new ScheduleGoogleCalendarAdapter({ events, calendars, allowedCalendarIds: [calendarId] }) }
}

test('create, update and cancel reuse the same event ID; immutable payload only', async () => {
  const { adapter, calls } = fake()
  assert.equal(await adapter.get(calendarId, eventId), null)
  await adapter.apply(payload)
  assert.deepEqual(await adapter.get(calendarId, eventId), payload)
  assert.equal(calls.filter(([type]) => type === 'insert').length, 1)
  const changed = { ...payload, title: 'NEW VISIT Client' }
  await adapter.apply(changed)
  assert.equal(calls.filter(([type]) => type === 'update').length, 1)
  assert.equal(calls.find(([type]) => type === 'update')[2].headers['If-Match'], '"one"')
  assert.deepEqual(await adapter.get(calendarId, eventId), changed)
  await adapter.apply({ ...changed, status: 'CANCELLED' })
  assert.equal(calls.find(([type]) => type === 'delete')[2].headers['If-Match'], '"two"')
  assert.equal(await adapter.get(calendarId, eventId), null)
  assert.equal(calls.filter(([type]) => type === 'insert').length, 1)
})

test('uncertain insert with 409 is verified by GET, never new ID', async () => {
  const { adapter, state, events } = fake()
  events.insert = async input => {
    state.set(input.requestBody.id, { ...input.requestBody, etag: '"remote"' })
    throw Object.assign(new Error('conflict'), { code: 409 })
  }
  await adapter.apply(payload)
  assert.deepEqual(await adapter.get(calendarId, eventId), payload)
  assert.deepEqual(await adapter.reconcile(payload), { state: 'MATCHED' })
})

test('correlated non-recurring Google cancelled tombstone verifies DELETE without repeating it', async () => {
  const { adapter, state, events, calls } = fake()
  await adapter.apply(payload)
  events.delete = async input => {
    calls.push(['delete', input])
    state.set(input.eventId, { id: eventId, status: 'cancelled',
      extendedProperties: { private: { scheduleEventId: eventId } } })
  }
  await adapter.apply({ ...payload, status: 'CANCELLED' })
  await assert.rejects(() => adapter.get(calendarId, eventId), error => error.code === 'GOOGLE_AMBIGUOUS_IDENTITY')
  assert.equal(await adapter.get(calendarId, eventId, { cancelledAsDeleted: true }), null)
  assert.equal(calls.filter(([kind]) => kind === 'delete').length, 1)
})

test('cancelled tombstones without exact identity or with recurring parent are not deletion proof', async () => {
  const { adapter, state, events } = fake()
  events.get = async () => ({ data: state.get(eventId) })
  const tombstone = { id: eventId, status: 'cancelled',
    extendedProperties: { private: { scheduleEventId: eventId } } }
  for (const changed of [{ id: 'different' },
    { extendedProperties: { private: { scheduleEventId: 'different' } } },
    { extendedProperties: undefined }, { recurringEventId: 'parent' },
    { originalStartTime: { dateTime: payload.startsAt } }, { recurrence: [] }]) {
    state.set(eventId, { ...tombstone, ...changed })
    await assert.rejects(() => adapter.get(calendarId, eventId, { cancelledAsDeleted: true }), error => error.code === 'GOOGLE_AMBIGUOUS_IDENTITY')
  }
  state.set(eventId, { ...tombstone, status: 'confirmed' })
  await assert.rejects(() => adapter.get(calendarId, eventId), error => error.code === 'GOOGLE_AMBIGUOUS_IDENTITY')
  await assert.rejects(() => adapter.get('other@example.invalid', eventId), error => error.code === 'GOOGLE_CALENDAR_NOT_ALLOWED')
  events.get = async () => { throw Object.assign(new Error('network'), { code: 503 }) }
  await assert.rejects(() => adapter.get(calendarId, eventId), error => error.code === 'GOOGLE_UNAVAILABLE')
})

test('a conflicting ID with another remote payload is never accepted as a successful insert', async () => {
  const { adapter, state, events } = fake()
  events.insert = async input => {
    state.set(input.requestBody.id, { ...input.requestBody, summary: 'external', etag: '"remote"' })
    throw Object.assign(new Error('conflict'), { code: 409 })
  }
  await assert.rejects(() => adapter.apply(payload), error => error.code === 'GOOGLE_EVENT_CONFLICT')
  await assert.rejects(() => adapter.apply({ ...payload, startsAt: 'invalid' }), error => error.code === 'GOOGLE_INVALID_INTENT')
})

test('reconciliation repairs divergence with the captured payload and leaves unchanged remote state alone', async () => {
  const { adapter, state, calls } = fake()
  assert.deepEqual(await adapter.reconcile(payload), { state: 'REPAIRED' })
  const old = state.get(eventId)
  state.set(eventId, { ...old, summary: 'edited externally' })
  assert.deepEqual(await adapter.reconcile(payload), { state: 'REPAIRED' })
  assert.deepEqual(await adapter.reconcile(payload), { state: 'MATCHED' })
  assert.equal(calls.filter(([kind]) => kind === 'insert').length, 1)
  assert.equal(calls.filter(([kind]) => kind === 'update').length, 1)
  assert.deepEqual(await adapter.reconcile({ ...payload, status: 'CANCELLED' }), { state: 'REPAIRED' })
  assert.deepEqual(await adapter.reconcile({ ...payload, status: 'CANCELLED' }), { state: 'MATCHED' })
})

test('authentication, rate limit, ambiguous identity and unexpected responses fail closed', async () => {
  const { adapter, state, events } = fake()
  events.get = async () => { throw Object.assign(new Error('no token'), { code: 401 }) }
  await assert.rejects(() => adapter.get(calendarId, eventId), error => error.code === 'GOOGLE_AUTH_REQUIRED')
  events.get = async () => { throw Object.assign(new Error('quota'), { code: 429 }) }
  await assert.rejects(() => adapter.get(calendarId, eventId), error => error.code === 'GOOGLE_RATE_LIMIT')
  events.get = async () => { throw Object.assign(new Error('unavailable'), { code: 503 }) }
  await assert.rejects(() => adapter.get(calendarId, eventId), error => error.code === 'GOOGLE_UNAVAILABLE')
  events.get = async () => ({ data: state.get(eventId) })
  state.set(eventId, { id: eventId, extendedProperties: { private: { scheduleEventId: 'other' } } })
  await assert.rejects(() => adapter.get(calendarId, eventId), error => error.code === 'GOOGLE_AMBIGUOUS_IDENTITY')
  assert.throws(() => new ScheduleGoogleCalendarAdapter({ events, calendars: {}, allowedCalendarIds: [] }), CalendarDeliveryError)
  await assert.rejects(() => adapter.apply({ ...payload, calendarId: 'local:sector' }), error => error.code === 'GOOGLE_INVALID_INTENT')
})

test('selection is local by default and Google remains blocked even with approval flags until routing exists', () => {
  assert.ok(selectScheduleAdapter({ mode: 'local' }) instanceof ScheduleLocalCalendarAdapter)
  assert.throws(() => selectScheduleAdapter({}), /MODE_INVALID/)
  assert.throws(() => selectScheduleAdapter({ mode: 'google' }), /NOT_AUTHORIZED/)
  assert.throws(() => selectScheduleAdapter({ mode: 'google', googleEnabled: true, googleApproved: true }), /NOT_CONFIGURED/)
  assert.throws(() => scheduleWorkerConfig({ NODE_ENV: 'development', RABBITMQ_URL: 'amqp://127.0.0.1',
    SCHEDULE_DELIVERY_MODE: 'google' }), /local mode/)
  assert.throws(() => new ScheduleCalendarWorker({ adapter: fake().adapter }), /GOOGLE_DELIVERY_NOT_AUTHORIZED/)
})