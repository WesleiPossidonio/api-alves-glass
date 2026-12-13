import { randomUUID } from 'node:crypto'
import Database from '../../database/index.js'
import inviteService, { inviteConfig } from './ScheduleTelegramInviteService.js'

const fail = (code, status) => {
  const error = new Error(code)
  error.code = code
  error.status = status
  throw error
}

export const createScheduleTelegramAccessService = (db = Database, invitations = db === Database ? inviteService : null) => ({
  // Telegram command handlers must call this in their own transaction before any operation.
  async authorize(userId, transaction) {
    if (!transaction) fail('forbidden', 403)
    const user = await db.models.User.findByPk(userId, { transaction, lock: transaction.LOCK.UPDATE })
    if (!user || user.role !== 'user' || user.status_users !== 'active' || user.telegram_access_enabled !== true) {
      fail('forbidden', 403)
    }
    return user
  },

  async get(actorId, userId, transaction) {
    const options = transaction ? { transaction, lock: transaction.LOCK.UPDATE } : {}
    const actor = await db.models.User.findByPk(actorId, { ...options, attributes: ['id', 'role', 'status_users'] })
    if (actor?.role !== 'admin' || actor.status_users !== 'active') fail('forbidden', 403)
    const target = await db.models.User.findByPk(userId, { ...options,
      attributes: ['id', 'role', 'status_users', 'telegram_access_enabled'],
    })
    if (!target || target.role !== 'user') fail('userNotFound', 404)
    return { userId: target.id, enabled: target.telegram_access_enabled === true }
  },

  async set(actorId, userId, enabled) {
    return db.connection.transaction(async transaction => {
      const actor = await db.models.User.findByPk(actorId, { transaction, lock: transaction.LOCK.UPDATE })
      if (actor?.role !== 'admin' || actor.status_users !== 'active') fail('forbidden', 403)
      const target = await db.models.User.findByPk(userId, { transaction, lock: transaction.LOCK.UPDATE })
      if (!target || target.role !== 'user') fail('userNotFound', 404)
      if (enabled && target.status_users !== 'active') fail('userNotActive', 409)
      if (target.telegram_access_enabled !== enabled) {
        await target.update({ telegram_access_enabled: enabled }, { transaction })
        if (!enabled) await invitations?.revoke(target.id, transaction)
        if (enabled && target.phone && invitations) {
          // No external call here. An enabled user without a trusted phone remains
          // enabled but cannot acquire an invitation until a phone is registered.
          try {
            await invitations.create({ user: target, key: `enable:${randomUUID()}`, transaction, config: inviteConfig() })
          } catch (error) {
            if (error.code !== 'telegramInviteNotConfigured') throw error
          }
        }
        await db.models.ScheduleAudit.create({
          id: randomUUID(), actor_user_id: actor.id,
          action: enabled ? 'TELEGRAM_ACCESS_ENABLED' : 'TELEGRAM_ACCESS_REVOKED',
          metadata: { affectedUserId: target.id },
        }, { transaction })
      }
      return { userId: target.id, enabled: target.telegram_access_enabled === true }
    })
  },
})

export default createScheduleTelegramAccessService()