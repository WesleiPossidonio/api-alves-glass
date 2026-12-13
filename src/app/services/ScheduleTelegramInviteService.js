import { randomBytes, randomUUID, createHash, createCipheriv, createDecipheriv } from 'node:crypto'
import { QueryTypes } from 'sequelize'
import Database from '../../database/index.js'

export const invitationError = (code, status = 409) => Object.assign(new Error(code), { code, status })
export function normalizePhone(value) {
  if (typeof value !== 'string' || !/^\+[0-9 ()-]+$/.test(value))
    throw invitationError('invalidPhone', 400)
  const normalized = `+${value.slice(1).replace(/[ ()-]/g, '')}`
  if (!/^\+[1-9][0-9]{7,14}$/.test(normalized)) throw invitationError('invalidPhone', 400)
  return normalized
}
export function inviteConfig(env = process.env) {
  const bot = env.SCHEDULE_TELEGRAM_BOT_USERNAME
  const ttl = Number(env.SCHEDULE_TELEGRAM_INVITE_TTL_SECONDS)
  const encryptionKey = env.SCHEDULE_TELEGRAM_INVITE_ENCRYPTION_KEY
  if (!/^[A-Za-z0-9_]{5,32}$/.test(bot ?? '') || !Number.isSafeInteger(ttl) || ttl < 60 || ttl > 604800 ||
    !/^[0-9a-fA-F]{64}$/.test(encryptionKey ?? ''))
    throw invitationError('telegramInviteNotConfigured', 409)
  return { bot, ttl, encryptionKey }
}
const hash = value => createHash('sha256').update(value).digest('hex')
export function sealToken(token, encryptionKey) {
  const iv = randomBytes(12)
  const cipher = createCipheriv('aes-256-gcm', Buffer.from(encryptionKey, 'hex'), iv)
  const payload = Buffer.concat([cipher.update(token, 'utf8'), cipher.final()])
  return Buffer.concat([iv, cipher.getAuthTag(), payload]).toString('base64url')
}
export function openToken(value, encryptionKey) {
  const blob = Buffer.from(value, 'base64url')
  const decipher = createDecipheriv('aes-256-gcm', Buffer.from(encryptionKey, 'hex'), blob.subarray(0, 12))
  decipher.setAuthTag(blob.subarray(12, 28))
  return Buffer.concat([decipher.update(blob.subarray(28)), decipher.final()]).toString('utf8')
}

