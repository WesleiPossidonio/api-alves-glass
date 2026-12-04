import assert from 'node:assert/strict'
import test from 'node:test'
import { parseScheduleInterval, overlapsScheduleInterval, validateScheduleType } from '../../../src/app/services/scheduleValidation.js'

test('only the three approved service types are recognized (installation remains gated at the use case)', () => {
  for (const type of ['VISIT', 'INSTALLATION', 'MAINTENANCE']) assert.equal(validateScheduleType(type), type)
  for (const type of ['OTHER', 'visit', '', null]) assert.throws(() => validateScheduleType(type), { code: 'invalidInput' })
})

test('semi-open intervals accept adjacency, nights, weekends and holidays', () => {
  const first = parseScheduleInterval('2026-12-24T23:00:00-03:00', '2026-12-25T01:00:00-03:00')
  const next = parseScheduleInterval('2026-12-25T01:00:00-03:00', '2026-12-25T02:00:00-03:00')
  assert.equal(overlapsScheduleInterval(first, next), false)
  assert.equal(overlapsScheduleInterval(next, first), false)
  assert.equal(overlapsScheduleInterval(first, parseScheduleInterval('2026-12-25T00:59:59-03:00', '2026-12-25T03:00:00-03:00')), true)
  assert.ok(parseScheduleInterval('2026-12-26T20:00:00-03:00', '2026-12-27T02:00:00-03:00'))
})

test('requires exact ISO instants with a valid São Paulo offset and increasing endpoints', () => {
  for (const [start, end] of [
    ['2026-12-24T10:00:00', '2026-12-24T11:00:00-03:00'],
    ['2026-12-24T10:00:00-02:00', '2026-12-24T11:00:00-02:00'],
    ['2026-02-30T10:00:00-03:00', '2026-03-01T11:00:00-03:00'],
    ['2026-12-24T10:00:00-03:00', '2026-12-24T10:00:00-03:00'],
    ['2026-12-24T11:00:00-03:00', '2026-12-24T10:00:00-03:00'],
    ['2026-12-24T10:00:00+25:00', '2026-12-24T11:00:00+25:00'],
  ]) assert.throws(() => parseScheduleInterval(start, end), { code: 'invalidTime' })
})

test('rejects nonexistent historical local time and offset mismatch across DST', () => {
  assert.throws(() => parseScheduleInterval('2018-11-04T00:30:00-03:00', '2018-11-04T02:00:00-02:00'), { code: 'invalidTime' })
  assert.throws(() => parseScheduleInterval('2018-02-17T23:30:00-02:00', '2018-02-18T00:30:00-02:00'), { code: 'invalidTime' })
  assert.ok(parseScheduleInterval('2018-02-17T23:30:00-02:00', '2018-02-17T23:30:00-03:00'))
})