import { randomUUID } from 'node:crypto'
import service from '../services/ScheduleTelegramAccessService.js'
import invitations, { inviteConfig, invitationError } from '../services/ScheduleTelegramInviteService.js'
import Database from '../../database/index.js'
import { QueryTypes } from 'sequelize'

const uuid = /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i

const handle = fn => async (request, response, next) => {
  try {
    if (!uuid.test(request.params.userId)) return response.status(400).json({ error: { code: 'invalidInput' } })
    const result = await fn(request)
    return response.json(result)
  } catch (error) {
    if (!error.status || error.status >= 500) return next(error)
    return response.status(error.status).json({ error: { code: error.code, message: error.code, requestId: randomUUID() } })
  }
}

export const scheduleTelegramAccessController = {
  get: handle(req => service.get(req.userId, req.params.userId)),
  status: handle(async req => Database.connection.transaction(async transaction => {
    // Reuse the administrative check; never expose phone, invite, token or provider payload.
    const access = await service.get(req.userId, req.params.userId, transaction)
    const [row] = await Database.connection.query(`SELECT o.state, i.expires_at, i.consumed_at, i.revoked_at
      FROM schedule_telegram_invite_outbox o JOIN schedule_telegram_invites i ON i.id=o.invite_id
      WHERE o.user_id=:userId ORDER BY o.created_at DESC,o.id DESC LIMIT 1`,
    { replacements: { userId: req.params.userId }, transaction, type: QueryTypes.SELECT })
    const [binding] = await Database.connection.query(`SELECT revoked_at FROM schedule_telegram_bindings
      WHERE user_id=:userId`, { replacements: { userId: req.params.userId }, transaction, type: QueryTypes.SELECT })
    return { ...access, bound: access.enabled && !!binding && binding.revoked_at === null,
      invitation: row ? { state: row.state,
        expired: new Date(row.expires_at) <= new Date(), consumed: row.consumed_at !== null,
        revoked: row.revoked_at !== null,
        // Provider HTTP acceptance is NOT proof of delivery.
        deliveryConfirmed: false } : null }
  })),
  enable: handle(req => service.set(req.userId, req.params.userId, true)),
  revoke: handle(req => service.set(req.userId, req.params.userId, false)),
  resend: handle(async req => {
    const key = req.get('Idempotency-Key')
    if (!key || key.length > 255) throw invitationError('idempotencyKeyRequired', 400)
    const config = inviteConfig()
    return Database.connection.transaction(async transaction => {
      const actor = await Database.models.User.findByPk(req.userId, { transaction, lock: transaction.LOCK.UPDATE })
      if (actor?.role !== 'admin' || actor.status_users !== 'active') throw invitationError('forbidden', 403)
      const user = await Database.models.User.findByPk(req.params.userId, { transaction, lock: transaction.LOCK.UPDATE })
      if (!user || user.role !== 'user') throw invitationError('userNotFound', 404)
      if (user.status_users !== 'active' || !user.telegram_access_enabled) throw invitationError('forbidden', 403)
      return invitations.create({ user, key, transaction, config })
    })
  }),
}