export class ScheduleTelegramInviteService {
  constructor(db = Database) { this.db = db }
  // Internal-only primitive. Future trusted Telegram ingress must prove the sender's
  // own contact before calling; possession of this token is NOT authentication.
  async consumeVerified({ token, userId, transaction }) {
    if (!transaction || !/^[A-Za-z0-9_-]{43}$/.test(token ?? '')) throw invitationError('invalidInvite', 400)
    const [user] = await this.db.connection.query(`SELECT id FROM users WHERE id=:userId
      AND role='user' AND status_users='active' AND telegram_access_enabled=true FOR UPDATE`,
    { replacements: { userId }, transaction, type: QueryTypes.SELECT })
    if (!user) throw invitationError('invalidInvite')
    const [invite] = await this.db.connection.query(`UPDATE schedule_telegram_invites SET consumed_at=now()
      WHERE user_id=:userId AND token_hash=:tokenHash AND consumed_at IS NULL AND revoked_at IS NULL
        AND expires_at>now() RETURNING id`,
    { replacements: { userId, tokenHash: hash(token) }, transaction, type: QueryTypes.SELECT })
    if (!invite) throw invitationError('invalidInvite')
    return invite.id
  }
  async create({ user, key, transaction, config = inviteConfig() }) {
    if (!transaction || !user?.telegram_access_enabled || !user?.id || !key || key.length > 255)
      throw invitationError('invalidInvite', 400)
    const phone = normalizePhone(user.phone)
    const connection = this.db.connection
    const replacements = { userId: user.id, key }
    const existing = await connection.query(`SELECT o.id FROM schedule_telegram_invite_outbox o
      WHERE o.user_id=:userId AND o.idempotency_key=:key`, { replacements, transaction, type: QueryTypes.SELECT })
    if (existing.length) {
      const [current] = await connection.query(`SELECT 1 FROM schedule_telegram_invite_outbox o
        JOIN schedule_telegram_invites i ON i.id=o.invite_id
        WHERE o.id=:id AND i.revoked_at IS NULL AND i.consumed_at IS NULL AND i.expires_at>now()`,
      { replacements: { id: existing[0].id }, transaction, type: QueryTypes.SELECT })
      if (!current) throw invitationError('invalidInvite')
      return { queued: true, requestId: existing[0].id }
    }
    const [blocked] = await connection.query(`SELECT
      count(*) FILTER (WHERE state IN ('IN_FLIGHT','ACCEPTED_TECHNICAL','UNCERTAIN') AND started_at > now()-interval '24 hours')::integer AS used,
      count(*) FILTER (WHERE state IN ('IN_FLIGHT','ACCEPTED_TECHNICAL','UNCERTAIN') AND started_at > now()-interval '15 minutes')::integer AS recent,
      count(*) FILTER (WHERE state IN ('IN_FLIGHT','UNCERTAIN') OR
        (state='PENDING' AND EXISTS (SELECT 1 FROM schedule_telegram_invites i
          WHERE i.id=schedule_telegram_invite_outbox.invite_id AND i.revoked_at IS NULL
          AND i.consumed_at IS NULL AND i.expires_at>now())))::integer AS pending
      FROM schedule_telegram_invite_outbox WHERE user_id=:userId`,
    { replacements, transaction, type: QueryTypes.SELECT })
    if (blocked.pending || blocked.recent || blocked.used >= 3) throw invitationError('inviteRateLimited', 429)
    // Never put the bearer token in the admin response, audit or outbox envelope.
    await connection.query(`UPDATE schedule_telegram_invites SET revoked_at=now()
      WHERE user_id=:userId AND consumed_at IS NULL AND revoked_at IS NULL`, { replacements, transaction })
    const token = randomBytes(32).toString('base64url')
    const id = randomUUID(); const requestId = randomUUID()
    await connection.query(`INSERT INTO schedule_telegram_invites
      (id,user_id,token_hash,token_secret,phone_snapshot,expires_at)
      VALUES (:id,:userId,:hash,:secret,:phone,now()+(:ttl * interval '1 second'))`,
    { replacements: { ...replacements, id, hash: hash(token), secret: sealToken(token, config.encryptionKey), phone, ttl: config.ttl }, transaction })
    await connection.query(`INSERT INTO schedule_telegram_invite_outbox (id,invite_id,user_id,idempotency_key)
      VALUES (:requestId,:id,:userId,:key)`, { replacements: { ...replacements, id, requestId }, transaction })
    return { queued: true, requestId }
  }
  async revoke(userId, transaction) {
    if (!transaction) throw invitationError('invalidInvite', 400)
    await this.db.connection.query(`UPDATE schedule_telegram_invites SET revoked_at=now()
      WHERE user_id=:userId AND revoked_at IS NULL AND consumed_at IS NULL`, { replacements: { userId }, transaction })
    await this.db.connection.query(`UPDATE schedule_telegram_invite_outbox SET state='REVOKED', finished_at=now()
      WHERE user_id=:userId AND state IN ('PENDING','PRE_CALL_FAILED')`, { replacements: { userId }, transaction })
    await this.db.connection.query(`UPDATE schedule_telegram_bindings SET revoked_at=now()
      WHERE user_id=:userId AND revoked_at IS NULL`, { replacements: { userId }, transaction })
  }
}

export default new ScheduleTelegramInviteService()