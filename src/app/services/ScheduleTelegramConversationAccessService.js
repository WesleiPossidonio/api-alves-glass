import { QueryTypes } from 'sequelize'
import Database from '../../database/index.js'

// A lookup for the start of a conversation, NOT proof of Telegram origin or a
// grant for any subsequent read or mutation. Never return an internal user id.
export function createScheduleTelegramConversationAccessService(db = Database) {
  return {
    async check(telegramId) {
      if (typeof telegramId !== 'string' || !/^[1-9][0-9]{0,15}$/.test(telegramId) ||
        BigInt(telegramId) > BigInt(Number.MAX_SAFE_INTEGER)) return { allowed: false }
      const [row] = await db.connection.query(`SELECT 1 FROM schedule_telegram_bindings b
        JOIN public.users u ON u.id=b.user_id
        WHERE b.telegram_user_id=:telegramId AND b.revoked_at IS NULL
          AND u.role='user' AND u.status_users='active' AND u.telegram_access_enabled=true
          AND EXISTS (SELECT 1 FROM public.user_sectors us WHERE us.user_id=u.id)
        LIMIT 1`, { replacements: { telegramId }, type: QueryTypes.SELECT })
      return { allowed: !!row }
    },
  }
}

export default createScheduleTelegramConversationAccessService()