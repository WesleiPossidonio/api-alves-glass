import { randomUUID } from 'node:crypto'
import service from '../services/ScheduleTelegramAccessService.js'
import invitations, { inviteConfig, invitationError } from '../services/ScheduleTelegramInviteService.js'
import Database from '../../database/index.js'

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