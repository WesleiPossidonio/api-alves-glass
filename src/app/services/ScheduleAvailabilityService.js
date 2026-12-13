import { scheduleRepository as repo } from './AppointmentService.js'

// The rejected command has already rolled back. Never store conflicting resource
// identifiers or data belonging to a different sector in this independent audit.
export async function auditRejectedAvailability(actorId, operation, error) {
  if (!['resourceConflict', 'blockConflict'].includes(error.code)) throw error
  await repo.transaction(transaction => repo.auditBatch(actorId, 'AVAILABILITY_REJECTED',
    { operation, code: error.code }, transaction))
  throw error
}