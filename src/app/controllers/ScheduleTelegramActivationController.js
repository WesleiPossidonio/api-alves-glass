import { randomUUID } from 'node:crypto'
import identity, { parseContactUpdate } from '../services/ScheduleTelegramIdentityService.js'

export async function requestTelegramActivation(request, response, next) {
  try {
    // n8n holds machine authority only; it cannot attest to Telegram authorship.
    if (!request.body || typeof request.body !== 'object' || Array.isArray(request.body) ||
      !/^[A-Za-z0-9_-]{43}$/.test(request.body.token ?? ''))
      return response.status(400).json({ error: { code: 'invalidInput', requestId: randomUUID() } })
    parseContactUpdate(request.body.update)
    const result = await identity.activate({ token: request.body.token, update: request.body.update })
    return response.json(result)
  } catch (error) {
    if (!error.status || error.status >= 500) return next(error)
    return response.status(error.status).json({ error: { code: error.code, requestId: randomUUID() } })
  }
}