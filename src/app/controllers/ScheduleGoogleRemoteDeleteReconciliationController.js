import { calendarCampaignConfig, createCampaignCalendarAdapter } from '../services/ScheduleGoogleCalendarCampaign.js'
import { reconcileRemoteDelete } from '../services/ScheduleGoogleRemoteDeleteReconciliation.js'

export function createGoogleRemoteDeleteReconciliationController({
  operationId = '40465f86-5a64-4b43-aa80-f3a77db10ba1',
  configFactory = calendarCampaignConfig, adapterFactory = createCampaignCalendarAdapter,
  reconcile = reconcileRemoteDelete,
} = {}) {
  return async function reconcileGoogleRemoteDelete(request, response, next) {
  try {
    if (request.params.operationId !== operationId ||
      request.body?.confirmation !== `CONFIRMO DELETE GOOGLE_REMOTE ${request.params.operationId}`)
      return response.status(403).json({ error: { code: 'reconciliationAuthorizationRequired' } })
    const config = configFactory()
    const adapter = await adapterFactory(config)
    const result = await reconcile({ actorId: request.userId,
      operationId: request.params.operationId, confirmation: request.body?.confirmation,
      adapter, config })
    return response.json(result)
  } catch (error) {
    if (error.status && error.status < 500) return response.status(error.status).json({ error: { code: error.code } })
    return next(error)
  }
  }
}

export const reconcileGoogleRemoteDelete = createGoogleRemoteDeleteReconciliationController()