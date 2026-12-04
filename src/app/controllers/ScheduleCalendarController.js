import { randomUUID } from 'node:crypto'
import { scheduleCalendarTemplateService as template } from '../services/ScheduleCalendarTemplateService.js'
import { scheduleCalendarOperationService as operation } from '../services/ScheduleCalendarOperationService.js'
import { scheduleDeliveryObservability } from '../services/ScheduleDeliveryObservabilityService.js'

const handle = (fn, etag = false) => async (req, res, next) => {
  try {
    const result = await fn(req)
    const body = result?.body ?? result
    if (etag) res.set('ETag', body?.id ? `"schedule-template-${body.id}-${body.version}"` : '"schedule-template-new-0"')
    if (body?.appointment) res.set('ETag', `"schedule-${body.appointment.id}-${body.appointment.version}"`)
    res.status(result?.status ?? 200).json(body)
  } catch (error) {
    if (!error.status || error.status >= 500) return next(error)
    res.status(error.status).json({ error: { code: error.code, message: error.code, requestId: randomUUID() } })
  }
}

export const scheduleCalendarController = {
  template: handle(req => template.get(req.userId), true),
  updateTemplate: handle(req => template.put(req.userId, req.get('If-Match'), req.get('Idempotency-Key'), req.body), true),
  sync: handle(req => operation.sync(req.params.id, req.userId)),
  deliveryObservability: handle(req => {
    const id = req.query.appointmentId
    if (id !== undefined && (typeof id !== 'string' ||
      !/^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i.test(id))) {
      const error = new Error('invalidInput')
      error.status = 400; error.code = 'invalidInput'
      throw error
    }
    return scheduleDeliveryObservability(id ?? null)
  }),
  refresh: handle(req => operation.refresh(req.params.id, req.userId, req.get('Idempotency-Key'), req.get('If-Match'), req.body)),
}