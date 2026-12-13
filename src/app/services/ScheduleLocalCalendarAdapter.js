import { QueryTypes } from 'sequelize'
import Database from '../../database/index.js'

// Only a development/test simulator. Never used to represent a real Google receipt.
export class ScheduleLocalCalendarAdapter {
  constructor({ database = Database.connection } = {}) { this.database = database }

  async get(calendarId, eventId) {
    const rows = await this.database.query(`SELECT payload FROM schedule_local_calendar_effects
      WHERE calendar_id=:calendarId AND event_id=:eventId`, {
      replacements: { calendarId, eventId }, type: QueryTypes.SELECT,
    })
    return rows[0]?.payload ?? null
  }

  async apply(payload) {
    if (!payload?.calendarId?.startsWith('local:') || !payload.eventId) throw new Error('LOCAL_ADAPTER_ONLY')
    await this.database.query(`INSERT INTO schedule_local_calendar_effects (calendar_id,event_id,payload)
      VALUES (:calendarId,:eventId,CAST(:payload AS jsonb))
      ON CONFLICT (calendar_id,event_id) DO UPDATE SET payload=EXCLUDED.payload, updated_at=now()`, {
      replacements: { calendarId: payload.calendarId, eventId: payload.eventId,
        payload: JSON.stringify(payload.status === 'CANCELLED' ? null : payload) },
    })
  }
}