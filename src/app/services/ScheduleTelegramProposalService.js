import { createHash, randomBytes, randomUUID } from 'node:crypto'
import { QueryTypes } from 'sequelize'
import Database from '../../database/index.js'

const uuid = /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i
const telegramId = value => typeof value === 'string' && /^[1-9][0-9]{0,15}$/.test(value) &&
  BigInt(value) <= BigInt(Number.MAX_SAFE_INTEGER)
const messageId = value => Number.isSafeInteger(value) && value > 0
const fail = () => { throw Object.assign(new Error('proposalUnavailable'), { code: 'proposalUnavailable', status: 403 }) }
const hash = value => createHash('sha256').update(value).digest('hex')

// Internal preparation only. A machine-supplied chat/message is correlation data,
// never evidence that a human sent or accepted anything. Do NOT mount confirmation
// or this primitive on a machine route before independently verified ingress.
export function createScheduleTelegramProposalService(database = Database) {
  return {
    async prepare({ userId, sectorId, chatId, messageId: buttonMessageId, action, appointmentId,
      appointmentVersion, ttlSeconds = 300 }) {
      if (!uuid.test(userId ?? '') || !uuid.test(sectorId ?? '') || !telegramId(chatId) ||
        !messageId(buttonMessageId) || action !== 'CANCEL' ||
        !uuid.test(appointmentId ?? '') || !Number.isSafeInteger(appointmentVersion) ||
        appointmentVersion < 1 || !Number.isSafeInteger(ttlSeconds) || ttlSeconds < 60 || ttlSeconds > 900) fail()
      return database.connection.transaction(async transaction => {
        const [user] = await database.connection.query(`SELECT b.telegram_user_id FROM public.users u
          JOIN schedule_telegram_bindings b ON b.user_id=u.id
          WHERE u.id=:userId AND u.role='user' AND u.status_users='active'
            AND u.telegram_access_enabled=true AND b.revoked_at IS NULL FOR UPDATE OF u,b`,
        { replacements: { userId }, transaction, type: QueryTypes.SELECT })
        if (!user || String(user.telegram_user_id) !== chatId) fail()
        const [grant] = await database.connection.query(`SELECT 1 FROM public.user_sectors
          WHERE user_id=:userId AND sector_id=:sectorId FOR SHARE`,
        { replacements: { userId, sectorId }, transaction, type: QueryTypes.SELECT })
        if (!grant) fail()
        const [appointment] = await database.connection.query(`SELECT 1 FROM public.appointments
          WHERE id=:appointmentId AND sector_id=:sectorId AND version=:appointmentVersion AND status='CONFIRMED' FOR SHARE`,
        { replacements: { appointmentId, sectorId, appointmentVersion }, transaction, type: QueryTypes.SELECT })
        if (!appointment) fail()
        const payload = { sectorId, appointmentId }
        const token = randomBytes(32).toString('base64url')
        const id = randomUUID()
        await database.connection.query(`INSERT INTO schedule_telegram_proposals
          (id,user_id,action,payload,payload_hash,appointment_version,telegram_chat_id,
            telegram_message_id,token_hash,expires_at)
          VALUES (:id,:userId,:action,CAST(:payload AS jsonb),:payloadHash,:appointmentVersion,
            :chatId,:buttonMessageId,:tokenHash,now()+(:ttlSeconds * interval '1 second'))`,
        { replacements: { id, userId, action, payload: JSON.stringify(payload), payloadHash: hash(JSON.stringify(payload)),
          appointmentVersion, chatId, buttonMessageId, tokenHash: hash(token), ttlSeconds }, transaction })
        return { proposalId: id, action, appointmentId, appointmentVersion, token, expiresInSeconds: ttlSeconds }
      })
    },
  }
}

export default createScheduleTelegramProposalService()