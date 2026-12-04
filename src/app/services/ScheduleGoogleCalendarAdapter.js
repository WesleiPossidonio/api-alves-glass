// No credential loading or network access on import. Google mode is explicitly gated by the worker.
import { isDeepStrictEqual } from 'node:util'
const eventIdPattern = /^[0-9a-v]{5,1024}$/
const retryable = new Set([408, 429, 500, 502, 503, 504])

export class CalendarDeliveryError extends Error {
  constructor(code, { retry = true } = {}) {
    super(code)
    this.code = code
    this.retry = retry
  }
}

function errorCode(error) {
  const status = Number(error?.code ?? error?.response?.status)
  const reason = error?.errors?.[0]?.reason ?? error?.response?.data?.error?.errors?.[0]?.reason
  if (status === 401) return 'GOOGLE_AUTH_REQUIRED'
  if (status === 403 && /rateLimitExceeded|quotaExceeded|usageLimits|userRateLimitExceeded/.test(reason ?? '')) return 'GOOGLE_RATE_LIMIT'
  if (status === 403) return 'GOOGLE_ACCESS_DENIED'
  if (status === 412) return 'GOOGLE_ETAG_CONFLICT'
  if (status === 409) return 'GOOGLE_EVENT_CONFLICT'
  if (retryable.has(status)) return status === 429 ? 'GOOGLE_RATE_LIMIT' : 'GOOGLE_UNAVAILABLE'
  if (!status) return 'GOOGLE_UNCERTAIN'
  return 'GOOGLE_UNEXPECTED_RESPONSE'
}

function rethrow(error) {
  if (error instanceof CalendarDeliveryError) throw error
  const code = errorCode(error)
  throw new CalendarDeliveryError(code, { retry: !['GOOGLE_AUTH_REQUIRED', 'GOOGLE_ACCESS_DENIED',
    'GOOGLE_CALENDAR_NOT_ALLOWED', 'GOOGLE_UNEXPECTED_RESPONSE'].includes(code) })
}

function validPayload(payload) {
  if (!payload || typeof payload.calendarId !== 'string' || payload.calendarId.startsWith('local:') ||
    !eventIdPattern.test(payload.eventId ?? '') || typeof payload.title !== 'string' ||
    typeof payload.description !== 'string' || !/^\d{4}-/.test(payload.startsAt ?? '') ||
    !/^\d{4}-/.test(payload.endsAt ?? '') || !['CONFIRMED', 'CANCELLED'].includes(payload.status))
    throw new CalendarDeliveryError('GOOGLE_INVALID_INTENT', { retry: false })
  return payload
}

export class ScheduleGoogleCalendarAdapter {
  constructor({ events, calendars, allowedCalendarIds, requestTimeoutMs = 10000 } = {}) {
    if (!events || !calendars || !Array.isArray(allowedCalendarIds) || !allowedCalendarIds.length ||
      allowedCalendarIds.some(id => typeof id !== 'string' || !id || id.startsWith('local:')))
      throw new CalendarDeliveryError('GOOGLE_CONFIGURATION_REQUIRED', { retry: false })
    this.events = events
    this.calendars = calendars
    this.allowed = new Set(allowedCalendarIds)
    this.requestTimeoutMs = requestTimeoutMs
  }

  static async fromApplicationCredentials({ allowedCalendarIds, credentialPath } = {}) {
    if (!credentialPath || !allowedCalendarIds?.length)
      throw new CalendarDeliveryError('GOOGLE_CONFIGURATION_REQUIRED', { retry: false })
    const { google } = await import('googleapis')
    const auth = new google.auth.GoogleAuth({ keyFile: credentialPath,
      scopes: ['https://www.googleapis.com/auth/calendar.events',
        'https://www.googleapis.com/auth/calendar.calendars.readonly'] })
    const calendar = google.calendar({ version: 'v3', auth })
    return new ScheduleGoogleCalendarAdapter({ events: calendar.events, calendars: calendar.calendars, allowedCalendarIds })
  }

  assertCalendar(calendarId) {
    if (!this.allowed.has(calendarId)) throw new CalendarDeliveryError('GOOGLE_CALENDAR_NOT_ALLOWED', { retry: false })
  }

  async fetchEvent(calendarId, eventId) {
    this.assertCalendar(calendarId)
    if (!eventIdPattern.test(eventId ?? '')) throw new CalendarDeliveryError('GOOGLE_INVALID_EVENT_ID', { retry: false })
    try {
      const response = await this.events.get({ calendarId, eventId }, { timeout: this.requestTimeoutMs, retry: false })
      const event = response.data
      if (event?.id !== eventId || event?.extendedProperties?.private?.scheduleEventId !== eventId)
        throw new CalendarDeliveryError('GOOGLE_AMBIGUOUS_IDENTITY')
      return event
    } catch (error) {
      if (error instanceof CalendarDeliveryError || Number(error?.code ?? error?.response?.status) !== 404) rethrow(error)
      // A 404 may hide an inaccessible calendar. Prove the calendar itself is readable.
      try { await this.calendars.get({ calendarId }, { timeout: this.requestTimeoutMs, retry: false }) }
      catch (probeError) { rethrow(probeError) }
      return null
    }
  }

