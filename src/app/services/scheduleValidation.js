const ISO_INSTANT = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})(?:\.(\d{1,3}))?(Z|([+-])(\d{2}):(\d{2}))$/
const localFormat = new Intl.DateTimeFormat('en-US', {
  timeZone: 'America/Sao_Paulo', year: 'numeric', month: '2-digit', day: '2-digit',
  hour: '2-digit', minute: '2-digit', second: '2-digit', hourCycle: 'h23',
})

export function validateScheduleType(value) {
  if (value !== 'VISIT' && value !== 'INSTALLATION' && value !== 'MAINTENANCE') {
    throw Object.assign(new Error('invalidInput'), { code: 'invalidInput' })
  }
  return value
}

function invalidTime() {
  return Object.assign(new Error('invalidTime'), { code: 'invalidTime' })
}

export function parseScheduleInstant(value) {
  if (typeof value !== 'string') throw invalidTime()
  const match = ISO_INSTANT.exec(value)
  if (!match) throw invalidTime()
  const [, year, month, day, hour, minute, second, fraction, zone, sign, offsetHour, offsetMinute] = match
  const offset = zone === 'Z' ? 0 : (sign === '+' ? 1 : -1) * (Number(offsetHour) * 60 + Number(offsetMinute))
  if (offsetHour && (Number(offsetHour) > 23 || Number(offsetMinute) > 59)) throw invalidTime()
  const local = Date.UTC(Number(year), Number(month) - 1, Number(day), Number(hour), Number(minute), Number(second), Number((fraction ?? '').padEnd(3, '0')))
  const raw = new Date(local)
  if (!Number.isFinite(local) || raw.getUTCFullYear() !== Number(year) || raw.getUTCMonth() + 1 !== Number(month) ||
    raw.getUTCDate() !== Number(day) || raw.getUTCHours() !== Number(hour) || raw.getUTCMinutes() !== Number(minute) ||
    raw.getUTCSeconds() !== Number(second)) throw invalidTime()
  const instant = new Date(local - offset * 60000)
  const parts = Object.fromEntries(localFormat.formatToParts(instant).map(({ type, value: part }) => [type, part]))
  if (Number(parts.year) !== Number(year) || Number(parts.month) !== Number(month) || Number(parts.day) !== Number(day) ||
    Number(parts.hour) !== Number(hour) || Number(parts.minute) !== Number(minute) || Number(parts.second) !== Number(second)) throw invalidTime()
  return instant
}

export function parseScheduleInterval(startsAt, endsAt) {
  const start = parseScheduleInstant(startsAt)
  const end = parseScheduleInstant(endsAt)
  if (start >= end) throw invalidTime()
  return { startsAt: start, endsAt: end }
}

export function overlapsScheduleInterval(a, b) {
  return a.startsAt < b.endsAt && b.startsAt < a.endsAt
}