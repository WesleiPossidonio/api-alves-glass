import { QueryTypes } from 'sequelize'
import Database from '../../database/index.js'

// Authoritative desired reader set; it does not grant Google permissions. The
// mapping of internal users to Google principals and remote revocation proof
// are deliberately absent until the external ACL integration is approved.
export function createScheduleCalendarAclService(database = Database) {
  return {
    async eligibleReaders(sectorId) {
      if (typeof sectorId !== 'string' || !/^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i.test(sectorId))
        throw new Error('GOOGLE_ACL_SECTOR_REQUIRED')
      // One statement gives the mapping gate and grants the same MVCC snapshot:
      // a mapping revoked between two separate reads must not yield readers.
      const rows = await database.connection.query(`SELECT
          EXISTS (SELECT 1 FROM schedule_sector_calendar_mappings
            WHERE sector_id=:sectorId AND state='PREPARED') AS prepared,
          COALESCE((SELECT array_agg(u.id ORDER BY u.id) FROM public.users u
            WHERE u.status_users='active' AND (u.role='admin' OR
              (u.role='user' AND EXISTS (SELECT 1 FROM public.user_sectors us
                WHERE us.user_id=u.id AND us.sector_id=:sectorId)))), ARRAY[]::uuid[]) AS readers`,
      { replacements: { sectorId }, type: QueryTypes.SELECT })
      if (rows.length !== 1 || rows[0].prepared !== true || !Array.isArray(rows[0].readers))
        throw new Error('GOOGLE_ACL_MAPPING_NOT_PREPARED')
      return rows[0].readers
    },
    async reconcile() {
      // No external principal mapping, ACL read-back or proven revocation.
      // Refuse to share calendars rather than mistake an internal grant for one.
      throw new Error('GOOGLE_ACL_REMOTE_VERIFICATION_REQUIRED')
    },
  }
}

export default createScheduleCalendarAclService()