  async get(calendarId, eventId, { cancelledAsDeleted = false } = {}) {
    const event = await this.fetchEvent(calendarId, eventId)
    if (!event) return null
    // Google events.get may return a deleted non-recurring event as a cancelled
    // tombstone. Only a correlated tombstone is proof of this event's deletion;
    // a cancelled recurring exception or a tombstone without identity is not.
    if (event.status === 'cancelled') {
      if (event.recurringEventId || event.originalStartTime || event.recurrence)
        throw new CalendarDeliveryError('GOOGLE_AMBIGUOUS_IDENTITY')
      if (cancelledAsDeleted) return null
      throw new CalendarDeliveryError('GOOGLE_AMBIGUOUS_IDENTITY')
    }
    if (!event.start?.dateTime || !event.end?.dateTime || !event.extendedProperties?.private?.scheduleStatus ||
      !Number.isFinite(Date.parse(event.start.dateTime)) || !Number.isFinite(Date.parse(event.end.dateTime)))
      throw new CalendarDeliveryError('GOOGLE_AMBIGUOUS_IDENTITY')
    return { title: event.summary, description: event.description, colorId: event.colorId,
      startsAt: new Date(event.start.dateTime).toISOString(), endsAt: new Date(event.end.dateTime).toISOString(),
      status: event.extendedProperties.private.scheduleStatus, calendarId, eventId }
  }
  // A 404 alone is not evidence of the earlier DELETE. Return proof only for a
  // correlated, non-recurring tombstone; fetchEvent validates the private identity.
  async readDeleteTombstone(calendarId, eventId) {
    const event = await this.fetchEvent(calendarId, eventId)
    if (!event || event.status !== 'cancelled' || event.recurringEventId ||
      event.originalStartTime || event.recurrence) return false
    return true
  }

  async reconcile(input) {
    const payload = validPayload(input)
    const expected = payload.status === 'CANCELLED' ? null : payload
    const current = await this.get(payload.calendarId, payload.eventId)
    if (isDeepStrictEqual(current, expected)) return { state: 'MATCHED' }
    await this.apply(payload)
    const confirmed = await this.get(payload.calendarId, payload.eventId)
    if (!isDeepStrictEqual(confirmed, expected))
      throw new CalendarDeliveryError('GOOGLE_UNCERTAIN')
    return { state: 'REPAIRED' }
  }

  async apply(input) {
    const payload = validPayload(input)
    const { calendarId, eventId } = payload
    this.assertCalendar(calendarId)
    if (payload.status !== 'CANCELLED' && (!Number.isFinite(Date.parse(payload.startsAt)) ||
      !Number.isFinite(Date.parse(payload.endsAt)) || Date.parse(payload.startsAt) >= Date.parse(payload.endsAt)))
      throw new CalendarDeliveryError('GOOGLE_INVALID_INTENT', { retry: false })
    const event = await this.fetchEvent(calendarId, eventId)
    if (payload.status === 'CANCELLED') {
      if (!event) return
      try {
        await this.events.delete({ calendarId, eventId, sendUpdates: 'none' }, {
          headers: { 'If-Match': event.etag }, timeout: this.requestTimeoutMs, retry: false })
      } catch (error) { rethrow(error) }
      return
    }
    const resource = { id: eventId, summary: payload.title, description: payload.description,
      colorId: payload.colorId, start: { dateTime: new Date(payload.startsAt).toISOString() },
      end: { dateTime: new Date(payload.endsAt).toISOString() },
      extendedProperties: { private: { scheduleEventId: eventId, scheduleStatus: payload.status } } }
    try {
      if (event) await this.events.update({ calendarId, eventId, requestBody: resource, sendUpdates: 'none' }, {
        headers: { 'If-Match': event.etag }, timeout: this.requestTimeoutMs, retry: false })
      else await this.events.insert({ calendarId, requestBody: resource, sendUpdates: 'none' },
        { timeout: this.requestTimeoutMs, retry: false })
    } catch (error) {
      // 409 after an uncertain insert: only GET/compare can prove the effect; never allocate a new ID.
      if (!event && Number(error?.code ?? error?.response?.status) === 409) {
        if (isDeepStrictEqual(await this.get(calendarId, eventId), payload)) return
        throw new CalendarDeliveryError('GOOGLE_EVENT_CONFLICT')
      }
      rethrow(error)
    }
  }
}