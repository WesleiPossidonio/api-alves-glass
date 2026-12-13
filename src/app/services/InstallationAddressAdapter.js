import { serviceOrderService } from './ServiceOrderService.js'

export async function resolveInstallationAddress(data, actorId, transaction) {
  const result = await serviceOrderService.resolveInstallationServiceOrder({
    serviceOrderId: data.serviceOrderId, actorId, sectorId: data.sectorId, transactionContext: transaction,
  })
  if (result.clientId !== data.clientId) {
    const error = new Error('serviceOrderNotFound')
    error.code = 'serviceOrderNotFound'
    error.status = 404
    throw error
  }
  return { ...data, address: result.executionAddress, addressSource: 'SERVICE_ORDER' }
}