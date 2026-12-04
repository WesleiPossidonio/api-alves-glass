import { randomUUID } from 'node:crypto'
import { appointmentService } from '../services/AppointmentService.js'
import { scheduleBatchService } from '../services/ScheduleBatchService.js'

const errorStatus = { invalidInput: 400, invalidTime: 422, invalidAddress: 422,
  installationAddressUnavailable: 409, resourceConflict: 409, blockConflict: 409, invalidTransition: 409,
  idempotencyConflict: 409, appointmentNotFound: 404, serviceOrderNotFound: 404,
  ineligibleParticipant: 422, forbidden: 403, versionRequired: 428,
  idempotencyKeyRequired: 428, versionMismatch: 412, previewExpired: 409,
  previewConfigurationRequired: 503 }

function handle(fn) {
  return async (request, response, next) => {
    try {
      if (request.method !== 'GET' && request.method !== 'HEAD' &&
        (!request.body || typeof request.body !== 'object' || Array.isArray(request.body))) {
        return response.status(400).json({ error: { code: 'invalidInput', message: 'invalidInput', requestId: randomUUID() } })
      }
      const result = await fn(request)
      if (result?.status && result?.body) {
        if (result.body.appointment) {
          const { id, version } = result.body.appointment
          response.set('ETag', `"schedule-${id}-${version}"`)
          if (result.status === 201) response.set('Location', `/schedule/appointments/${id}`)
        }
        return response.status(result.status).json(result.body)
      }
      if (result?.id && result?.version) response.set('ETag', `"schedule-${result.id}-${result.version}"`)
      return response.json(result?.id ? { appointment: result } : result)
    } catch (error) {
      const status = error.status ?? errorStatus[error.code]
      if (!status || (status >= 500 && error.code !== 'previewConfigurationRequired')) return next(error)
      return response.status(status).json({ error: { code: error.code, message: error.code, requestId: randomUUID() } })
    }
  }
}

export const scheduleController = {
  create: handle(req => appointmentService.create(req.body, req.userId, req.get('Idempotency-Key'))),
  show: handle(req => appointmentService.show(req.params.id, req.userId)),
  list: handle(req => appointmentService.list(req.query, req.userId)),
  availability: handle(req => appointmentService.availability({ ...req.query,
    participantIds: req.query.participantIds ? req.query.participantIds.split(',') : [],
    vehicleIds: req.query.vehicleIds ? req.query.vehicleIds.split(',') : [] }, req.userId)),
  patch: handle(req => appointmentService.change(req.params.id, req.userId, req.get('Idempotency-Key'), req.get('If-Match'), 'patch', req.body)),
  reschedule: handle(req => appointmentService.change(req.params.id, req.userId, req.get('Idempotency-Key'), req.get('If-Match'), 'reschedule', req.body)),
  cancel: handle(req => appointmentService.change(req.params.id, req.userId, req.get('Idempotency-Key'), req.get('If-Match'), 'cancel', req.body)),
  block: handle(req => appointmentService.block(req.body, req.userId)),
  blocks: handle(req => appointmentService.listBlocks(req.query, req.userId)),
  removeBlock: handle(req => appointmentService.removeBlock(req.params.id, req.userId)),
  vehicles: handle(req => appointmentService.vehicles(req.userId, req.query)),
  addVehicle: handle(req => appointmentService.addVehicle(req.body, req.userId)),
  patchVehicle: handle(req => appointmentService.setVehicleState(req.params.id, req.body, req.userId, true)),
  setVehicleState: handle(req => appointmentService.setVehicleState(req.params.id, req.body, req.userId)),
  previewBatch: handle(req => scheduleBatchService.preview(req.body, req.userId, req.get('Idempotency-Key'))),
  showBatch: handle(req => scheduleBatchService.get(req.params.previewId, req.userId)),
  confirmBatch: handle(req => scheduleBatchService.confirm(req.params.previewId, req.userId,
    req.get('Idempotency-Key'), req.body)),
}