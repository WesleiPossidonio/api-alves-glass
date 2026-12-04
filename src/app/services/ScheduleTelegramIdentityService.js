import { randomUUID, createHash } from 'node:crypto'
import { QueryTypes } from 'sequelize'
import Database from '../../database/index.js'
import { invitationError, normalizePhone } from './ScheduleTelegramInviteService.js'

const tokenHash = token => createHash('sha256').update(token).digest('hex')
const validId = id => (typeof id === 'number' && Number.isSafeInteger(id) && id > 0) ||
  (typeof id === 'string' && /^[1-9][0-9]{0,15}$/.test(id) && BigInt(id) <= BigInt(Number.MAX_SAFE_INTEGER))
const validUpdateId = id => (typeof id === 'number' && Number.isSafeInteger(id) && id >= 0) ||
  (typeof id === 'string' && /^(0|[1-9][0-9]{0,15})$/.test(id) && BigInt(id) <= BigInt(Number.MAX_SAFE_INTEGER))

// Accept only a minimal, raw contact update, never an identity extracted from IA text.
export function parseContactUpdate(update) {
  const message = update?.message
  if (!update || typeof update !== 'object' || Array.isArray(update) ||
    !validUpdateId(update.update_id) || !message || typeof message !== 'object' ||
    !Number.isSafeInteger(message.message_id) || message.message_id < 1 ||
    !validId(message.from?.id) || !validId(message.chat?.id) ||
    message.chat.type !== 'private' || String(message.chat.id) !== String(message.from.id) ||
    !validId(message.contact?.user_id) || String(message.contact.user_id) !== String(message.from.id) ||
    typeof message.contact.phone_number !== 'string')
    throw invitationError('invalidContact', 400)
  return { updateId: String(update.update_id), telegramId: String(message.from.id),
    phone: normalizePhone(message.contact.phone_number?.startsWith('+')
      ? message.contact.phone_number : `+${message.contact.phone_number ?? ''}`) }
}

export function createScheduleTelegramIdentityService(db = Database, verifyOrigin = async () => false) {
  return {
    // verifyOrigin must be supplied by an independently authenticated Telegram
    // ingress, NOT by n8n or the caller. Production defaults to deny.
    async activate({ token, update }) {
      if (!/^[A-Za-z0-9_-]{43}$/.test(token ?? '')) throw invitationError('invalidInvite', 400)
      const contact = parseContactUpdate(update)
      if (await verifyOrigin(update) !== true) throw invitationError('telegramOriginUnverified', 409)
      const connection = db.connection
      return connection.transaction(async transaction => {
        const [inviteLookup] = await connection.query(`SELECT user_id FROM schedule_telegram_invites
          WHERE token_hash=:hash`, { replacements: { hash: tokenHash(token) }, transaction, type: QueryTypes.SELECT })
        if (!inviteLookup) throw invitationError('invalidInvite')
        // Same serialization point as admin revoke and invitation creation.
        const user = await db.models.User.findByPk(inviteLookup.user_id,
          { transaction, lock: transaction.LOCK.UPDATE })
        if (!user || user.role !== 'user' || user.status_users !== 'active' || !user.telegram_access_enabled ||
          user.phone !== contact.phone) throw invitationError('invalidInvite')
        const [invite] = await connection.query(`SELECT id,phone_snapshot FROM schedule_telegram_invites
          WHERE token_hash=:hash AND user_id=:userId AND consumed_at IS NULL AND revoked_at IS NULL
            AND expires_at>now() FOR UPDATE`, { replacements: { hash: tokenHash(token), userId: user.id },
          transaction, type: QueryTypes.SELECT })
        if (!invite || invite.phone_snapshot !== contact.phone) throw invitationError('invalidInvite')
        // Unique telegram_user_id and update_id protect independent workers as well.
        const [conflict] = await connection.query(`SELECT user_id FROM schedule_telegram_bindings
          WHERE telegram_user_id=:telegramId OR update_id=:updateId FOR UPDATE`,
        { replacements: contact, transaction, type: QueryTypes.SELECT })
        if (conflict) throw invitationError('telegramIdentityConflict')
        const [prior] = await connection.query(`SELECT user_id,revoked_at FROM schedule_telegram_bindings
          WHERE user_id=:userId FOR UPDATE`, { replacements: { userId: user.id }, transaction, type: QueryTypes.SELECT })
        if (prior && prior.revoked_at === null) throw invitationError('telegramIdentityConflict')
        await connection.query(`INSERT INTO schedule_telegram_bindings
          (user_id,telegram_user_id,invite_id,update_id) VALUES (:userId,:telegramId,:inviteId,:updateId)
          ON CONFLICT (user_id) DO UPDATE SET telegram_user_id=EXCLUDED.telegram_user_id,
            invite_id=EXCLUDED.invite_id,update_id=EXCLUDED.update_id,activated_at=now(),revoked_at=NULL`,
        { replacements: { ...contact, userId: user.id, inviteId: invite.id }, transaction })
        await connection.query(`UPDATE schedule_telegram_invites SET consumed_at=now() WHERE id=:inviteId`,
          { replacements: { inviteId: invite.id }, transaction })
        await db.models.ScheduleAudit.create({ id: randomUUID(), actor_user_id: user.id,
          action: 'TELEGRAM_BINDING_ACTIVATED', metadata: { affectedUserId: user.id } }, { transaction })
        return { activated: true }
      }).catch(error => {
        if (error?.parent?.code === '23505') throw invitationError('telegramIdentityConflict')
        throw error
      })
    },
  }
}

export default createScheduleTelegramIdentityService()