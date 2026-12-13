import { QueryTypes } from 'sequelize'
import Database from '../../database/index.js'
import { inviteConfig, openToken } from './ScheduleTelegramInviteService.js'
import { ScheduleEvolutionInviteAdapter } from './ScheduleEvolutionInviteAdapter.js'

// One-shot processing: never reclaim IN_FLIGHT after a crash. Reconcile externally.
export class ScheduleTelegramInviteWorker {
  constructor({ db = Database, adapter, config } = {}) {
    this.db = db
    this.adapter = adapter
    this.config = config
  }
  async process(requestId) {
    const config = this.config ?? inviteConfig()
    if (!this.adapter) throw new Error('EVOLUTION_ADAPTER_REQUIRED')
    const connection = this.db.connection
    const payload = await connection.transaction(async transaction => {
      const [entry] = await connection.query(`SELECT user_id FROM schedule_telegram_invite_outbox WHERE id=:id`,
        { replacements: { id: requestId }, type: QueryTypes.SELECT, transaction })
      if (!entry) return null
      const [user] = await connection.query(`SELECT id,phone,telegram_access_enabled,status_users
        FROM users WHERE id=:userId FOR UPDATE`, { replacements: { userId: entry.user_id }, type: QueryTypes.SELECT, transaction })
      const [row] = await connection.query(`SELECT o.id,o.state,i.id AS invite_id,i.token_secret,i.phone_snapshot
        FROM schedule_telegram_invite_outbox o JOIN schedule_telegram_invites i ON i.id=o.invite_id
        WHERE o.id=:id AND i.revoked_at IS NULL AND i.consumed_at IS NULL AND i.expires_at>now()
        FOR UPDATE OF o,i`, { replacements: { id: requestId }, type: QueryTypes.SELECT, transaction })
      if (!row || row.state !== 'PENDING' || !user?.telegram_access_enabled || user.status_users !== 'active' ||
        user.phone !== row.phone_snapshot) return null
      const [counts] = await connection.query(`SELECT
        count(*) FILTER (WHERE started_at > now()-interval '24 hours')::integer AS used,
        count(*) FILTER (WHERE started_at > now()-interval '15 minutes')::integer AS recent
        FROM schedule_telegram_invite_outbox WHERE user_id=:userId AND state IN ('IN_FLIGHT','UNCERTAIN','ACCEPTED_TECHNICAL')`,
      { replacements: { userId: entry.user_id }, type: QueryTypes.SELECT, transaction })
      if (counts.recent || counts.used >= 3) return null
      const token = openToken(row.token_secret, config.encryptionKey)
      const link = `https://t.me/${config.bot}?start=${token}`
      // Fail-fast transport configuration before reserving a submitted attempt.
      if (!this.adapter.baseUrl || !this.adapter.instance || !this.adapter.apiKey) return null
      await connection.query(`UPDATE schedule_telegram_invite_outbox SET state='IN_FLIGHT',started_at=now() WHERE id=:id`,
        { replacements: { id: requestId }, transaction })
      return { number: user.phone.slice(1), link }
    })
    if (!payload) return 'NOT_SENT'
    // Hold the user's row lock across the network effect so a concurrent revoke
    // cannot commit between the final authorization check and submission.
    return connection.transaction(async transaction => {
      const [entry] = await connection.query(`SELECT user_id FROM schedule_telegram_invite_outbox WHERE id=:id`,
        { replacements: { id: requestId }, type: QueryTypes.SELECT, transaction })
      const [user] = await connection.query(`SELECT telegram_access_enabled,status_users,phone FROM users
        WHERE id=:userId FOR UPDATE`, { replacements: { userId: entry.user_id }, type: QueryTypes.SELECT, transaction })
      const [valid] = await connection.query(`SELECT o.id FROM schedule_telegram_invite_outbox o
        JOIN schedule_telegram_invites i ON i.id=o.invite_id WHERE o.id=:id AND o.state='IN_FLIGHT'
        AND i.revoked_at IS NULL AND i.consumed_at IS NULL AND i.expires_at>now()`,
      { replacements: { id: requestId }, type: QueryTypes.SELECT, transaction })
      if (!valid || !user.telegram_access_enabled || user.status_users !== 'active' ||
        user.phone?.slice(1) !== payload.number) {
        await connection.query(`UPDATE schedule_telegram_invite_outbox SET state='REVOKED',finished_at=now()
          WHERE id=:id AND state='IN_FLIGHT'`, { replacements: { id: requestId }, transaction })
        return 'NOT_SENT'
      }
      let state
      try {
        await this.adapter.send(payload)
        state = 'ACCEPTED_TECHNICAL'
      } catch (error) {
        state = error.submitted === false ? 'PRE_CALL_FAILED' : 'UNCERTAIN'
      }
      await connection.query(`UPDATE schedule_telegram_invite_outbox SET state=:state,finished_at=now()
        WHERE id=:id AND state='IN_FLIGHT'`, { replacements: { id: requestId, state }, transaction })
      return state
    })
  }
  async processBatch(limit = 20) {
    const rows = await this.db.connection.query(`SELECT id FROM schedule_telegram_invite_outbox
      WHERE state='PENDING' ORDER BY created_at,id LIMIT :limit`,
    { replacements: { limit: Math.min(20, Math.max(1, limit)) }, type: QueryTypes.SELECT })
    return Promise.all(rows.map(row => this.process(row.id)))
  }
}

// Deliberate opt-in: no default process starts sending messages.
export function createConfiguredTelegramInviteWorker(env = process.env) {
  if (env.SCHEDULE_WHATSAPP_DELIVERY_APPROVED !== '1') throw new Error('WHATSAPP_DELIVERY_NOT_AUTHORIZED')
  const config = inviteConfig(env)
  if (!env.SCHEDULE_EVOLUTION_URL || !env.SCHEDULE_EVOLUTION_INSTANCE || !env.SCHEDULE_EVOLUTION_API_KEY)
    throw new Error('EVOLUTION_SEND_NOT_CONFIGURED')
  return new ScheduleTelegramInviteWorker({ config, adapter: new ScheduleEvolutionInviteAdapter({
    baseUrl: env.SCHEDULE_EVOLUTION_URL, instance: env.SCHEDULE_EVOLUTION_INSTANCE,
    apiKey: env.SCHEDULE_EVOLUTION_API_KEY,
  }) })
}

if (process.argv[1] && import.meta.url === new URL(`file://${process.argv[1]}`).href) {
  try {
    const worker = createConfiguredTelegramInviteWorker()
    const controller = new AbortController()
    process.once('SIGINT', () => controller.abort())
    process.once('SIGTERM', () => controller.abort())
    while (!controller.signal.aborted) {
      try { await worker.processBatch() }
      catch { console.error('telegram.invite.worker.cycle_failed') }
      await new Promise(resolve => {
        const timer = setTimeout(resolve, 1000)
        controller.signal.addEventListener('abort', () => { clearTimeout(timer); resolve() }, { once: true })
      })
    }
    await Database.connection.close()
  } catch {
    console.error('telegram.invite.worker.not_authorized_or_configured')
    process.exitCode = 1
  }
}