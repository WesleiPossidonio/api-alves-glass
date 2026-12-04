// Explicit test-only, in-memory stand-in for the Google Calendar API. No HTTP dependencies.
export class ScheduleGoogleRemoteFakeClient {
  constructor() {
    this.records = new Map()
    this.counts = { insert: 0, update: 0, delete: 0 }
    this.failGet = null
    this.failInsert = null
    this.events = {
      get: async ({ calendarId, eventId }) => {
        if (this.failGet) throw Object.assign(new Error('fake failure'), { code: this.failGet })
        const value = this.records.get(`${calendarId}:${eventId}`)
        if (!value) throw Object.assign(new Error('not found'), { code: 404 })
        return { data: value }
      },
      insert: async ({ calendarId, requestBody }) => {
        if (this.failInsert) throw Object.assign(new Error('fake failure'), { code: this.failInsert })
        this.counts.insert++
        this.records.set(`${calendarId}:${requestBody.id}`, { ...requestBody, etag: 'etag' })
      },
      update: async ({ calendarId, eventId, requestBody }) => {
        this.counts.update++
        this.records.set(`${calendarId}:${eventId}`, { ...requestBody, etag: 'etag' })
      },
      delete: async ({ calendarId, eventId }) => {
        this.counts.delete++
        this.records.delete(`${calendarId}:${eventId}`)
      },
    }
    this.calendars = { get: async () => ({ data: {} }) }
    Object.freeze(this.events)
    Object.freeze(this.calendars)
  }
}