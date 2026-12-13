export class ScheduleAuthorizationError extends Error {
  constructor(code) {
    super(code)
    this.code = code
    this.status = code === 'appointmentNotFound' ? 404 : code === 'ineligibleParticipant' ? 422 : 403
  }
}

function deny(code) { throw new ScheduleAuthorizationError(code) }

const active = (user) => user?.status_users === 'active' && ['admin', 'user'].includes(user.role)

export function createScheduleAuthorizationService({ repository }) {
  return {
    async authorizeMutation({ actorId, sectorId, participantIds = [] }, transaction) {
      if (!transaction || !actorId || !sectorId || !Array.isArray(participantIds) ||
        participantIds.some(id => typeof id !== 'string' || !id)) deny('forbidden')
      const ids = [...new Set([actorId, ...participantIds])].sort()
      const users = await repository.lockUsers(ids, transaction)
      const grants = await repository.lockGrants(ids.map(userId => ({ userId, sectorId })), transaction)
      const byId = new Map(users.map(user => [user.id, user]))
      const member = new Set(grants.map(grant => `${grant.user_id}:${grant.sector_id}`))
      const actor = byId.get(actorId)
      if (!active(actor) || (actor.role !== 'admin' && !member.has(`${actorId}:${sectorId}`))) deny('forbidden')
      for (const id of participantIds) {
        const participant = byId.get(id)
        if (!active(participant) || participant.role !== 'user' || !member.has(`${id}:${sectorId}`)) deny('ineligibleParticipant')
      }
      return actor
    },
    async authorizeRead({ actorId, sectorId }, transaction) {
      if (!transaction || !actorId || !sectorId) deny('appointmentNotFound')
      const [actor] = await repository.lockUsers([actorId], transaction)
      if (!active(actor)) deny('appointmentNotFound')
      if (actor.role !== 'admin') {
        const grants = await repository.lockGrants([{ userId: actorId, sectorId }], transaction)
        if (!grants.some(grant => grant.user_id === actorId && grant.sector_id === sectorId)) deny('appointmentNotFound')
      }
      return actor
    },
  }
}