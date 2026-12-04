import assert from 'node:assert/strict'
import test from 'node:test'
import { randomUUID } from 'node:crypto'

test('Feature 006 HTTP contracts: session, appointments, resources, lifecycle and batches', {
  skip: process.env.RUN_POSTGRES_SCHEDULE_INTEGRATION !== '1',
}, async t => {
  assert.equal(process.env.NODE_ENV, 'test')
  assert.equal(process.env.DB_HOST, '127.0.0.1')
  assert.equal(process.env.DB_PORT, '5433')
  assert.equal(process.env.DB_DATABASE, 'feature006_test')
  assert.equal(process.env.SCHEDULE_DELIVERY_MODE, 'local')
  assert.equal(process.env.SCHEDULE_GOOGLE_PREPARE_FUTURE, '0')
  assert.equal(process.env.SCHEDULE_GOOGLE_REMOTE_ENABLED, '0')
  assert.equal(process.env.SCHEDULE_PREVIEW_TTL_SECONDS, '900')
  const { default: app } = await import('../../../src/app.js')
  const { default: db } = await import('../../../src/database/index.js')
  const { resetAuthRateLimit } = await import('../../../src/app/meddleawares/authRateLimit.js')
  const m = db.models
  let server

  async function fixture() {
    // The login limiter is process-local and shared by otherwise independent HTTP scenarios.
    resetAuthRateLimit()
    const id = randomUUID()
    const password = `contract-${id}`
    const sector = await m.Sector.create({ code: `C${id.slice(0, 8)}`, name: id })
    const otherSector = await m.Sector.create({ code: `D${id.slice(0, 8)}`, name: `Other ${id}` })
    const user = await m.User.create({ name: `User ${id}`, email: `user-${id}@example.test`, password, role: 'user' })
    const second = await m.User.create({ name: `Second ${id}`, email: `second-${id}@example.test`, password, role: 'user' })
    const worker = await m.User.create({ name: `Worker ${id}`, email: `worker-${id}@example.test`, password, role: 'user' })
    const admin = await m.User.create({ name: `Admin ${id}`, email: `admin-${id}@example.test`, password, role: 'admin' })
    const client = await m.Client.create({ name: `Client ${id}`, email: `client-${id}@example.test`,
      phone: '123', cep: '00000', rua: 'Rua', number_house: '1', bairro: 'Centro', cidade: 'SP', uf: 'SP' })
    for (const person of [user, second, worker]) {
      await m.UserSector.create({ user_id: person.id, sector_id: sector.id, granted_by: admin.id })
    }
    const jars = {}
    for (const [name, person] of Object.entries({ user, second, admin })) {
      const response = await fetch(`${base}/session/user`, { method: 'POST',
        headers: { 'content-type': 'application/json' }, body: JSON.stringify({ email: person.email, password }) })
      assert.equal(response.status, 200)
      jars[name] = Object.fromEntries(response.headers.getSetCookie().map(cookie => cookie.split(';')[0].split('=')))
    }
    const request = (name, path, method = 'GET', body, extra = {}) => {
      const jar = jars[name]
      return fetch(`${base}${path}`, { method, headers: {
        'content-type': 'application/json', origin: 'http://localhost:5173',
        ...(jar ? { cookie: Object.entries(jar).map(([k, v]) => `${k}=${v}`).join('; '),
          'x-csrf-token': jar.csrf_token } : {}), ...extra,
      }, ...(body === undefined ? {} : { body: JSON.stringify(body) }) })
    }
    const payload = (type = 'VISIT', participantIds = [worker.id]) => ({
      sectorId: sector.id, clientId: client.id, type, address: { street: `Rua ${id}` },
      startsAt: '2026-12-20T10:00:00-03:00', endsAt: '2026-12-20T11:00:00-03:00',
      participantIds, vehicleIds: [],
    })
    return { id, sector, otherSector, user, second, worker, admin, client, request, payload }
  }
  const error = async (response, status, code, secret) => {
    assert.equal(response.status, status, await response.clone().text())
    const body = await response.json()
    if (code) assert.equal(body.error?.code, code)
    if (secret) assert.equal(JSON.stringify(body).includes(secret), false)
    return body
  }

  try {
    server = app.listen(0, '127.0.0.1')
    await new Promise(resolve => server.once('listening', resolve))
    var base = `http://127.0.0.1:${server.address().port}`

    await t.test('T006: session and sector are authoritative; 401/403/404, CSRF, 428/412/409', async () => {
      const f = await fixture()
      const input = f.payload()
      await error(await f.request(null, '/schedule/appointments'), 401)
      await error(await f.request(null, '/schedule/appointments', 'POST', input), 401)
      await error(await f.request('user', '/schedule/appointments', 'POST', input,
        { 'Idempotency-Key': `${f.id}-origin`, origin: 'https://untrusted.test' }), 403)
      await error(await f.request('user', '/schedule/appointments', 'POST', input,
        { 'Idempotency-Key': `${f.id}-csrf`, 'x-csrf-token': 'invalid' }), 403)
      await error(await f.request('user', '/schedule/appointments', 'POST', input), 428, 'idempotencyKeyRequired')
      await error(await f.request('user', '/schedule/appointments', 'POST', { ...input, sectorId: f.otherSector.id },
        { 'Idempotency-Key': `${f.id}-sector` }), 403, 'forbidden', f.client.name)
      await error(await f.request('user', '/schedule/appointments', 'POST', { ...input, actorId: f.admin.id },
        { 'Idempotency-Key': `${f.id}-forged` }), 400, 'invalidInput')
      const remote = await f.request('admin', '/schedule/appointments', 'POST',
        { ...input, sectorId: f.otherSector.id, participantIds: [] }, { 'Idempotency-Key': `${f.id}-remote` })
      assert.equal(remote.status, 201, await remote.clone().text())
      const remoteId = (await remote.json()).appointment.id
      await error(await f.request('user', `/schedule/appointments/${remoteId}`), 404, 'appointmentNotFound', f.client.name)
      const created = await f.request('user', '/schedule/appointments', 'POST', input,
        { 'Idempotency-Key': `${f.id}-create` })
      assert.equal(created.status, 201, await created.clone().text())
      const row = (await created.json()).appointment
      assert.equal(row.creatorUserId, f.user.id)
      assert.deepEqual(row.participantIds, [f.worker.id])
      await error(await f.request('user', `/schedule/appointments/${row.id}`, 'PATCH', { address: { street: 'New' } },
        { 'Idempotency-Key': `${f.id}-missing-version` }), 428, 'versionRequired')
      await error(await f.request('user', `/schedule/appointments/${row.id}`, 'PATCH', { address: { street: 'New' } },
        { 'Idempotency-Key': `${f.id}-stale`, 'If-Match': `"schedule-${row.id}-0"` }), 412, 'versionMismatch')
      await error(await f.request('user', '/schedule/appointments', 'POST', { ...input, address: { street: 'Different' } },
        { 'Idempotency-Key': `${f.id}-create` }), 409, 'idempotencyConflict')
    })

    await t.test('T015: visit/maintenance, missing data, nonparticipant creator, revocation and pending sync', async () => {
      const f = await fixture()
      for (const [index, type] of ['VISIT', 'MAINTENANCE'].entries()) {
        const input = { ...f.payload(type), startsAt: `2026-12-20T${10 + index}:00:00-03:00`,
          endsAt: `2026-12-20T${11 + index}:00:00-03:00` }
        const created = await f.request('user', '/schedule/appointments', 'POST', input,
          { 'Idempotency-Key': `${f.id}-${type}` })
        assert.equal(created.status, 201, await created.clone().text())
        const row = (await created.json()).appointment
        assert.equal(row.creatorUserId, f.user.id)
        assert.deepEqual(row.participantIds, [f.worker.id])
        assert.notEqual(row.sync.state, 'SYNCED')
        const read = await f.request('user', `/schedule/appointments/${row.id}`)
        assert.equal(read.status, 200)
        assert.equal((await read.json()).appointment.type, type)
        assert.equal(await m.ScheduleReservation.count({ where: { appointment_id: row.id, resource_id: f.user.id } }), 0)
      }
      await error(await f.request('user', '/schedule/appointments', 'POST', { ...f.payload(), type: 'UNKNOWN' },
        { 'Idempotency-Key': `${f.id}-bad-type` }), 400, 'invalidInput')
      await error(await f.request('user', '/schedule/appointments', 'POST', { ...f.payload(), address: undefined },
        { 'Idempotency-Key': `${f.id}-no-address` }), 422, 'invalidAddress')
      await error(await f.request('user', '/schedule/appointments', 'POST', { ...f.payload(), type: 'INSTALLATION',
        serviceOrderId: randomUUID() }, { 'Idempotency-Key': `${f.id}-installation` }), 409, 'installationAddressUnavailable')
      await m.UserSector.destroy({ where: { user_id: f.user.id, sector_id: f.sector.id } })
      await error(await f.request('user', '/schedule/appointments', 'POST', f.payload(),
        { 'Idempotency-Key': `${f.id}-revoked` }), 403, 'forbidden')
    })

    await t.test('T022: availability hides other sector; vehicle and cross-sector blocks require admin', async () => {
      const f = await fixture()
      const vehicleResponse = await f.request('admin', '/schedule/vehicles', 'POST',
        { identifier: `VEH-${f.id}` })
      assert.equal(vehicleResponse.status, 201)
      const vehicle = (await vehicleResponse.json()).vehicle
      const otherInput = { ...f.payload('VISIT', []), sectorId: f.otherSector.id,
        vehicleIds: [vehicle.id] }
      const other = await f.request('admin', '/schedule/appointments', 'POST', otherInput,
        { 'Idempotency-Key': `${f.id}-other` })
      assert.equal(other.status, 201, await other.clone().text())
      const availability = `/schedule/availability?sectorId=${f.sector.id}&from=${encodeURIComponent(otherInput.startsAt)}` +
        `&to=${encodeURIComponent(otherInput.endsAt)}&vehicleIds=${vehicle.id}`
      const result = await f.request('user', availability)
      assert.equal(result.status, 200)
      const body = await result.json()
      assert.equal(body.available, false)
      assert.equal(body.conflicts.length, 1)
      assert.deepEqual(Object.keys(body.conflicts[0]).sort(), ['endsAt', 'kind', 'resourceId', 'resourceKind', 'startsAt'])
      for (const value of [f.otherSector.id, f.client.name, otherInput.address.street]) {
        assert.equal(JSON.stringify(body).includes(value), false)
      }
      await error(await f.request('user', '/schedule/vehicles', 'POST', { identifier: `DENIED-${f.id}` }), 403)
      await error(await f.request('user', `/schedule/vehicles/${vehicle.id}/state`, 'PATCH',
        { operationalState: 'UNAVAILABLE' }), 403)
      const blockInput = { sectorId: f.sector.id, resourceKind: 'VEHICLE', resourceId: vehicle.id,
        startsAt: '2026-12-21T10:00:00-03:00', endsAt: '2026-12-21T11:00:00-03:00', reason: 'MAINTENANCE' }
      await error(await f.request('user', '/schedule/blocks', 'POST', blockInput), 403, 'forbidden')
      const block = await f.request('admin', '/schedule/blocks', 'POST', blockInput)
      assert.equal(block.status, 201, await block.clone().text())
      const blockId = (await block.json()).block.id
      await error(await f.request('user', `/schedule/blocks/${blockId}`, 'DELETE', {}), 403)
      await error(await f.request('user', `/schedule/blocks?sectorId=${f.sector.id}&resourceKind=VEHICLE` +
        `&resourceId=${vehicle.id}&from=${encodeURIComponent(blockInput.startsAt)}` +
        `&to=${encodeURIComponent(blockInput.endsAt)}`), 403, 'forbidden')
      const removed = await f.request('admin', `/schedule/blocks/${blockId}`, 'DELETE', {})
      assert.equal(removed.status, 200)
      assert.equal((await removed.json()).block.status, 'REMOVED')
      await m.UserSector.destroy({ where: { user_id: f.user.id, sector_id: f.sector.id } })
      await error(await f.request('user', availability), 404, 'appointmentNotFound', f.client.name)
      await error(await f.request('user', '/schedule/blocks', 'POST', { ...blockInput,
        resourceKind: 'USER', resourceId: f.worker.id }), 403, 'forbidden')
    })

    await t.test('T017/T025: stable scoped pages, administrative vehicle patch and block scope', async () => {
      const f = await fixture()
      const times = ['2026-12-23T10:00:00-03:00', '2026-12-23T11:00:00-03:00']
      const query = sectorId => `/schedule/appointments?sectorId=${sectorId}&from=${encodeURIComponent(times[0])}` +
        `&to=${encodeURIComponent('2026-12-23T13:00:00-03:00')}&limit=1`
      const ids = []
      for (let i = 0; i < 3; i++) {
        const created = await f.request('admin', '/schedule/appointments', 'POST', {
          ...f.payload('VISIT', []), startsAt: times[i === 2 ? 1 : 0],
          endsAt: i === 2 ? '2026-12-23T12:00:00-03:00' : times[1],
        }, { 'Idempotency-Key': `${f.id}-page-${i}` })
        assert.equal(created.status, 201, await created.clone().text())
        ids.push((await created.json()).appointment.id)
      }
      const secret = `Secret ${f.id}`
      const other = await f.request('admin', '/schedule/appointments', 'POST', {
        ...f.payload('VISIT', []), sectorId: f.otherSector.id,
        address: { street: secret }, startsAt: times[0], endsAt: times[1],
      }, { 'Idempotency-Key': `${f.id}-other-page` })
      assert.equal(other.status, 201)
      const outside = await f.request('admin', '/schedule/appointments', 'POST', {
        ...f.payload('VISIT', []), startsAt: '2026-12-25T10:00:00-03:00',
        endsAt: '2026-12-25T11:00:00-03:00',
      }, { 'Idempotency-Key': `${f.id}-outside-page` })
      assert.equal(outside.status, 201)
      const outsideId = (await outside.json()).appointment.id
      const pages = []
      let cursor
      do {
        const response = await f.request('user', query(f.sector.id) + (cursor ? `&cursor=${encodeURIComponent(cursor)}` : ''))
        assert.equal(response.status, 200, await response.clone().text())
        const body = await response.json()
        assert.equal(body.items.length, 1)
        assert.equal(body.items[0].sectorId, f.sector.id)
        assert.equal(JSON.stringify(body).includes(secret), false)
        pages.push(body.items[0])
        cursor = body.nextCursor
        if (pages.length > 3) assert.fail('cursor did not terminate')
      } while (cursor)
      assert.deepEqual(pages.map(row => row.id),
        [...ids.slice(0, 2).sort(), ids[2]])
      assert.equal(pages.some(row => row.id === outsideId), false)
      const first = await (await f.request('user', query(f.sector.id))).json()
      assert.equal(typeof first.nextCursor, 'string')
      await error(await f.request('user', `${query(f.otherSector.id)}&cursor=${encodeURIComponent(first.nextCursor)}`),
        400, 'invalidInput', secret)
      await error(await f.request('user', `${query(f.sector.id).replace('13%3A00', '14%3A00')}&cursor=${encodeURIComponent(first.nextCursor)}`),
        400, 'invalidInput', secret)
      await error(await f.request('user', `${query(f.sector.id)}&cursor=broken!`), 400, 'invalidInput', secret)
      await error(await f.request('user', `${query(f.sector.id)}&limit=0`), 400, 'invalidInput', secret)
      await error(await f.request('user', query(f.otherSector.id)), 404, 'appointmentNotFound', secret)
      await error(await f.request('user', '/schedule/appointments', 'POST', f.payload(),
        { origin: 'https://untrusted.test' }), 403)

      const vehicles = []
      for (let i = 0; i < 3; i++) {
        const response = await f.request('admin', '/schedule/vehicles', 'POST', { identifier: `V-${f.id}-${i}` })
        assert.equal(response.status, 201)
        vehicles.push((await response.json()).vehicle)
      }
      const seen = []
      let vehicleCursor
      do {
        const response = await f.request('user', `/schedule/vehicles?limit=1${vehicleCursor ? `&cursor=${encodeURIComponent(vehicleCursor)}` : ''}`)
        assert.equal(response.status, 200)
        const body = await response.json()
        seen.push(body.items[0].id)
        vehicleCursor = body.nextCursor
        if (seen.length > 500) assert.fail('vehicle cursor did not terminate')
      } while (vehicleCursor)
      assert.equal(new Set(seen).size, seen.length)
      for (const vehicle of vehicles) assert.equal(seen.includes(vehicle.id), true)
      await error(await f.request('user', `/schedule/vehicles/${vehicles[0].id}`, 'PATCH',
        { identifier: 'forbidden' }), 403)
      await error(await f.request('admin', `/schedule/vehicles/${vehicles[0].id}`, 'PATCH',
        { identifier: 'blocked origin' }, { origin: 'https://untrusted.test' }), 403)
      const renamed = await f.request('admin', `/schedule/vehicles/${vehicles[0].id}`, 'PATCH',
        { identifier: `Updated-${f.id}`, operationalState: 'UNAVAILABLE' })
      assert.equal(renamed.status, 200, await renamed.clone().text())
      assert.equal((await renamed.json()).vehicle.version, 2)
      assert.equal((await m.ScheduleAudit.count({ where: { action: 'VEHICLE_STATE', actor_user_id: f.admin.id } })), 1)
      assert.equal((await f.request('admin', `/schedule/vehicles/${vehicles[0].id}/state`, 'PATCH',
        { operationalState: 'AVAILABLE' })).status, 200)
      await error(await f.request('admin', `/schedule/vehicles/${vehicles[0].id}/state`, 'PATCH',
        { identifier: 'not allowed on legacy route' }), 400, 'invalidInput')
      const blockInput = { sectorId: f.otherSector.id, resourceKind: 'USER', resourceId: f.worker.id,
        startsAt: times[0], endsAt: times[1], reason: 'ABSENCE' }
      await error(await f.request('user', '/schedule/blocks', 'POST', blockInput), 403, 'forbidden', secret)
      await error(await f.request('user', `/schedule/blocks?sectorId=${f.otherSector.id}&resourceKind=USER` +
        `&resourceId=${f.worker.id}&from=${encodeURIComponent(times[0])}&to=${encodeURIComponent(times[1])}`),
      404, 'appointmentNotFound', secret)
      const block = await f.request('user', '/schedule/blocks', 'POST', { ...blockInput, sectorId: f.sector.id,
        startsAt: '2026-12-24T10:00:00-03:00', endsAt: '2026-12-24T11:00:00-03:00' })
      assert.equal(block.status, 201, await block.clone().text())
      await error(await f.request('user', `/schedule/blocks/${(await block.json()).block.id}`, 'DELETE', {}), 403)
      await m.UserSector.destroy({ where: { user_id: f.user.id, sector_id: f.sector.id } })
      await error(await f.request('user', `${query(f.sector.id)}&cursor=${encodeURIComponent(first.nextCursor)}`),
        404, 'appointmentNotFound', secret)
    })

    await t.test('T027: conflicting resource swap preserves old reservation; replay and cancellation are singular', async () => {
      const f = await fixture()
      const occupiedWorker = await m.User.create({ name: `Occupied ${f.id}`,
        email: `occupied-${f.id}@example.test`, password: `contract-${f.id}`, role: 'user' })
      await m.UserSector.create({ user_id: occupiedWorker.id, sector_id: f.sector.id, granted_by: f.admin.id })
      const occupied = await f.request('second', '/schedule/appointments', 'POST', f.payload('VISIT', [occupiedWorker.id]),
        { 'Idempotency-Key': `${f.id}-occupied` })
      assert.equal(occupied.status, 201, await occupied.clone().text())
      const created = await f.request('user', '/schedule/appointments', 'POST', f.payload(),
        { 'Idempotency-Key': `${f.id}-target` })
      assert.equal(created.status, 201, await created.clone().text())
      const row = (await created.json()).appointment
      await error(await f.request('user', `/schedule/appointments/${row.id}`, 'PATCH',
        { participantIds: [occupiedWorker.id] }, { 'Idempotency-Key': `${f.id}-swap`,
          'If-Match': created.headers.get('etag') }), 409, 'resourceConflict')
      const after = await f.request('user', `/schedule/appointments/${row.id}`)
      assert.equal(after.status, 200)
      assert.deepEqual((await after.json()).appointment.participantIds, [f.worker.id])
      assert.equal(await m.ScheduleReservation.count({ where: { appointment_id: row.id, resource_id: f.worker.id,
        state: 'ACTIVE' } }), 1)
      await error(await f.request('user', `/schedule/appointments/${row.id}/reschedule`, 'POST',
        { startsAt: '2026-12-22T10:00:00-03:00', endsAt: '2026-12-22T11:00:00-03:00' },
        { 'Idempotency-Key': `${f.id}-missing` }), 428, 'versionRequired')
      await error(await f.request('user', `/schedule/appointments/${row.id}/reschedule`, 'POST',
        { startsAt: '2026-12-22T10:00:00-03:00', endsAt: '2026-12-22T11:00:00-03:00' },
        { 'Idempotency-Key': `${f.id}-stale`, 'If-Match': `"schedule-${row.id}-0"` }), 412, 'versionMismatch')
      const cancel = await f.request('user', `/schedule/appointments/${row.id}/cancel`, 'POST', {},
        { 'Idempotency-Key': `${f.id}-cancel`, 'If-Match': created.headers.get('etag') })
      assert.equal(cancel.status, 200, await cancel.clone().text())
      const body = await cancel.json()
      const history = await m.ScheduleAudit.count({ where: { appointment_id: row.id, action: 'CANCEL' } })
      const replay = await f.request('user', `/schedule/appointments/${row.id}/cancel`, 'POST', {},
        { 'Idempotency-Key': `${f.id}-cancel`, 'If-Match': created.headers.get('etag') })
      assert.equal(replay.status, 200)
      assert.deepEqual(await replay.json(), body)
      assert.equal(await m.ScheduleAudit.count({ where: { appointment_id: row.id, action: 'CANCEL' } }), history)
      assert.equal(await m.ScheduleReservation.count({ where: { appointment_id: row.id, state: 'ACTIVE' } }), 0)
    })

    await t.test('T032: preview belongs to actor and key; rejection is sanitized and atomic', async () => {
      const f = await fixture()
      const parts = Object.fromEntries(new Intl.DateTimeFormat('en-CA', { timeZone: 'America/Sao_Paulo',
        year: 'numeric', month: '2-digit', day: '2-digit' }).formatToParts(new Date())
        .map(({ type, value }) => [type, value]))
      const next = new Date(Date.UTC(+parts.year, +parts.month - 1, +parts.day + 1)).toISOString().slice(0, 10)
      const input = hour => ({ ...f.payload(), startsAt: `${next}T${String(hour).padStart(2, '0')}:00:00-03:00`,
        endsAt: `${next}T${String(hour + 1).padStart(2, '0')}:00:00-03:00` })
      const body = { items: [input(9), input(11)] }
      await error(await f.request('user', '/schedule/batches/previews', 'POST', body), 428, 'idempotencyKeyRequired')
      const preview = await f.request('user', '/schedule/batches/previews', 'POST', body,
        { 'Idempotency-Key': `${f.id}-preview` })
      assert.equal(preview.status, 201, await preview.clone().text())
      const previewBody = await preview.json()
      const id = previewBody.previewId
      const otherReplay = await f.request('second', '/schedule/batches/previews', 'POST', body,
        { 'Idempotency-Key': `${f.id}-preview` })
      assert.equal(otherReplay.status, 201)
      assert.notEqual((await otherReplay.json()).previewId, id)
      await error(await f.request('second', `/schedule/batches/${id}`), 404, 'appointmentNotFound', f.client.name)
      await error(await f.request('second', `/schedule/batches/${id}/confirm`, 'POST', {},
        { 'Idempotency-Key': `${f.id}-confirm` }), 404, 'appointmentNotFound', f.client.name)
      await error(await f.request('user', '/schedule/batches/previews', 'POST', { items: [input(13)] },
        { 'Idempotency-Key': `${f.id}-preview` }), 409, 'idempotencyConflict', f.client.name)
      await error(await f.request('user', `/schedule/batches/${id}/confirm`, 'POST', {}), 428, 'idempotencyKeyRequired')
      const confirmed = await f.request('user', `/schedule/batches/${id}/confirm`, 'POST', {},
        { 'Idempotency-Key': `${f.id}-confirm` })
      assert.equal(confirmed.status, 201, await confirmed.clone().text())
      const result = await confirmed.json()
      assert.equal(result.appointmentIds.length, 2)
      const replay = await f.request('user', `/schedule/batches/${id}/confirm`, 'POST', {},
        { 'Idempotency-Key': `${f.id}-confirm` })
      assert.equal(replay.status, 201)
      assert.deepEqual(await replay.json(), result)
      assert.equal(await m.Appointment.count({ where: { id: result.appointmentIds } }), 2)
      assert.equal(await m.ScheduleReservation.count({ where: { appointment_id: result.appointmentIds, state: 'ACTIVE' } }), 2)
      await error(await f.request('user', `/schedule/batches/${id}/confirm`, 'POST', {},
        { 'Idempotency-Key': `${f.id}-new` }), 409, 'previewExpired', f.client.name)
    })
  } finally {
    if (server) await new Promise(resolve => server.close(resolve))
    await db.connection.close()
  }
})