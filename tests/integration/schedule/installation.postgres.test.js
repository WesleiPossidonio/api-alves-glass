import test from 'node:test'
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { QueryTypes } from 'sequelize'

test('G-004: producer, consumer and locks on isolated PG17', {
  skip: process.env.G004_EPHEMERAL_POSTGRES_APPROVED !== '1',
}, async () => {
  assert.equal(process.env.NODE_ENV, 'test')
  assert.equal(process.env.DB_HOST, '127.0.0.1')
  assert.equal(process.env.DB_PORT, '55461')
  assert.equal(process.env.DB_DATABASE, 'feature006_g004_ephemeral')
  const { default: db } = await import('../../../src/database/index.js')
  const { appointmentService } = await import('../../../src/app/services/AppointmentService.js')
  try {
    const [meta] = await db.connection.query('SELECT count(*)::integer AS total FROM public."SequelizeMeta"', {
      type: QueryTypes.SELECT,
    })
    assert.equal(meta.total, 42, 'complete migration chain must be applied before testing')
    const columns = await db.connection.query(`SELECT table_name,column_name FROM information_schema.columns
      WHERE table_schema='public' AND table_name IN ('service_orders','order_address')`, { type: QueryTypes.SELECT })
    const osColumns = new Set(columns.filter(row => row.table_name === 'service_orders').map(row => row.column_name))
    const addressColumns = new Set(columns.filter(row => row.table_name === 'order_address').map(row => row.column_name))
    for (const name of ['id', 'client_id', 'sector_id', 'functional_status', 'operational_version'])
      assert.ok(osColumns.has(name), `OS missing ${name}`)
    assert.ok(addressColumns.has('order_id'))
    assert.ok(!addressColumns.has('service_order_id'))
    assert.ok(osColumns.has('execution_address'))
    assert.ok(!osColumns.has('delivery_confirmed_at'))
    const fks = await db.connection.query(`SELECT a.attname AS column_name, ref.relname AS target
      FROM pg_constraint c JOIN pg_class src ON src.oid=c.conrelid
      JOIN pg_class ref ON ref.oid=c.confrelid JOIN pg_namespace n ON n.oid=src.relnamespace
      JOIN pg_attribute a ON a.attrelid=src.oid AND a.attnum=ANY(c.conkey)
      WHERE n.nspname='public' AND src.relname='order_address' AND c.contype='f'`, { type: QueryTypes.SELECT })
    assert.ok(fks.some(row => row.column_name === 'order_id' && row.target === 'order'))
    assert.ok(!fks.some(row => row.target === 'service_orders'))

    const m = db.models
    const { serviceOrderService: os } = await import('../../../src/app/services/ServiceOrderService.js')
    const { scheduleBatchService: batch } = await import('../../../src/app/services/ScheduleBatchService.js')
    const suffix = randomUUID()
    const sector = await m.Sector.create({ code: `G${suffix.slice(0, 8)}`, name: suffix })
    const other = await m.Sector.create({ code: `H${suffix.slice(0, 8)}`, name: suffix })
    const admin = await m.User.create({ name: `admin-${suffix}`, email: `admin-${suffix}@test.invalid`, password_hash: 'test-only', role: 'admin' })
    const actor = await m.User.create({ name: `actor-${suffix}`, email: `actor-${suffix}@test.invalid`, password_hash: 'test-only', role: 'user' })
    const outsider = await m.User.create({ name: `other-${suffix}`, email: `other-${suffix}@test.invalid`, password_hash: 'test-only', role: 'user' })
    const client = await m.Client.create({ name: suffix, email: `${suffix}@test.invalid`, phone: '123',
      cep: '99999-999', rua: 'Cadastro', number_house: '1', bairro: 'B', cidade: 'C', uf: 'PR' })
    await m.UserSector.create({ user_id: actor.id, sector_id: sector.id, granted_by: admin.id })
    await m.UserSector.create({ user_id: outsider.id, sector_id: other.id, granted_by: admin.id })
    for (const operation of ['CREATE', 'MANAGE_RESPONSIBILITY'])
      await os.configurePermission({ userId: actor.id, sectorId: sector.id, operation, reason: 'G004 integration' },
        { id: admin.id, role: 'admin', type: 'user' })
    const address = { cep: '12345-678', rua: 'Execução', number_house: '8', bairro: 'Centro', cidade: 'Curitiba', uf: 'PR' }
    const input = extra => ({ clientId: client.id, sectorId: sector.id, externalNumber: `G004-${randomUUID()}`,
      dueAt: '2027-12-31T12:00:00Z', products: [{ name: 'Vidro', quantity: 1,
        measurements: { width: 100, height: 100 } }], ...extra })
    const order = await os.register(input({ executionAddress: address }), { id: actor.id, role: 'user', type: 'user' })
    const addressedEvents = await m.ServiceOrderEvent.findAll({ where: { aggregate_id: order.id,
      event_type: 'ServiceOrderExecutionAddressChanged' } })
    assert.equal(addressedEvents.length, 1)
    assert.deepEqual(addressedEvents[0].payload, { revision: 1 })
    const copied = await os.register(input({ copyClientAddress: true }), { id: actor.id, role: 'user', type: 'user' })
    assert.equal(copied.execution_address.rua, 'Cadastro')
    await client.update({ rua: 'Novo cadastro' })
    assert.equal((await m.ServiceOrder.findByPk(copied.id)).execution_address.rua, 'Cadastro')
    const noAddress = await os.register(input({}), { id: actor.id, role: 'user', type: 'user' })
    await assert.rejects(os.register(input({ executionAddress: { ...address, bairro: '' } }),
      { id: actor.id, role: 'user', type: 'user' }), { code: 'executionAddressInvalid' })
    const awaiting = await os.register(input({ executionAddress: address }), { id: actor.id, role: 'user', type: 'user' })
    await m.ServiceOrder.update({ functional_status: 'AWAITING_DELIVERY' }, { where: { id: awaiting.id } })
    const inProduction = await os.register(input({ executionAddress: address }), { id: actor.id, role: 'user', type: 'user' })
    await m.ServiceOrder.update({ functional_status: 'IN_PRODUCTION' }, { where: { id: inProduction.id } })
    const tomorrow = new Intl.DateTimeFormat('en-CA', { timeZone: 'America/Sao_Paulo',
      year: 'numeric', month: '2-digit', day: '2-digit' }).format(new Date(Date.now() + 86400000))
    const item = (id, hour = 10) => ({ type: 'INSTALLATION', serviceOrderId: id, sectorId: sector.id,
      clientId: client.id, startsAt: `${tomorrow}T${String(hour).padStart(2, '0')}:00:00-03:00`,
      endsAt: `${tomorrow}T${String(hour + 1).padStart(2, '0')}:00:00-03:00`, participantIds: [], vehicleIds: [] })
    const create = (data, who = actor.id) => appointmentService.create(data, who, randomUUID())
    const rejects = code => error => error.code === code
    const guarded = ['appointments', 'schedule_reservations', 'schedule_commands',
      'schedule_audits', 'schedule_calendar_operations', 'schedule_outbox']
    const before = Object.fromEntries(await Promise.all(guarded.map(async table => [table,
      (await db.connection.query(`SELECT count(*)::integer AS total FROM public.${table}`, { type: QueryTypes.SELECT }))[0].total])))
    assert.throws(() => create({ ...item(order.id), address }), rejects('invalidInput'))
    await assert.rejects(create(item(randomUUID())), rejects('serviceOrderNotFound'))
    await assert.rejects(create(item(noAddress.id)), rejects('installationAddressUnavailable'))
    await assert.rejects(os.updateExecutionAddress(noAddress.id, { executionAddress: { ...address, cidade: '' },
      expectedVersion: String((await m.ServiceOrder.findByPk(noAddress.id)).operational_version) },
    { id: actor.id, role: 'user', type: 'user' }), rejects('executionAddressInvalid'))
    await assert.rejects(create({ ...item(order.id), sectorId: other.id }, outsider.id), rejects('serviceOrderNotFound'))
    await assert.rejects(create(item(order.id), outsider.id), error => error.status === 403 || error.status === 404)
    await assert.rejects(create({ ...item(order.id), clientId: randomUUID() }), rejects('serviceOrderNotFound'))
    for (const table of guarded) {
      const [row] = await db.connection.query(`SELECT count(*)::integer AS total FROM public.${table}`, {
        type: QueryTypes.SELECT,
      })
      assert.equal(row.total, before[table], `${table} changed after rejected installation`)
    }
    const made = await create(item(order.id))
    const appointment = await m.Appointment.findByPk(made.body.appointment.id)
    const rescheduled = await appointmentService.change(appointment.id, actor.id, randomUUID(),
      `"schedule-${appointment.id}-${appointment.version}"`, 'reschedule', {
        startsAt: item(order.id, 10).startsAt, endsAt: item(order.id, 10).endsAt })
    assert.equal(rescheduled.status, 200)
    assert.deepEqual((await m.Appointment.findByPk(appointment.id)).address_snapshot, address)
    const replayKey = randomUUID()
    const replayFirst = await appointmentService.create(item(order.id, 9), actor.id, replayKey)
    const replaySecond = await appointmentService.create(item(order.id, 9), actor.id, replayKey)
    assert.equal(replayFirst.body.appointment.id, replaySecond.body.appointment.id)
    await assert.rejects(appointmentService.create(item(order.id, 8), actor.id, replayKey), rejects('idempotencyConflict'))
    assert.equal((await create(item(inProduction.id, 11))).status, 201)
    assert.equal((await create(item(awaiting.id, 13))).status, 201)
    assert.equal(appointment.address_source, 'SERVICE_ORDER')
    assert.deepEqual(appointment.address_snapshot, address)
    assert.equal(appointment.service_order_id, order.id)
    assert.equal((await m.ServiceOrder.findByPk(order.id)).functional_status, 'REGISTERED')
    const vehicle = await m.ScheduleVehicle.create({ identifier: `G004-${suffix}`, operational_state: 'AVAILABLE', revision: 1 })
    const worker = await m.User.create({ name: `worker-${suffix}`, email: `worker-${suffix}@test.invalid`,
      password_hash: 'test-only', role: 'user' })
    await m.UserSector.create({ user_id: worker.id, sector_id: sector.id, granted_by: admin.id })
    const resourced = await create({ ...item(order.id, 7), participantIds: [worker.id], vehicleIds: [vehicle.id] })
    assert.equal(await m.ScheduleReservation.count({ where: { appointment_id: resourced.body.appointment.id, state: 'ACTIVE' } }), 2)
    await assert.rejects(create({ ...item(order.id, 7), participantIds: [worker.id] }), rejects('resourceConflict'))
    await assert.rejects(create({ ...item(order.id, 7), vehicleIds: [vehicle.id] }), rejects('resourceConflict'))
    const firstVersion = String((await m.ServiceOrder.findByPk(order.id)).operational_version)
    const changed = await os.updateExecutionAddress(order.id, { executionAddress: { ...address, rua: 'Outra obra' },
      expectedVersion: firstVersion }, { id: actor.id, role: 'user', type: 'user' })
    assert.equal(changed.addressVersion, 2)
    assert.deepEqual((await m.Appointment.findByPk(appointment.id)).address_snapshot, address)
    assert.equal((await m.ServiceOrder.findByPk(order.id)).execution_address.rua, 'Outra obra')
    await assert.rejects(os.updateExecutionAddress(order.id, { executionAddress: address,
      expectedVersion: String((await m.ServiceOrder.findByPk(order.id)).operational_version) },
    { id: outsider.id, role: 'user', type: 'user' }), error => error.status === 403)
    await assert.rejects(os.updateExecutionAddress(order.id, { executionAddress: address, expectedVersion: firstVersion },
      { id: actor.id, role: 'user', type: 'user' }), rejects('serviceOrderVersionMismatch'))
    assert.equal((await m.Appointment.findByPk((await create(item(order.id, 12))).body.appointment.id)).address_snapshot.rua, 'Outra obra')
    const preview = await batch.preview({ items: [item(order.id, 15),
      { ...item(order.id, 17), type: 'VISIT', address: { street: 'Rua' } }] }, actor.id, randomUUID())
    const confirmed = await batch.confirm(preview.body.previewId, actor.id, randomUUID(), {})
    assert.equal(confirmed.body.appointmentIds.length, 2)
    assert.equal((await m.Appointment.findByPk(confirmed.body.appointmentIds[0])).address_source, 'SERVICE_ORDER')
    await assert.rejects(batch.preview({ items: [item(order.id, 19), item(noAddress.id, 21)] }, actor.id, randomUUID()),
      rejects('installationAddressUnavailable'))
    assert.equal(await m.Appointment.count({ where: { starts_at: new Date(item(order.id, 19).startsAt) } }), 0)
    const rollbackPreview = await batch.preview({ items: [item(order.id, 19), item(copied.id, 21)] }, actor.id, randomUUID())
    await m.ServiceOrder.update({ functional_status: 'COMPLETED' }, { where: { id: copied.id } })
    await assert.rejects(os.updateExecutionAddress(copied.id, { executionAddress: address,
      expectedVersion: String((await m.ServiceOrder.findByPk(copied.id)).operational_version) },
    { id: actor.id, role: 'user', type: 'user' }), rejects('executionAddressNotEditable'))
    await assert.rejects(batch.confirm(rollbackPreview.body.previewId, actor.id, randomUUID(), {}),
      rejects('serviceOrderNotEligible'))
    assert.equal(await m.Appointment.count({ where: { starts_at: new Date(item(order.id, 19).startsAt) } }), 0)
    assert.equal((await m.ScheduleBatchPreview.findByPk(rollbackPreview.body.previewId)).status, 'OPEN')
    await assert.rejects(create(item(copied.id, 22)), rejects('serviceOrderNotEligible'))
    await m.ServiceOrder.update({ functional_status: 'CANCELLED', administrative_state: 'CANCELLED' }, { where: { id: copied.id } })
    await assert.rejects(create(item(copied.id, 22)), rejects('serviceOrderNotEligible'))
    let release, acquired
    const held = new Promise(resolve => { release = resolve })
    const ready = new Promise(resolve => { acquired = resolve })
    const tx = db.connection.transaction(async transaction => {
      await os.resolveInstallationServiceOrder({ serviceOrderId: order.id, actorId: actor.id,
        sectorId: sector.id, transactionContext: transaction })
      acquired()
      await held
    })
    await ready
    let updated = false
    const concurrent = os.updateExecutionAddress(order.id, { executionAddress: { ...address, rua: 'Após lock' },
      expectedVersion: String((await m.ServiceOrder.findByPk(order.id)).operational_version) },
    { id: actor.id, role: 'user', type: 'user' }).then(() => { updated = true })
    await new Promise(resolve => setTimeout(resolve, 120))
    assert.equal(updated, false)
    release()
    await Promise.all([tx, concurrent])
    const statusOrder = await os.register(input({ executionAddress: address }), { id: actor.id, role: 'user', type: 'user' })
    let releaseStatus, statusAcquired
    const statusHeld = new Promise(resolve => { releaseStatus = resolve })
    const statusReady = new Promise(resolve => { statusAcquired = resolve })
    const accepted = db.connection.transaction(async transaction => {
      await os.resolveInstallationServiceOrder({ serviceOrderId: statusOrder.id, actorId: actor.id,
        sectorId: sector.id, transactionContext: transaction })
      statusAcquired()
      await statusHeld
    })
    await statusReady
    let stateChanged = false
    const stateWriter = m.ServiceOrder.update({ functional_status: 'CANCELLED', administrative_state: 'CANCELLED' },
      { where: { id: statusOrder.id } }).then(() => { stateChanged = true })
    await new Promise(resolve => setTimeout(resolve, 120))
    assert.equal(stateChanged, false)
    releaseStatus()
    await Promise.all([accepted, stateWriter])
    await assert.rejects(create(item(statusOrder.id, 14)), rejects('serviceOrderNotEligible'))
    const revoke = await m.ServiceOrderOperationGrant.findOne({ where: { user_id: actor.id,
      sector_id: sector.id, operation: 'READ_INTERNAL' } })
    await os.revokePermission(revoke.id, { reason: 'G004 denied read' }, { id: admin.id, role: 'admin', type: 'user' })
    await assert.rejects(create(item(order.id, 14)), rejects('serviceOrderNotFound'))
  } finally {
    await db.connection.close()
  }
})