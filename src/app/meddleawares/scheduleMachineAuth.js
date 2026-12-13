import { createHash, timingSafeEqual, randomUUID } from 'node:crypto'

export function createScheduleMachineAuth(env = process.env) {
  return (request, response, next) => {
    const configured = env.SCHEDULE_N8N_API_KEY
    const authorization = request.get('Authorization')
    const token = /^Bearer ([A-Za-z0-9_-]{32,256})$/.exec(authorization ?? '')?.[1]
    let authorized = false
    if (typeof configured === 'string' && /^[A-Za-z0-9_-]{32,256}$/.test(configured) && token) {
      const expected = createHash('sha256').update(configured).digest()
      const actual = createHash('sha256').update(token).digest()
      authorized = timingSafeEqual(expected, actual)
    }
    if (!authorized) return response.status(401).json({ error: { code: 'machineUnauthorized', requestId: randomUUID() } })
    request.scheduleMachine = 'n8n'
    return next()
  }
}