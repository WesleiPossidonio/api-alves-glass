import conversationAccess from '../services/ScheduleTelegramConversationAccessService.js'

export async function checkTelegramConversationAccess(request, response, next) {
  try {
    const body = request.body
    if (!body || typeof body !== 'object' || Array.isArray(body) ||
      Object.keys(body).length !== 1 || typeof body.telegramId !== 'string')
      return response.status(400).json({ error: { code: 'invalidInput' } })
    return response.json(await conversationAccess.check(body.telegramId))
  } catch (error) { return next(error) }
}