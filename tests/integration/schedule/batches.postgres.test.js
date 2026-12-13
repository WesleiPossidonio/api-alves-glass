import assert from 'node:assert/strict'
import test from 'node:test'
import { randomUUID } from 'node:crypto'

test('batch preview and atomic confirmation through real HTTP and PostgreSQL', {
  skip: process.env.RUN_POSTGRES_SCHEDULE_INTEGRATION !== '1',
}, async () => {
  const ephemeral = process.env.T036_EPHEMERAL_POSTGRES_APPROVED === '1' &&
    process.env.DB_DATABASE === 'feature006_t036_ephemeral' &&
    process.env.DB_HOST === '127.0.0.1' && process.env.DB_PORT === '55436'
  const t037 = process.env.T037_EPHEMERAL_POSTGRES_APPROVED === '1' &&
    process.env.DB_DATABASE === 'feature006_t037_ephemeral' &&
    process.env.DB_HOST === '127.0.0.1' && process.env.DB_PORT === '55437'
  assert.ok(ephemeral || t037 || (process.env.DB_DATABASE === 'feature006_test' && process.env.DB_PORT === '5433'))
  assert.equal(process.env.SCHEDULE_PREVIEW_TTL_SECONDS, '900') // test-only policy
  const { default: app } = await import('../../../src/app.js')
  const { default: db } = await import('../../../src/database/index.js')
  const m = db.models
  const suffix = randomUUID()
  const password = `batch-${suffix}`
  let server
  try {
    const sector = await m.Sector.create({ code: `B${suffix.slice(0, 8)}`, name: suffix })
    const forbiddenSector = await m.Sector.create({ code: `F${suffix.slice(0, 8)}`, name: `Forbidden ${suffix}` })
    const actor = await m.User.create({ name: `Batch actor ${suffix}`, email: `${suffix}@example.test`, password, role: 'user' })
    const other = await m.User.create({ name: `Batch other ${suffix}`, email: `other-${suffix}@example.test`, password, role: 'user' })
    const worker = await m.User.create({ name: `Batch worker ${suffix}`, email: `worker-${suffix}@example.test`, password, role: 'user' })
    const client = await m.Client.create({ name: `Batch client ${suffix}`, email: `client-${suffix}@example.test`,
      phone: '123', cep: '00000', rua: 'Rua', number_house: '1', bairro: 'Centro', cidade: 'SP', uf: 'SP' })
    if ((ephemeral || t037) && !await m.CalendarTemplate.findOne({ where: { company_scope: 'CURRENT', active: true } })) {
      await m.CalendarTemplate.create({ company_scope: 'CURRENT', active: true, version: 1,
        name: 'T036 local test template', title_format: '{serviceType} — {clientName}',
        description_format: '{address}\n{participants}\n{vehicle}',
        color_ids: { VISIT: '1', INSTALLATION: '2', MAINTENANCE: '3' }, updated_by: actor.id })
    }
    for (const user of [actor, other, worker]) await m.UserSector.create({ user_id: user.id, sector_id: sector.id, granted_by: actor.id })
    server = app.listen(0, '127.0.0.1')
    await new Promise(resolve => server.once('listening', resolve))
    const base = `http://127.0.0.1:${server.address().port}`
    const login = async email => {
      const response = await fetch(`${base}/session/user`, { method: 'POST', headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ email, password }) })
      assert.equal(response.status, 200)
      return Object.fromEntries(response.headers.getSetCookie().map(line => line.split(';')[0].split('=')))
    }
    const jars = [await login(actor.email), await login(other.email)]
    const request = (path, method = 'GET', body, key, jar = jars[0]) => fetch(`${base}${path}`, { method,
      headers: { 'content-type': 'application/json', origin: 'http://localhost:5173',
        cookie: Object.entries(jar).map(([k, v]) => `${k}=${v}`).join('; '),
        'x-csrf-token': jar.csrf_token, ...(key ? { 'Idempotency-Key': key } : {}) },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }) })
    const date = new Intl.DateTimeFormat('en-CA', { timeZone: 'America/Sao_Paulo', year: 'numeric', month: '2-digit', day: '2-digit' })
    const parts = Object.fromEntries(date.formatToParts(new Date()).map(({ type, value }) => [type, value]))
    const next = new Date(Date.UTC(Number(parts.year), Number(parts.month) - 1, Number(parts.day) + 1)).toISOString().slice(0, 10)
    const item = hour => ({ sectorId: sector.id, clientId: client.id, type: 'VISIT', address: { street: 'Rua lote' },
      startsAt: `${next}T${String(hour).padStart(2, '0')}:00:00-03:00`, endsAt: `${next}T${String(hour + 1).padStart(2, '0')}:00:00-03:00`,
      participantIds: [worker.id], vehicleIds: [] })
    const unauthorized = await request('/schedule/batches/previews', 'POST', { items: [item(7),
      { ...item(8), sectorId: forbiddenSector.id, participantIds: [] }] }, `${suffix}-sector-mixed`)
    assert.equal(unauthorized.status, 403)
    assert.equal(await m.Appointment.count({ where: { creator_user_id: actor.id,
      starts_at: [new Date(item(7).startsAt), new Date(item(8).startsAt)] } }), 0)
    const previewInput = { items: [item(9), { ...item(11), type: 'MAINTENANCE' }] }
    const clientBeforePreview = (await m.Client.findByPk(client.id)).get({ plain: true })
    const { batchNextDay } = await import('../../../src/app/services/ScheduleBatchService.js')
    assert.equal(batchNextDay(new Date(previewInput.items[0].startsAt)), true, JSON.stringify({ next, now: new Date() }))
    assert.equal((await fetch(`${base}/schedule/batches/previews`, { method: 'POST',
      headers: { 'content-type': 'application/json', origin: 'http://localhost:5173' },
      body: JSON.stringify(previewInput) })).status, 401)
    assert.equal((await fetch(`${base}/schedule/batches/previews`, { method: 'POST',
      headers: { 'content-type': 'application/json', origin: 'http://localhost:5173',
        cookie: Object.entries(jars[0]).map(([k, v]) => `${k}=${v}`).join('; ') },
      body: JSON.stringify(previewInput) })).status, 403)
    assert.equal((await fetch(`${base}/schedule/batches/previews`, { method: 'POST',
      headers: { 'content-type': 'application/json', origin: 'https://untrusted.example',
        cookie: Object.entries(jars[0]).map(([k, v]) => `${k}=${v}`).join('; '),
        'x-csrf-token': jars[0].csrf_token }, body: JSON.stringify(previewInput) })).status, 403)
    const missingKey = await request('/schedule/batches/previews', 'POST', previewInput)
    assert.equal(missingKey.status, 428, await missingKey.clone().text())
    const preview = await request('/schedule/batches/previews', 'POST', previewInput, `${suffix}-preview`)
    assert.equal(preview.status, 201, await preview.clone().text())
    const previewBody = await preview.json()
    const previewId = previewBody.previewId
    assert.equal(previewBody.conflicts.length, 0)
    assert.deepEqual((await m.Client.findByPk(client.id)).get({ plain: true }), clientBeforePreview)
    assert.equal(await m.Appointment.count({ where: { creator_user_id: actor.id,
      starts_at: [new Date(item(9).startsAt), new Date(item(11).startsAt)] } }), 0)
    assert.equal(await m.ScheduleReservation.count({ where: { resource_id: worker.id,
      starts_at: [new Date(item(9).startsAt), new Date(item(11).startsAt)] } }), 0)
    const previewReplay = await request('/schedule/batches/previews', 'POST', previewInput, `${suffix}-preview`)
    assert.equal(previewReplay.status, 201)
    assert.deepEqual(await previewReplay.json(), previewBody)
    const changedPreview = await request('/schedule/batches/previews', 'POST', { items: [item(8)] }, `${suffix}-preview`)
    assert.equal(changedPreview.status, 409)
    const installation = await request('/schedule/batches/previews', 'POST', { items: [{ ...item(8),
      type: 'INSTALLATION', serviceOrderId: randomUUID() }] }, `${suffix}-installation`)
    assert.equal(installation.status, 400) // an installation may not supply a manual address
    assert.equal(await m.Appointment.count({ where: { creator_user_id: actor.id,
      starts_at: new Date(item(8).startsAt) } }), 0)
    const invalidItem = await request('/schedule/batches/previews', 'POST', { items: [item(8),
      { ...item(10), address: undefined }] }, `${suffix}-invalid-item`)
    assert.equal(invalidItem.status, 422)
    assert.equal(await m.Appointment.count({ where: { creator_user_id: actor.id,
      starts_at: new Date(item(8).startsAt) } }), 0)
    const unavailableOrder = await request('/schedule/batches/previews', 'POST', { items: [item(8),
      { ...item(10), serviceOrderId: randomUUID() }] }, `${suffix}-unavailable-order`)
    assert.equal(unavailableOrder.status, 404)
    assert.equal(await m.Appointment.count({ where: { creator_user_id: actor.id,
      starts_at: [new Date(item(8).startsAt), new Date(item(10).startsAt)] } }), 0)
    const outside = await request('/schedule/batches/previews', 'POST', { items: [{ ...item(8),
      startsAt: '2026-01-01T08:00:00-03:00', endsAt: '2026-01-01T09:00:00-03:00' }] }, `${suffix}-outside`)
    assert.equal(outside.status, 422)
    const internal = await request('/schedule/batches/previews', 'POST', { items: [item(8), item(8)] }, `${suffix}-internal`)
    assert.equal(internal.status, 201)
    const internalId = (await internal.json()).previewId
    assert.equal((await request(`/schedule/batches/${internalId}/confirm`, 'POST', {}, `${suffix}-internal-confirm`)).status, 409)
    assert.equal((await m.ScheduleBatchPreview.findByPk(internalId)).status, 'OPEN')
    const expiring = await request('/schedule/batches/previews', 'POST', { items: [item(14)] }, `${suffix}-expiring`)
    assert.equal(expiring.status, 201)
    const expiringId = (await expiring.json()).previewId
    await m.ScheduleBatchPreview.update({ expires_at: new Date(Date.now() - 1000),
      created_at: new Date(Date.now() - 2000) }, { where: { id: expiringId } })
    assert.equal((await request(`/schedule/batches/${expiringId}/confirm`, 'POST', {}, `${suffix}-expired`)).status, 409)
    assert.equal((await m.ScheduleBatchPreview.findByPk(expiringId)).status, 'EXPIRED')
    assert.equal((await (await request(`/schedule/batches/${expiringId}`)).json()).status, 'EXPIRED')
    assert.equal((await m.ScheduleBatchPreview.findByPk(previewId)).status, 'OPEN')
    const delayed = await request('/schedule/batches/previews', 'POST', { items: [item(15), item(17)] }, `${suffix}-delayed`)
    assert.equal(delayed.status, 201)
    const delayedId = (await delayed.json()).previewId
    const occupied = await request('/schedule/appointments', 'POST', item(17), `${suffix}-occupy`)
    assert.equal(occupied.status, 201)
    assert.equal((await request(`/schedule/batches/${delayedId}/confirm`, 'POST', {}, `${suffix}-delayed-confirm`)).status, 409)
    assert.equal(await m.ScheduleReservation.count({ where: { resource_id: worker.id, starts_at: new Date(item(15).startsAt), state: 'ACTIVE' } }), 0)
    const vehicle = await m.ScheduleVehicle.create({ identifier: `BATCH-${suffix}`, operational_state: 'AVAILABLE', revision: 1 })
    const vehicleItem = { ...item(20), participantIds: [], vehicleIds: [vehicle.id] }
    const vehiclePreview = await request('/schedule/batches/previews', 'POST',
      { items: [vehicleItem] }, `${suffix}-vehicle-preview`)
    assert.equal(vehiclePreview.status, 201)
    const vehiclePreviewId = (await vehiclePreview.json()).previewId
    const vehicleOccupant = await request('/schedule/appointments', 'POST', vehicleItem, `${suffix}-vehicle-occupant`)
    assert.equal(vehicleOccupant.status, 201, await vehicleOccupant.clone().text())
    assert.equal((await request(`/schedule/batches/${vehiclePreviewId}/confirm`, 'POST', {},
      `${suffix}-vehicle-confirm`)).status, 409)
    assert.equal(await m.ScheduleReservation.count({ where: { resource_kind: 'VEHICLE', resource_id: vehicle.id,
      starts_at: new Date(vehicleItem.startsAt), state: 'ACTIVE' } }), 1)
    assert.equal((await m.ScheduleBatchPreview.findByPk(vehiclePreviewId)).status, 'OPEN')
    assert.ok(await m.ScheduleAudit.count({ where: { actor_user_id: actor.id, action: 'BATCH_CONFIRM_REJECTED' } }) >= 2)
    assert.equal(await m.Appointment.count({ where: { creator_user_id: actor.id,
      starts_at: [new Date(item(9).startsAt), new Date(item(11).startsAt)] } }), 0)
    assert.equal(await m.ScheduleReservation.count({ where: { resource_kind: 'USER', resource_id: worker.id,
      starts_at: [new Date(item(9).startsAt), new Date(item(11).startsAt)] } }), 0)
    assert.equal((await request(`/schedule/batches/${previewId}`, 'GET', undefined, undefined, jars[1])).status, 404)
    assert.equal((await request(`/schedule/batches/${previewId}/confirm`, 'POST', {}, `${suffix}-other`, jars[1])).status, 404)
    const rival = await request('/schedule/batches/previews', 'POST', previewInput, `${suffix}-rival`, jars[1])
    assert.equal(rival.status, 201)
    const rivalId = (await rival.json()).previewId
    const confirmations = await Promise.all([1, 2].map(n => request(`/schedule/batches/${previewId}/confirm`, 'POST', {}, `${suffix}-confirm${n}`)))
    assert.deepEqual(confirmations.map(r => r.status).sort(), [201, 409], await Promise.all(confirmations.map(r => r.clone().text())))
    const success = confirmations.find(r => r.status === 201)
    const confirmed = await success.json()
    assert.equal(confirmed.appointmentIds.length, 2)
    assert.equal(confirmed.sync, 'PENDING')
    assert.equal(await m.ScheduleReservation.count({ where: { appointment_id: confirmed.appointmentIds, state: 'ACTIVE' } }), 2)
    const operations = await m.CalendarOperation.findAll({ where: { appointment_id: confirmed.appointmentIds } })
    assert.equal(operations.length, 2)
    assert.equal(new Set(operations.map(operation => operation.appointment_id)).size, 2)
    assert.equal(new Set(operations.map(operation => operation.id)).size, 2)
    for (const operation of operations) {
      assert.equal(operation.action, 'CREATE')
      assert.equal(operation.actor_user_id, actor.id)
      const out = await m.ScheduleOutbox.findOne({ where: { operation_id: operation.id } })
      assert.ok(out)
      assert.equal(out.status, operation.state === 'PENDING' ? 'PENDING' : 'REPAIR_NEEDED')
      if (operation.state === 'PENDING') {
        assert.equal(operation.rendered_payload.description.includes(worker.name), true)
        assert.ok(Number(operation.template_version) > 0)
      } else assert.equal(operation.last_error_code, 'PRESENTATION_INVALID')
    }
    assert.equal(await m.ScheduleOutbox.count({ where: { operation_id: operations.map(row => row.id) } }), 2)
    // External delivery runs after local commit; a lost receipt for one event must not undo its sibling.
    if (ephemeral || t037) {
      const { ScheduleCalendarWorker } = await import('../../../src/app/services/ScheduleCalendarDeliveryService.js')
      const external = new Map()
      const adapter = {
        get: async (calendarId, eventId) => external.get(`${calendarId}:${eventId}`) ?? null,
        apply: async payload => { external.set(`${payload.calendarId}:${payload.eventId}`, payload) },
      }
      const deliverable = operations.filter(row => row.state === 'PENDING')
      assert.equal(deliverable.length, 2)
      const [firstOut, secondOut] = await Promise.all(deliverable.map(row =>
        m.ScheduleOutbox.findOne({ where: { operation_id: row.id } })))
      const envelope = (operation, out) => ({ provider: 'LOCAL', operationId: operation.id,
        messageEventId: out.message_event_id })
      const failedDelivery = new ScheduleCalendarWorker({ adapter,
        afterEffect: () => { throw new Error('injected-external-timeout') },
        connections: { getRabbitConnection: () => { throw new Error('BROKER_MUST_NOT_BE_USED') } } })
      await assert.rejects(failedDelivery.process(envelope(deliverable[0], firstOut)), /injected-external-timeout/)
      assert.equal(await new ScheduleCalendarWorker({ adapter,
        connections: { getRabbitConnection: () => { throw new Error('BROKER_MUST_NOT_BE_USED') } } })
        .process(envelope(deliverable[1], secondOut)), 'SYNCED')
      assert.equal((await m.CalendarOperation.findByPk(deliverable[0].id)).state, 'PENDING')
      assert.equal((await m.CalendarOperation.findByPk(deliverable[1].id)).state, 'SYNCED')
      assert.equal(await m.ScheduleDeliveryReceipt.count({ where: { message_event_id: firstOut.message_event_id } }), 0)
      assert.equal(await m.ScheduleDeliveryReceipt.count({ where: { message_event_id: secondOut.message_event_id } }), 1)
      assert.equal(await m.Appointment.count({ where: { id: confirmed.appointmentIds, status: 'CONFIRMED' } }), 2)
      assert.equal(await m.ScheduleReservation.count({ where: { appointment_id: confirmed.appointmentIds, state: 'ACTIVE' } }), 2)
    }
    const mixedPreview = await request('/schedule/batches/previews', 'POST',
      { items: [item(7), { ...item(8), participantIds: [] }] }, `${suffix}-presentation-preview`)
    assert.equal(mixedPreview.status, 201, await mixedPreview.clone().text())
    const mixedId = (await mixedPreview.json()).previewId
    const mixedConfirm = await request(`/schedule/batches/${mixedId}/confirm`, 'POST', {}, `${suffix}-presentation-confirm`)
    assert.equal(mixedConfirm.status, 201, await mixedConfirm.clone().text())
    const mixedAppointments = (await mixedConfirm.json()).appointmentIds
    const mixedOps = await m.CalendarOperation.findAll({ where: { appointment_id: mixedAppointments } })
    assert.equal(mixedOps.length, 2)
    const invalidOp = mixedOps.find(op => op.state === 'REPAIR_NEEDED')
    assert.ok(invalidOp)
    assert.equal(invalidOp.last_error_code, 'PRESENTATION_INVALID')
    assert.equal((await m.ScheduleOutbox.findOne({ where: { operation_id: invalidOp.id } })).status, 'REPAIR_NEEDED')
    assert.equal(await m.Appointment.count({ where: { id: mixedAppointments, status: 'CONFIRMED' } }), 2)
    assert.equal(await m.ScheduleReservation.count({ where: { appointment_id: mixedAppointments, state: 'ACTIVE' } }), 1)
    assert.equal((await request(`/schedule/batches/${rivalId}/confirm`, 'POST', {}, `${suffix}-rival-confirm`, jars[1])).status, 409)
    assert.equal((await m.ScheduleBatchPreview.findByPk(rivalId)).status, 'OPEN')
    const replay = await request(`/schedule/batches/${previewId}/confirm`, 'POST', {}, `${suffix}-confirm${confirmations.indexOf(success) + 1}`)
    assert.equal(replay.status, 201)
    assert.deepEqual(await replay.json(), confirmed)
    const stale = await request(`/schedule/batches/${previewId}/confirm`, 'POST', {}, `${suffix}-new`)
    assert.equal(stale.status, 409)
    assert.equal((await request(`/schedule/batches/${previewId}`)).status, 200)
    const rollbackPreviewResponse = await request('/schedule/batches/previews', 'POST', { items: [item(12), item(13)] }, `${suffix}-rollback`)
    assert.equal(rollbackPreviewResponse.status, 201)
    const rollbackId = (await rollbackPreviewResponse.json()).previewId
    let writes = 0
    const failSecond = () => { if (++writes === 2) throw new Error('injected-second-item-failure') }
    m.ScheduleReservation.addHook('beforeBulkCreate', 'schedule-batch-rollback-test', failSecond)
    try {
      const failed = await request(`/schedule/batches/${rollbackId}/confirm`, 'POST', {}, `${suffix}-rollback-confirm`)
      assert.equal(failed.status, 500)
    } finally {
      m.ScheduleReservation.removeHook('beforeBulkCreate', 'schedule-batch-rollback-test')
    }
    assert.equal(await m.Appointment.count({ where: { creator_user_id: actor.id,
      starts_at: [new Date(item(12).startsAt), new Date(item(13).startsAt)] } }), 0)
    assert.equal(await m.ScheduleReservation.count({ where: { resource_id: worker.id,
      starts_at: [new Date(item(12).startsAt), new Date(item(13).startsAt)] } }), 0)
    assert.equal((await m.ScheduleBatchPreview.findByPk(rollbackId)).status, 'OPEN')
    assert.equal(await m.ScheduleCommand.count({ where: { actor_user_id: actor.id,
      scope: `batch:confirm:${rollbackId}` } }), 0)
    assert.equal(await m.ScheduleAudit.count({ where: { actor_user_id: actor.id,
      action: 'BATCH_CONFIRMED', 'metadata.previewId': rollbackId } }), 0)
    const recovered = await request(`/schedule/batches/${rollbackId}/confirm`, 'POST', {}, `${suffix}-rollback-confirm`)
    assert.equal(recovered.status, 201)
    const concurrentA = await request('/schedule/batches/previews', 'POST', { items: [item(19)] }, `${suffix}-concurrent-a`)
    const concurrentB = await request('/schedule/batches/previews', 'POST', { items: [item(19)] }, `${suffix}-concurrent-b`, jars[1])
    assert.equal(concurrentA.status, 201)
    assert.equal(concurrentB.status, 201)
    const concurrentIdA = (await concurrentA.json()).previewId
    const concurrentIdB = (await concurrentB.json()).previewId
    const crossActorRace = await Promise.all([
      request(`/schedule/batches/${concurrentIdA}/confirm`, 'POST', {}, `${suffix}-race-a`),
      request(`/schedule/batches/${concurrentIdB}/confirm`, 'POST', {}, `${suffix}-race-b`, jars[1]),
    ])
    assert.deepEqual(crossActorRace.map(r => r.status).sort(), [201, 409],
      await Promise.all(crossActorRace.map(r => r.clone().text())))
    assert.equal(await m.ScheduleReservation.count({ where: { resource_id: worker.id,
      starts_at: new Date(item(19).startsAt), state: 'ACTIVE' } }), 1)
    const sameKeyPreview = await request('/schedule/batches/previews', 'POST', { items: [item(21)] }, `${suffix}-same-key-preview`)
    assert.equal(sameKeyPreview.status, 201)
    const sameKeyId = (await sameKeyPreview.json()).previewId
    const sameKey = await Promise.all([1, 2].map(() =>
      request(`/schedule/batches/${sameKeyId}/confirm`, 'POST', {}, `${suffix}-same-key`)))
    assert.deepEqual(sameKey.map(r => r.status), [201, 201])
    assert.deepEqual(await sameKey[0].json(), await sameKey[1].json())
    assert.equal(await m.ScheduleReservation.count({ where: { resource_id: worker.id,
      starts_at: new Date(item(21).startsAt), state: 'ACTIVE' } }), 1)
    if (t037) {
      const { serviceOrderService: os } = await import('../../../src/app/services/ServiceOrderService.js')
      const admin = await m.User.create({ name: `T037 admin ${suffix}`, email: `t037-admin-${suffix}@example.test`,
        password, role: 'admin' })
      for (const operation of ['CREATE', 'MANAGE_RESPONSIBILITY']) {
        await os.configurePermission({ userId: actor.id, sectorId: sector.id, operation,
          reason: 'T037 isolated HTTP/PostgreSQL acceptance' }, { id: admin.id, role: 'admin', type: 'user' })
      }
      const executionAddress = { cep: '12345-678', rua: 'Obra T037', number_house: '42',
        bairro: 'Centro', cidade: 'Curitiba', uf: 'PR', complemento: 'Bloco A' }
      const order = await os.register({ clientId: client.id, sectorId: sector.id,
        externalNumber: `T037-${suffix}`, dueAt: '2028-12-31T12:00:00Z', executionAddress,
        products: [{ name: 'Vidro', quantity: 1, measurements: { width: 100, height: 100 } }] },
      { id: actor.id, role: 'user', type: 'user' })
      const initialVersion = String((await m.ServiceOrder.findByPk(order.id)).operational_version)
      const install = hour => ({ ...item(hour), type: 'INSTALLATION', serviceOrderId: order.id,
        address: undefined, vehicleIds: [vehicle.id] })
      const mixedItems = [install(6), item(8)]
      const beforeMixed = await m.Appointment.count({ where: { starts_at: mixedItems.map(row => new Date(row.startsAt)) } })
      const mixed = await request('/schedule/batches/previews', 'POST', { items: mixedItems }, `${suffix}-t037-preview`)
      assert.equal(mixed.status, 201, await mixed.clone().text())
      const mixedBody = await mixed.json()
      assert.deepEqual(mixedBody.conflicts, [])
      assert.equal(await m.Appointment.count({ where: { starts_at: mixedItems.map(row => new Date(row.startsAt)) } }), beforeMixed)
      const mixedKey = `${suffix}-t037-confirm`
      const mixedResult = await request(`/schedule/batches/${mixedBody.previewId}/confirm`, 'POST', {}, mixedKey)
      assert.equal(mixedResult.status, 201, await mixedResult.clone().text())
      const committed = await mixedResult.json()
      assert.equal(committed.appointmentIds.length, 2)
      const [installationRow, visitRow] = await Promise.all(committed.appointmentIds.map(id => m.Appointment.findByPk(id)))
      assert.equal(installationRow.type, 'INSTALLATION')
      assert.equal(installationRow.service_order_id, order.id)
      assert.equal(installationRow.client_id, client.id)
      assert.equal(installationRow.sector_id, sector.id)
      assert.equal(installationRow.address_source, 'SERVICE_ORDER')
      assert.deepEqual(installationRow.address_snapshot, executionAddress)
      assert.equal(visitRow.type, 'VISIT')
      assert.equal(visitRow.address_source, 'DIRECT')
      assert.deepEqual(visitRow.address_snapshot, item(8).address)
      assert.equal(await m.ScheduleReservation.count({ where: { appointment_id: committed.appointmentIds,
        state: 'ACTIVE' } }), 3) // two participants, one vehicle
      assert.equal(await m.CalendarOperation.count({ where: { appointment_id: committed.appointmentIds } }), 2)
      assert.equal((await m.ScheduleBatchPreview.findByPk(mixedBody.previewId)).status, 'CONFIRMED')
      const unchanged = await m.ServiceOrder.findByPk(order.id)
      assert.equal(unchanged.functional_status, 'REGISTERED')
      assert.equal(unchanged.administrative_state, 'ACTIVE')
      assert.equal(String(unchanged.operational_version), initialVersion)
      assert.deepEqual(unchanged.execution_address, executionAddress)
      const replay = await request(`/schedule/batches/${mixedBody.previewId}/confirm`, 'POST', {}, mixedKey)
      assert.equal(replay.status, 201)
      assert.deepEqual(await replay.json(), committed)
      assert.equal(await m.Appointment.count({ where: { id: committed.appointmentIds } }), 2)
      assert.equal(await m.ScheduleReservation.count({ where: { appointment_id: committed.appointmentIds,
        state: 'ACTIVE' } }), 3)
      const changedAddressPreview = await request('/schedule/batches/previews', 'POST',
        { items: [install(2)] }, `${suffix}-t037-address-preview`)
      assert.equal(changedAddressPreview.status, 201, await changedAddressPreview.clone().text())
      const changedAddressId = (await changedAddressPreview.json()).previewId
      await os.updateExecutionAddress(order.id, { executionAddress: { ...executionAddress, rua: 'Nova obra' },
        expectedVersion: initialVersion }, { id: actor.id, role: 'user', type: 'user' })
      assert.deepEqual((await m.Appointment.findByPk(installationRow.id)).address_snapshot, executionAddress)
      const changedAddressConfirmation = await request(`/schedule/batches/${changedAddressId}/confirm`,
        'POST', {}, `${suffix}-t037-address-confirm`)
      assert.equal(changedAddressConfirmation.status, 201, await changedAddressConfirmation.clone().text())
      const changedAddressAppointment = await m.Appointment.findByPk(
        (await changedAddressConfirmation.json()).appointmentIds[0])
      assert.equal(changedAddressAppointment.address_source, 'SERVICE_ORDER')
      assert.deepEqual(changedAddressAppointment.address_snapshot, { ...executionAddress, rua: 'Nova obra' })

      const wrongClient = await request('/schedule/batches/previews', 'POST', { items: [item(18),
        { ...install(16), clientId: randomUUID() }] }, `${suffix}-t037-client`)
      assert.equal(wrongClient.status, 404, await wrongClient.clone().text())
      const wrongSector = await request('/schedule/batches/previews', 'POST', { items: [item(18),
        { ...install(16), sectorId: forbiddenSector.id, participantIds: [] }] }, `${suffix}-t037-sector`)
      assert.equal(wrongSector.status, 403, await wrongSector.clone().text())
      assert.equal(await m.Appointment.count({ where: { creator_user_id: actor.id,
        starts_at: new Date(item(16).startsAt) } }), 0)

      // First item can be written before the second fails; the DB transaction must undo both.
      const rollbackItems = [item(14), install(16)]
      const rollbackPreview = await request('/schedule/batches/previews', 'POST',
        { items: rollbackItems }, `${suffix}-t037-rollback-preview`)
      assert.equal(rollbackPreview.status, 201, await rollbackPreview.clone().text())
      const rollbackId = (await rollbackPreview.json()).previewId
      let itemWrites = 0
      m.ScheduleReservation.addHook('beforeBulkCreate', 't037-second-item', () => {
        if (++itemWrites === 2) throw new Error('t037-second-item-injected')
      })
      const rollbackKey = `${suffix}-t037-rollback-confirm`
      try {
        const rejected = await request(`/schedule/batches/${rollbackId}/confirm`, 'POST', {}, rollbackKey)
        assert.equal(rejected.status, 500, await rejected.clone().text())
        assert.equal(itemWrites, 2)
      } finally { m.ScheduleReservation.removeHook('beforeBulkCreate', 't037-second-item') }
      assert.equal(await m.Appointment.count({ where: { creator_user_id: actor.id,
        starts_at: rollbackItems.map(row => new Date(row.startsAt)) } }), 0)
      assert.equal(await m.ScheduleReservation.count({ where: { resource_id: worker.id,
        starts_at: rollbackItems.map(row => new Date(row.startsAt)), state: 'ACTIVE' } }), 0)
      assert.equal(await m.ScheduleCommand.count({ where: { actor_user_id: actor.id,
        scope: `batch:confirm:${rollbackId}` } }), 0)
      assert.equal((await m.ScheduleBatchPreview.findByPk(rollbackId)).status, 'OPEN')
      const retried = await request(`/schedule/batches/${rollbackId}/confirm`, 'POST', {}, rollbackKey)
      assert.equal(retried.status, 201, await retried.clone().text())
      assert.equal((await retried.json()).appointmentIds.length, 2)

      const invalidOrder = await os.register({ clientId: client.id, sectorId: sector.id,
        externalNumber: `T037-invalid-${suffix}`, dueAt: '2028-12-31T12:00:00Z', executionAddress,
        products: [{ name: 'Vidro', quantity: 1, measurements: { width: 100, height: 100 } }] },
      { id: actor.id, role: 'user', type: 'user' })
      const invalidItems = [item(4), { ...install(22), serviceOrderId: invalidOrder.id }]
      const invalidBaseline = await m.Appointment.count({ where: { creator_user_id: actor.id,
        starts_at: invalidItems.map(row => new Date(row.startsAt)) } })
      const invalidPreview = await request('/schedule/batches/previews', 'POST',
        { items: invalidItems }, `${suffix}-t037-invalid-preview`)
      assert.equal(invalidPreview.status, 201, await invalidPreview.clone().text())
      const invalidId = (await invalidPreview.json()).previewId
      await m.ServiceOrder.update({ functional_status: 'COMPLETED' }, { where: { id: invalidOrder.id } })
      const invalidConfirm = await request(`/schedule/batches/${invalidId}/confirm`, 'POST', {}, `${suffix}-t037-invalid-confirm`)
      assert.equal(invalidConfirm.status, 409, await invalidConfirm.clone().text())
      assert.equal(await m.Appointment.count({ where: { creator_user_id: actor.id,
        starts_at: invalidItems.map(row => new Date(row.startsAt)) } }), invalidBaseline)
      assert.equal(await m.ScheduleCommand.count({ where: { actor_user_id: actor.id,
        scope: `batch:confirm:${invalidId}` } }), 0)
      assert.equal((await m.ScheduleBatchPreview.findByPk(invalidId)).status, 'OPEN')

      const deniedPreview = await request('/schedule/batches/previews', 'POST',
        { items: [item(5), install(10)] }, `${suffix}-t037-revoke-preview`)
      assert.equal(deniedPreview.status, 201, await deniedPreview.clone().text())
      const deniedId = (await deniedPreview.json()).previewId
      const readGrant = await m.ServiceOrderOperationGrant.findOne({ where: { user_id: actor.id,
        sector_id: sector.id, operation: 'READ_INTERNAL' } })
      await os.revokePermission(readGrant.id, { reason: 'T037 revalidation before confirmation' },
        { id: admin.id, role: 'admin', type: 'user' })
      const denied = await request(`/schedule/batches/${deniedId}/confirm`, 'POST', {}, `${suffix}-t037-revoked`)
      assert.equal(denied.status, 404, await denied.clone().text())
      assert.equal(await m.Appointment.count({ where: { starts_at: [new Date(item(5).startsAt),
        new Date(item(10).startsAt)] } }), 0)
      assert.equal((await m.ScheduleBatchPreview.findByPk(deniedId)).status, 'OPEN')
    }
    const revokedPreview = await request('/schedule/batches/previews', 'POST', { items: [item(18)] }, `${suffix}-revoke`)
    assert.equal(revokedPreview.status, 201)
    const revokedId = (await revokedPreview.json()).previewId
    await m.UserSector.destroy({ where: { user_id: actor.id, sector_id: sector.id } })
    assert.equal((await request(`/schedule/batches/${revokedId}/confirm`, 'POST', {}, `${suffix}-revoked-confirm`)).status, 404)
    assert.equal((await request(`/schedule/batches/${revokedId}`)).status, 404)
    const revokedReplay = await request('/schedule/batches/previews', 'POST', previewInput, `${suffix}-preview`)
    assert.equal(revokedReplay.status, 403)
  } finally {
    if (server) await new Promise(resolve => server.close(resolve))
    await db.connection.close()
  }
})