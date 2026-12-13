import test from 'node:test'
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { resetAuthRateLimit } from '../../../src/app/meddleawares/authRateLimit.js'

test('template CAS/admin, sync visibility and authorized immutable presentation refresh over HTTP', {
  skip: process.env.RUN_POSTGRES_SCHEDULE_DELIVERY !== '1',
}, async () => {
  const ephemeral = process.env.T039_EPHEMERAL_POSTGRES_APPROVED === '1' &&
    process.env.DB_HOST === '127.0.0.1' && process.env.DB_PORT === '55439' &&
    process.env.DB_DATABASE === 'feature006_t039_ephemeral'
  assert.ok(ephemeral || process.env.DB_DATABASE === 'feature006_test')
  resetAuthRateLimit()
  const { default: app } = await import('../../../src/app.js')
  const { default: db } = await import('../../../src/database/index.js')
  const m = db.models
  const suffix = randomUUID()
  const password = `schedule-${suffix}`
  let server
  try {
    const sector = await m.Sector.create({ name: suffix, code: `H${suffix.slice(0, 8)}` })
    const admin = await m.User.create({ name: `Admin ${suffix}`, email: `admin-${suffix}@example.test`, password, role: 'admin' })
    const member = await m.User.create({ name: `Member ${suffix}`, email: `member-${suffix}@example.test`, password, role: 'user' })
    const outsider = await m.User.create({ name: `Outsider ${suffix}`, email: `outsider-${suffix}@example.test`, password, role: 'user' })
    await m.UserSector.create({ user_id: member.id, sector_id: sector.id, granted_by: admin.id })
    const client = await m.Client.create({ name: `Client ${suffix}`, email: `client-${suffix}@example.test`,
      phone: '123', cep: '00000', rua: 'Rua', number_house: '1', bairro: 'Centro', cidade: 'SP', uf: 'SP' })
    server = app.listen(0, '127.0.0.1')
    await new Promise(resolve => server.once('listening', resolve))
    const base = `http://127.0.0.1:${server.address().port}`
    const login = async email => {
      const res = await fetch(`${base}/session/user`, { method: 'POST', headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ email, password }) })
      assert.equal(res.status, 200)
      return Object.fromEntries(res.headers.getSetCookie().map(s => s.split(';')[0].split('=')))
    }
    const jars = { admin: await login(admin.email), member: await login(member.email), outsider: await login(outsider.email) }
    const req = (who, path, method = 'GET', body, headers = {}) => {
      const jar = jars[who]
      return fetch(`${base}${path}`, { method,
        headers: { cookie: Object.entries(jar).map(([k, v]) => `${k}=${v}`).join('; '),
          origin: 'http://localhost:5173', 'x-csrf-token': jar.csrf_token, 'content-type': 'application/json', ...headers },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }) })
    }
    assert.equal((await req('member', '/schedule/template')).status, 403)
    assert.equal((await req('outsider', '/schedule/template')).status, 403)
    const template = { name: 'Agenda', titleFormat: '{serviceType} {clientName}',
      descriptionFormat: '{address}\n{participants}', colors: { VISIT: '1', INSTALLATION: '2', MAINTENANCE: '3' } }
    const old = await req('admin', '/schedule/template')
    assert.equal(old.status, 200)
    const etag = old.headers.get('etag') ?? '"schedule-template-new-0"'
    assert.equal((await req('member', '/schedule/template', 'PUT', template,
      { 'Idempotency-Key': `${suffix}-member`, 'If-Match': etag })).status, 403)
    assert.equal((await req('admin', '/schedule/template', 'PUT', template,
      { 'Idempotency-Key': `${suffix}-origin`, 'If-Match': etag, origin: 'https://untrusted.example' })).status, 403)
    assert.equal((await req('admin', '/schedule/template', 'PUT', template,
      { 'Idempotency-Key': `${suffix}-csrf`, 'If-Match': etag, 'x-csrf-token': 'invalid' })).status, 403)
    assert.equal((await req('admin', '/schedule/template', 'PUT', template, { 'Idempotency-Key': suffix })).status, 428)
    assert.equal((await req('admin', '/schedule/template', 'PUT', template, { 'If-Match': etag })).status, 428)
    const put = await req('admin', '/schedule/template', 'PUT', template, { 'Idempotency-Key': suffix, 'If-Match': etag })
    assert.equal(put.status, 200, await put.clone().text())
    assert.equal((await req('admin', '/schedule/template', 'PUT', template,
      { 'Idempotency-Key': suffix, 'If-Match': etag })).status, 200)
    assert.equal((await req('admin', '/schedule/template', 'PUT', template,
      { 'Idempotency-Key': `${suffix}-stale`, 'If-Match': etag })).status, 412)
    assert.equal(await m.CalendarTemplate.count({ where: { company_scope: 'CURRENT', active: true } }), 1)
    const current = await req('admin', '/schedule/template')
    assert.equal(current.status, 200)
    assert.equal(current.headers.get('etag'), put.headers.get('etag'))
    assert.equal((await current.json()).version, (await put.clone().json()).version)
    const payload = { sectorId: sector.id, clientId: client.id, type: 'VISIT', address: { street: 'Rua' },
      startsAt: '2026-12-10T10:00:00-03:00', endsAt: '2026-12-10T11:00:00-03:00',
      participantIds: [member.id], vehicleIds: [] }
    const created = await req('member', '/schedule/appointments', 'POST', payload, { 'Idempotency-Key': `${suffix}-create` })
    assert.equal(created.status, 201, await created.clone().text())
    const { appointment } = await created.json()
    const original = await m.CalendarOperation.findOne({ where: { appointment_id: appointment.id } })
    const operationsBeforeTemplateEdit = await m.CalendarOperation.count()
    const outboxBeforeTemplateEdit = await m.ScheduleOutbox.count()
    const updatedTemplate = { ...template, titleFormat: 'UPDATED {serviceType} {clientName}' }
    const edited = await req('admin', '/schedule/template', 'PUT', updatedTemplate,
      { 'Idempotency-Key': `${suffix}-edit`, 'If-Match': put.headers.get('etag') })
    assert.equal(edited.status, 200, await edited.clone().text())
    assert.equal(await m.CalendarTemplate.count({ where: { company_scope: 'CURRENT', active: true } }), 1)
    assert.equal(await m.CalendarOperation.count(), operationsBeforeTemplateEdit)
    assert.equal(await m.ScheduleOutbox.count(), outboxBeforeTemplateEdit)
    assert.equal((await m.CalendarOperation.findByPk(original.id)).state, original.state)
    assert.equal((await m.CalendarOperation.findByPk(original.id)).rendered_payload.title, original.rendered_payload.title)
    const listQuery = new URLSearchParams({ sectorId: sector.id, from: '2026-12-10T00:00:00-03:00',
      to: '2026-12-11T00:00:00-03:00' })
    assert.equal((await req('outsider', `/schedule/appointments?${listQuery}`)).status, 404)
    const listed = await req('member', `/schedule/appointments?${listQuery}`)
    assert.equal(listed.status, 200)
    assert.equal((await listed.json()).items.some(row => row.id === appointment.id), true)
    assert.equal((await req('outsider', `/schedule/appointments/${appointment.id}/sync`)).status, 404)
    const visibleSync = await req('member', `/schedule/appointments/${appointment.id}/sync`)
    assert.equal(visibleSync.status, 200)
    const syncBody = await visibleSync.json()
    assert.deepEqual(Object.keys(syncBody).sort(), ['operations', 'repairNeeded', 'state'])
    assert.deepEqual(syncBody.operations.map(op => Object.keys(op).sort()),
      [['attempts', 'errorCode', 'id', 'state']])
    assert.equal(JSON.stringify(syncBody).includes(client.name), false)
    assert.equal(JSON.stringify(syncBody).includes(password), false)
    assert.equal(JSON.stringify(syncBody).includes('Rua'), false)
    await m.UserSector.destroy({ where: { user_id: member.id, sector_id: sector.id } })
    assert.equal((await req('member', `/schedule/appointments?${listQuery}`)).status, 404)
    assert.equal((await req('member', `/schedule/appointments/${appointment.id}/sync`)).status, 404)
    await m.UserSector.create({ user_id: member.id, sector_id: sector.id, granted_by: admin.id })
    assert.equal((await req('outsider', `/schedule/appointments/${appointment.id}/refresh-presentation`, 'POST', {},
      { 'Idempotency-Key': `${suffix}-outsider`, 'If-Match': created.headers.get('etag') })).status, 403)
    assert.equal((await req('member', `/schedule/appointments/${appointment.id}/refresh-presentation`, 'POST', {},
      { 'Idempotency-Key': `${suffix}-missing` })).status, 428)
    const refresh = await req('member', `/schedule/appointments/${appointment.id}/refresh-presentation`, 'POST', {},
      { 'Idempotency-Key': `${suffix}-refresh`, 'If-Match': created.headers.get('etag') })
    assert.equal(refresh.status, 200, await refresh.clone().text())
    const refreshed = await refresh.json()
    assert.equal(refreshed.appointment.version, 2)
    assert.equal(refreshed.appointment.startsAt, appointment.startsAt)
    assert.equal(refreshed.appointment.endsAt, appointment.endsAt)
    assert.equal(refreshed.appointment.address.street, appointment.address.street)
    assert.deepEqual(refreshed.appointment.participantIds, appointment.participantIds)
    assert.deepEqual(refreshed.appointment.vehicleIds, appointment.vehicleIds)
    assert.equal(refreshed.appointment.clientId, appointment.clientId)
    assert.equal(refreshed.appointment.creatorUserId, appointment.creatorUserId)
    const second = await m.CalendarOperation.findOne({ where: { appointment_id: appointment.id, appointment_version: 2 } })
    assert.match(second.rendered_payload.title, /^UPDATED/)
    assert.equal((await m.CalendarOperation.findByPk(original.id)).rendered_payload.title, original.rendered_payload.title)
    assert.equal((await req('member', `/schedule/appointments/${appointment.id}/refresh-presentation`, 'POST', {},
      { 'Idempotency-Key': `${suffix}-refresh`, 'If-Match': created.headers.get('etag') })).status, 200)
    assert.equal(await m.ScheduleReservation.count({ where: { appointment_id: appointment.id, state: 'ACTIVE' } }), 1)
    assert.equal(await m.CalendarOperation.count({ where: { appointment_id: appointment.id } }), 2)
    assert.equal(await m.ScheduleOutbox.count({ where: { operation_id: [original.id, second.id] } }), 2)
    assert.equal((await req('member', `/schedule/appointments/${appointment.id}/refresh-presentation`, 'POST', {},
      { 'Idempotency-Key': `${suffix}-refresh-stale`, 'If-Match': created.headers.get('etag') })).status, 412)
    assert.equal(await m.ScheduleAudit.count({ where: { appointment_id: appointment.id, action: 'PRESENTATION_REFRESHED' } }), 1)
    const mutation = async (path, method, body, etag, key) => {
      const response = await req('member', `/schedule/appointments/${appointment.id}${path}`, method, body,
        { 'Idempotency-Key': `${suffix}-${key}`, 'If-Match': etag })
      assert.equal(response.status, 200, await response.clone().text())
      return response
    }
    const changed = await mutation('', 'PATCH', { address: { street: 'Nova rua' } },
      refresh.headers.get('etag'), 'address-update')
    const rescheduled = await mutation('/reschedule', 'POST', { startsAt: '2026-12-10T14:00:00-03:00',
      endsAt: '2026-12-10T15:00:00-03:00' }, changed.headers.get('etag'), 'time-update')
    await mutation('/cancel', 'POST', {}, rescheduled.headers.get('etag'), 'delete')
    const lifecycle = await m.CalendarOperation.findAll({ where: { appointment_id: appointment.id },
      order: [['appointment_version', 'ASC']] })
    assert.deepEqual(lifecycle.map(op => op.action), ['CREATE', 'REFRESH_PRESENTATION', 'UPDATE', 'UPDATE', 'DELETE'])
    assert.deepEqual(lifecycle.map(op => Number(op.appointment_version)), [1, 2, 3, 4, 5])
    assert.equal(new Set(lifecycle.map(op => op.rendered_payload.eventId)).size, 1)
    assert.equal(lifecycle[2].rendered_payload.description.includes('Nova rua'), true)
    assert.equal(new Date(lifecycle[3].rendered_payload.startsAt).toISOString(), new Date('2026-12-10T14:00:00-03:00').toISOString())
    assert.equal(lifecycle[4].rendered_payload.status, 'CANCELLED')
    assert.equal(lifecycle[4].state, 'PENDING')
    assert.equal(lifecycle[4].rendered_payload.description.includes(member.name), true)
    assert.deepEqual(lifecycle.slice(1).map(op => Number(op.template_version)), Array(4).fill(Number(second.template_version)))
    assert.equal(Number(original.template_version) + 1, Number(second.template_version))
    assert.equal(await m.ScheduleOutbox.count({ where: { operation_id: lifecycle.map(op => op.id) } }), 5)
    assert.equal((await m.CalendarOperation.findByPk(original.id)).rendered_payload.title, original.rendered_payload.title)
    const invalidPayload = { ...payload, startsAt: '2026-12-10T12:00:00-03:00',
      endsAt: '2026-12-10T13:00:00-03:00', participantIds: [] }
    const invalidCreate = await req('member', '/schedule/appointments', 'POST', invalidPayload,
      { 'Idempotency-Key': `${suffix}-invalid` })
    assert.equal(invalidCreate.status, 201, await invalidCreate.clone().text())
    const invalidId = (await invalidCreate.json()).appointment.id
    const broken = await m.CalendarOperation.findOne({ where: { appointment_id: invalidId } })
    const brokenOut = await m.ScheduleOutbox.findOne({ where: { operation_id: broken.id } })
    assert.equal(broken.state, 'REPAIR_NEEDED')
    assert.equal(broken.last_error_code, 'PRESENTATION_INVALID')
    assert.equal(broken.rendered_payload.title, undefined)
    assert.equal(brokenOut.status, 'REPAIR_NEEDED')
    assert.equal((await m.CalendarLink.findByPk(invalidId)).sync_state, 'ERROR')
    assert.equal(await m.ScheduleDeliveryReceipt.count({ where: { operation_id: broken.id } }), 0)
    const { ScheduleCalendarWorker } = await import('../../../src/app/services/ScheduleCalendarDeliveryService.js')
    const noExternal = new ScheduleCalendarWorker({ ...(ephemeral ? {} : { testOperationId: broken.id }),
      connections: { getRabbitConnection: () => { throw new Error('not allowed') } },
      adapter: { get: () => { throw new Error('invalid delivery attempted') },
        apply: () => { throw new Error('invalid delivery attempted') } } })
    assert.equal(await noExternal.process({ operationId: broken.id, messageEventId: brokenOut.message_event_id }), 'REPAIR_NEEDED')
    const repaired = await req('member', `/schedule/appointments/${invalidId}`, 'PATCH',
      { participantIds: [member.id] }, { 'Idempotency-Key': `${suffix}-repair`, 'If-Match': invalidCreate.headers.get('etag') })
    assert.equal(repaired.status, 200, await repaired.clone().text())
    const fixed = await m.CalendarOperation.findOne({ where: { appointment_id: invalidId, appointment_version: 2 } })
    assert.equal(fixed.state, 'PENDING')
    assert.equal((await m.CalendarLink.findByPk(invalidId)).sync_state, 'PENDING')
    assert.equal(fixed.rendered_payload.description.includes(member.name), true)
    assert.equal(fixed.rendered_payload.eventId, broken.rendered_payload.eventId)
    assert.equal(await noExternal.process({ operationId: broken.id, messageEventId: brokenOut.message_event_id }), 'REPAIR_NEEDED')
    assert.equal((await m.CalendarOperation.findByPk(broken.id)).state, 'REPAIR_NEEDED')
    // Simulate absence of the active row without updating the shared persisted template.
    const lookup = m.CalendarTemplate.findOne
    let missingTemplate
    try {
      m.CalendarTemplate.findOne = async () => null
      missingTemplate = await req('member', '/schedule/appointments', 'POST', {
        ...payload, startsAt: '2026-12-10T16:00:00-03:00',
        endsAt: '2026-12-10T17:00:00-03:00',
      }, { 'Idempotency-Key': `${suffix}-without-template` })
    } finally { m.CalendarTemplate.findOne = lookup }
    assert.equal(missingTemplate.status, 201, await missingTemplate.clone().text())
    const missingId = (await missingTemplate.json()).appointment.id
    const missingOp = await m.CalendarOperation.findOne({ where: { appointment_id: missingId } })
    assert.equal(missingOp.template_version, null)
    assert.equal(missingOp.state, 'REPAIR_NEEDED')
    assert.equal(missingOp.rendered_payload.title, undefined)
    assert.equal((await m.ScheduleOutbox.findOne({ where: { operation_id: missingOp.id } })).status, 'REPAIR_NEEDED')
    assert.equal((await m.CalendarLink.findByPk(missingId)).sync_state, 'ERROR')
    assert.equal(await m.ScheduleReservation.count({ where: { appointment_id: missingId, state: 'ACTIVE' } }), 1)
    const originalMissing = (await m.Appointment.findByPk(missingId)).get({ plain: true })
    const missingReservation = await m.ScheduleReservation.findOne({ where: { appointment_id: missingId } })
    const recovered = await req('member', `/schedule/appointments/${missingId}/refresh-presentation`, 'POST', {},
      { 'Idempotency-Key': `${suffix}-recover-missing`, 'If-Match': missingTemplate.headers.get('etag') })
    assert.equal(recovered.status, 200, await recovered.clone().text())
    assert.equal((await recovered.json()).appointment.version, 2)
    const recoveredOp = await m.CalendarOperation.findOne({ where: { appointment_id: missingId, appointment_version: 2 } })
    assert.equal(recoveredOp.state, 'PENDING')
    assert.equal(recoveredOp.rendered_payload.eventId, missingOp.rendered_payload.eventId)
    assert.equal(recoveredOp.rendered_payload.calendarId, missingOp.rendered_payload.calendarId)
    assert.equal(recoveredOp.rendered_payload.description.includes(member.name), true)
    assert.equal((await m.CalendarLink.findByPk(missingId)).sync_state, 'PENDING')
    assert.equal((await m.CalendarOperation.findByPk(missingOp.id)).state, 'REPAIR_NEEDED')
    assert.equal((await m.ScheduleOutbox.findOne({ where: { operation_id: missingOp.id } })).status, 'REPAIR_NEEDED')
    assert.equal(await m.ScheduleOutbox.count({ where: { operation_id: [missingOp.id, recoveredOp.id] } }), 2)
    const afterRecovery = (await m.Appointment.findByPk(missingId)).get({ plain: true })
    for (const field of ['starts_at', 'ends_at', 'address_snapshot', 'client_id', 'sector_id', 'creator_user_id']) {
      assert.deepEqual(afterRecovery[field], originalMissing[field], field)
    }
    assert.equal((await m.ScheduleReservation.findByPk(missingReservation.id)).resource_id, missingReservation.resource_id)
    assert.equal(await m.ScheduleReservation.count({ where: { appointment_id: missingId, state: 'ACTIVE' } }), 1)
    assert.equal((await req('member', `/schedule/appointments/${missingId}/refresh-presentation`, 'POST', {},
      { 'Idempotency-Key': `${suffix}-recover-missing`, 'If-Match': missingTemplate.headers.get('etag') })).status, 200)
    assert.equal((await req('member', `/schedule/appointments/${missingId}/refresh-presentation`, 'POST', {},
      { 'Idempotency-Key': `${suffix}-recover-stale`, 'If-Match': missingTemplate.headers.get('etag') })).status, 412)
    assert.equal(await m.CalendarOperation.count({ where: { appointment_id: missingId } }), 2)
    const localAdapter = { get: async () => null,
      apply: () => { throw new Error('stale delivery must not apply') } }
    const oldWorker = new ScheduleCalendarWorker({ ...(ephemeral ? {} : { testOperationId: original.id }),
      connections: { getRabbitConnection: () => { throw new Error('broker not used') } }, adapter: localAdapter })
    const oldOut = await m.ScheduleOutbox.findOne({ where: { operation_id: original.id } })
    assert.equal(await oldWorker.process({ operationId: original.id, messageEventId: oldOut.message_event_id }), 'OBSOLETE')
    assert.equal((await m.CalendarLink.findByPk(appointment.id)).last_confirmed_operation_id, null)
    const previous = await req('member', `/schedule/appointments/${appointment.id}/sync`)
    assert.equal(previous.status, 200)
    assert.equal(Number(second.template_version), Number(original.template_version) + 1)
    assert.equal(second.rendered_payload.eventId, original.rendered_payload.eventId)
    assert.equal((await m.CalendarOperation.findByPk(original.id)).rendered_payload.title, original.rendered_payload.title)
  } finally { if (server) await new Promise(resolve => server.close(resolve)) }
})