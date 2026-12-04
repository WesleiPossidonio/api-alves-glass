import assert from 'node:assert/strict'
import test from 'node:test'
import { randomUUID } from 'node:crypto'

test('schedule: PG locks, revoked grants, inactive participants and concurrent lifecycle', {
  skip: process.env.RUN_POSTGRES_SCHEDULE_INTEGRATION !== '1',
}, async () => {
  assert.equal(process.env.NODE_ENV, 'test')
  assert.equal(process.env.DB_HOST, '127.0.0.1')
  assert.equal(process.env.DB_PORT, '5433')
  assert.equal(process.env.DB_DATABASE, 'feature006_test')
  assert.equal(process.env.SCHEDULE_DELIVERY_MODE, 'local')
  assert.equal(process.env.SCHEDULE_GOOGLE_REMOTE_ENABLED, '0')
  assert.equal(process.env.SCHEDULE_GOOGLE_PREPARE_FUTURE, '0')
  assert.equal(process.env.SCHEDULE_PREVIEW_TTL_SECONDS, '900')
  const { default: app } = await import('../../../src/app.js')
  const { default: db } = await import('../../../src/database/index.js')
  const { resetAuthRateLimit } = await import('../../../src/app/meddleawares/authRateLimit.js')
  const { scheduleCommand, scheduleRepository } = await import('../../../src/app/services/AppointmentService.js')
  const { ScheduleCalendarWorker } = await import('../../../src/app/services/ScheduleCalendarDeliveryService.js')
  const m = db.models
  const marker = randomUUID()
  let server
  try {
    const sector = await m.Sector.create({ code: `Q${marker.slice(0, 8)}`, name: marker })
    const otherSector = await m.Sector.create({ code: `R${marker.slice(0, 8)}`, name: marker })
    const password = `schedule-${marker}`
    const person = async label => m.User.create({ name: `${label} ${marker}`,
      email: `${label}-${marker}@example.test`, password, role: label === 'admin' ? 'admin' : 'user' })
    const admin = await person('admin')
    const actor = await person('actor')
    const second = await person('second')
    const worker = await person('worker')
    const inactive = await person('inactive')
    const noGrant = await person('no-grant')
    for (const user of [actor, second, worker, inactive]) {
      await m.UserSector.create({ user_id: user.id, sector_id: sector.id, granted_by: admin.id })
    }
    const client = await m.Client.create({ name: marker, email: `client-${marker}@example.test`,
      phone: '123', cep: '00000', rua: 'Rua', number_house: '1', bairro: 'Centro', cidade: 'SP', uf: 'SP' })
    server = app.listen(0, '127.0.0.1')
    await new Promise(resolve => server.once('listening', resolve))
    const base = `http://127.0.0.1:${server.address().port}`
    const login = async user => {
      resetAuthRateLimit() // Isolate this fixture's many distinct users from the shared login IP limit.
      const response = await fetch(`${base}/session/user`, { method: 'POST',
        headers: { 'content-type': 'application/json' }, body: JSON.stringify({ email: user.email, password }) })
      assert.equal(response.status, 200, await response.clone().text())
      return Object.fromEntries(response.headers.getSetCookie().map(cookie => cookie.split(';')[0].split('=')))
    }
    const jars = { actor: await login(actor), second: await login(second), admin: await login(admin) }
    const request = (who, path, method = 'GET', body, key, etag) => fetch(`${base}${path}`, {
      method, headers: { origin: 'http://localhost:5173', 'content-type': 'application/json',
        cookie: Object.entries(jars[who]).map(([k, v]) => `${k}=${v}`).join('; '),
        'x-csrf-token': jars[who].csrf_token, ...(key ? { 'Idempotency-Key': `${marker}-${key}` } : {}),
        ...(etag ? { 'If-Match': etag } : {}) }, ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    })
    const interval = hour => ({ startsAt: `2026-12-24T${String(hour).padStart(2, '0')}:00:00-03:00`,
      endsAt: `2026-12-24T${String(hour + 1).padStart(2, '0')}:00:00-03:00` })
    const input = (hour, participants = [worker.id], sectorId = sector.id) => ({ sectorId,
      clientId: client.id, type: 'VISIT', address: { street: 'Rua da concorrência' },
      ...interval(hour), participantIds: participants, vehicleIds: [] })
    const create = (who, hour, participants, key, sectorId) =>
      request(who, '/schedule/appointments', 'POST', input(hour, participants, sectorId), key)
    const pid = async transaction => Number((await db.connection.query('SELECT pg_backend_pid() AS pid', { transaction }))[0][0].pid)
    const waitBlocked = async (blocked, blocker) => {
      for (let i = 0; i < 150; i++) {
        const [rows] = await db.connection.query('SELECT pg_blocking_pids(:blocked) AS blockers', {
          replacements: { blocked } })
        if (rows[0].blockers.includes(blocker)) return
        await new Promise(resolve => setTimeout(resolve, 20))
      }
      assert.fail(`backend ${blocked} did not wait for ${blocker}`)
    }
    // Locate an actively waiting backend by the unique advisory-lock query argument;
    // pg_blocking_pids then proves the actual wait-for edge (not elapsed time).
    const waitAdvisory = async blocker => {
      for (let i = 0; i < 150; i++) {
        const [rows] = await db.connection.query(`SELECT a.pid, pg_blocking_pids(a.pid) AS blockers
          FROM pg_stat_activity a WHERE a.datname=current_database() AND a.pid<>pg_backend_pid()
          AND a.query LIKE '%pg_advisory_xact_lock%' AND a.wait_event_type='Lock'`)
        if (rows.some(row => row.blockers.includes(blocker))) return
        await new Promise(resolve => setTimeout(resolve, 20))
      }
      assert.fail(`no advisory-lock waiter for backend ${blocker}`)
    }

    // A real wait-for cycle: holder owns A, command owns B and waits on A;
    // only after observing this wait does holder request B. Command detects the cycle first.
    const holder = await db.connection.transaction()
    let releaseHolder
    try {
      await scheduleRepository.lockResources([{ kind: 'USER', id: worker.id }], holder)
      const holderPid = await pid(holder)
      let notifyCommand
      const commandReady = new Promise(resolve => { notifyCommand = resolve })
      let attempts = 0
      const operation = scheduleCommand(actor.id, `deadlock:${marker}`, `${marker}-deadlock`,
        { marker }, async transaction => {
          attempts++
          if (attempts === 2) assert.equal(await m.ScheduleCommand.count({ where: {
            actor_user_id: actor.id, scope: `deadlock:${marker}`,
            idempotency_key: `${marker}-deadlock`,
          } }), 0, 'deadlocked transaction must roll back its command claim before retry')
          await scheduleRepository.lockResources([{ kind: 'USER', id: second.id }], transaction)
          if (attempts === 1) notifyCommand(await pid(transaction))
          await scheduleRepository.lockResources([{ kind: 'USER', id: worker.id }], transaction)
          return { status: 201, body: { marker } }
        }, () => assert.fail('rolled-back claim must not become a replay'))
      const commandPid = await Promise.race([commandReady,
        new Promise((_, reject) => setTimeout(() => reject(new Error('command setup timed out')), 5000))])
      await waitBlocked(commandPid, holderPid)
      const holderWaiting = scheduleRepository.lockResources([{ kind: 'USER', id: second.id }], holder)
      await holderWaiting
      await holder.commit()
      releaseHolder = true
      assert.deepEqual(await operation, { status: 201, body: { marker } })
      assert.equal(attempts, 2)
      assert.equal(await m.ScheduleCommand.count({ where: { actor_user_id: actor.id,
        scope: `deadlock:${marker}`, idempotency_key: `${marker}-deadlock` } }), 1)
    } finally { if (!releaseHolder && !holder.finished) await holder.rollback() }

    // Competing first reservation on two DB connections; unrelated resources must remain writable.
    const first = await Promise.all([create('actor', 8, [worker.id], 'first-a'),
      create('second', 8, [worker.id], 'first-b')])
    assert.deepEqual(first.map(r => r.status).sort(), [201, 409])
    assert.equal(await m.ScheduleReservation.count({ where: { resource_id: worker.id,
      starts_at: new Date(interval(8).startsAt), state: 'ACTIVE' } }), 1)
    assert.equal((await create('second', 8, [second.id], 'different')).status, 201)
    const firstAppointmentId = (await first.find(response => response.status === 201).clone().json()).appointment.id
    const firstOperation = await m.CalendarOperation.findOne({ where: { appointment_id: firstAppointmentId } })
    const intent = await m.ScheduleOutbox.findOne({ where: { operation_id: firstOperation.id } })
    const fakeDelivery = new ScheduleCalendarWorker({ testOperationId: firstOperation.id,
      connections: { getRabbitConnection: () => { throw new Error('broker must not be used') } },
      adapter: { get: async () => null, apply: async () => { throw new Error('fake-delivery-unavailable') } } })
    await assert.rejects(fakeDelivery.process({ messageEventId: intent.message_event_id,
      operationId: firstOperation.id }), /fake-delivery-unavailable/)
    assert.equal(await m.ScheduleReservation.count({ where: { appointment_id: firstAppointmentId, state: 'ACTIVE' } }), 1)
    assert.equal((await m.CalendarOperation.findByPk(firstOperation.id)).state, 'PENDING')
    assert.equal((await m.CalendarLink.findByPk(firstAppointmentId)).sync_state, 'PENDING')
    assert.equal((await m.ScheduleOutbox.findByPk(intent.message_event_id)).status, 'PENDING')
    assert.equal(await m.ScheduleDeliveryReceipt.count({ where: { operation_id: firstOperation.id } }), 0)

    // First reservation, not batch confirmation: an existing status writer wins the row lock.
    const fresh = await person('fresh')
    await m.UserSector.create({ user_id: fresh.id, sector_id: sector.id, granted_by: admin.id })
    const firstStatus = await db.connection.transaction()
    try {
      const blocker = await pid(firstStatus)
      await m.User.update({ status_users: 'inactive' }, { where: { id: fresh.id }, transaction: firstStatus })
      const pending = create('actor', 21, [fresh.id], 'first-status')
      for (let i = 0; i < 150; i++) {
        const [rows] = await db.connection.query(`SELECT pid,pg_blocking_pids(pid) AS blockers
          FROM pg_stat_activity WHERE datname=current_database() AND pid<>pg_backend_pid()
          AND wait_event_type='Lock'`)
        if (rows.some(row => row.blockers.includes(blocker))) break
        if (i === 149) assert.fail('first reservation did not wait for status writer')
        await new Promise(resolve => setTimeout(resolve, 20))
      }
      await firstStatus.commit()
      assert.equal((await pending).status, 422)
      assert.equal(await m.ScheduleReservation.count({ where: { resource_id: fresh.id } }), 0)
    } finally { if (!firstStatus.finished) await firstStatus.rollback() }

    // First reservation waits on a grant writer's shared advisory lock until DELETE commits.
    const freshActor = await person('fresh-actor')
    await m.UserSector.create({ user_id: freshActor.id, sector_id: sector.id, granted_by: admin.id })
    jars.freshActor = await login(freshActor)
    const firstGrant = await db.connection.transaction()
    try {
      const blocker = await pid(firstGrant)
      await db.connection.query('SELECT pg_advisory_xact_lock(hashtextextended(:scope, 0))', {
        replacements: { scope: `user-sector:${freshActor.id}` }, transaction: firstGrant })
      await m.UserSector.destroy({ where: { user_id: freshActor.id, sector_id: sector.id }, transaction: firstGrant })
      const pending = create('freshActor', 22, [], 'first-revoke')
      await waitAdvisory(blocker)
      await firstGrant.commit()
      assert.equal((await pending).status, 403)
      assert.equal(await m.Appointment.count({ where: { creator_user_id: freshActor.id } }), 0)
    } finally { if (!firstGrant.finished) await firstGrant.rollback() }

    // The physical UNIQUE constraint rejects a duplicate command; rollback retains the original result.
    const winner = first.findIndex(response => response.status === 201)
    const owner = winner === 0 ? actor : second
    const winnerKey = `${marker}-first-${winner === 0 ? 'a' : 'b'}`
    const command = await m.ScheduleCommand.findOne({ where: {
      actor_user_id: owner.id, scope: 'appointment:create', idempotency_key: winnerKey,
    } })
    assert.ok(command)
    await assert.rejects(db.connection.transaction(async transaction => {
      await m.ScheduleCommand.create({ actor_user_id: owner.id, channel: 'WEB',
        scope: 'appointment:create', idempotency_key: winnerKey,
        request_hash: command.request_hash }, { transaction })
    }), error => error.name === 'SequelizeUniqueConstraintError')
    assert.equal(await m.ScheduleCommand.count({ where: { actor_user_id: owner.id,
      scope: 'appointment:create', idempotency_key: winnerKey } }), 1)

    const parts = Object.fromEntries(new Intl.DateTimeFormat('en-CA', { timeZone: 'America/Sao_Paulo',
      year: 'numeric', month: '2-digit', day: '2-digit' }).formatToParts(new Date())
      .map(({ type, value }) => [type, value]))
    const next = new Date(Date.UTC(+parts.year, +parts.month - 1, +parts.day + 1)).toISOString().slice(0, 10)
    const batchInput = (hour, participant) => ({ items: [{ ...input(8, [participant]),
      startsAt: `${next}T${String(hour).padStart(2, '0')}:00:00-03:00`,
      endsAt: `${next}T${String(hour + 1).padStart(2, '0')}:00:00-03:00` }] })
    const preview = async (who, hour, participant, key) => {
      const response = await request(who, '/schedule/batches/previews', 'POST',
        batchInput(hour, participant), key)
      assert.equal(response.status, 201, await response.clone().text())
      return (await response.json()).previewId
    }
    const inactivePreview = await preview('actor', 9, inactive.id, 'inactive-preview')

    // PostgreSQL row lock makes the command wait for an existing User status writer.
    const statusTx = await db.connection.transaction()
    try {
      const statusPid = await pid(statusTx)
      await m.User.update({ status_users: 'inactive' }, { where: { id: inactive.id }, transaction: statusTx })
      const waiting = request('actor', `/schedule/batches/${inactivePreview}/confirm`, 'POST', {}, 'inactive-confirm')
      // The status writer holds the row, not the advisory lock: observe its actual blocked reader.
      for (let i = 0; i < 150; i++) {
        const [rows] = await db.connection.query(`SELECT pid,pg_blocking_pids(pid) AS blockers
          FROM pg_stat_activity WHERE datname=current_database() AND pid<>pg_backend_pid()
          AND wait_event_type='Lock'`)
        if (rows.some(row => row.blockers.includes(statusPid))) break
        if (i === 149) assert.fail('confirmation did not wait for status UPDATE')
        await new Promise(resolve => setTimeout(resolve, 20))
      }
      await statusTx.commit()
      const denied = await waiting
      assert.equal(denied.status, 404, await denied.clone().text())
      assert.equal(await m.ScheduleReservation.count({ where: { resource_id: inactive.id,
        starts_at: new Date(`${next}T09:00:00-03:00`) } }), 0)
    } finally { if (!statusTx.finished) await statusTx.rollback() }

    // The existing grant writer deletes while the confirmation waits on its advisory lock.
    const revokedPreview = await preview('second', 10, worker.id, 'revoke-preview')
    const grantTx = await db.connection.transaction()
    try {
      const grantPid = await pid(grantTx)
      await db.connection.query('SELECT pg_advisory_xact_lock(hashtextextended(:scope, 0))', {
        replacements: { scope: `user-sector:${second.id}` }, transaction: grantTx })
      await m.UserSector.destroy({ where: { user_id: second.id, sector_id: sector.id }, transaction: grantTx })
      const waiting = request('second', `/schedule/batches/${revokedPreview}/confirm`, 'POST', {}, 'revoked-confirm')
      await waitAdvisory(grantPid)
      await grantTx.commit()
      assert.equal((await waiting).status, 404)
      assert.equal((await create('second', 10, [], 'revoked')).status, 403)
      assert.equal((await request('second', `/schedule/availability?sectorId=${sector.id}` +
        `&from=${encodeURIComponent(interval(10).startsAt)}&to=${encodeURIComponent(interval(10).endsAt)}`)).status, 404)
    } finally { if (!grantTx.finished) await grantTx.rollback() }

    // One actor with both sector grants, another with one, and a third with none.
    await m.UserSector.create({ user_id: actor.id, sector_id: otherSector.id, granted_by: admin.id })
    const both = await create('actor', 16, [], 'both-sectors', otherSector.id)
    assert.equal(both.status, 201, await both.clone().text())
    const bothId = (await both.json()).appointment.id
    const one = await create('actor', 17, [], 'own-sector')
    assert.equal(one.status, 201, await one.clone().text())
    const oneId = (await one.json()).appointment.id
    const ownerRead = await request('actor', `/schedule/appointments/${bothId}`)
    assert.equal(ownerRead.status, 200)
    assert.equal((await request('actor', `/schedule/appointments/${oneId}`)).status, 200)
    assert.equal((await create('second', 18, [], 'no-grant-sector')).status, 403)
    assert.equal((await request('second', `/schedule/appointments/${bothId}`)).status, 404)
    assert.equal(await m.UserSector.count({ where: { user_id: noGrant.id } }), 0)
    jars.noGrant = await login(noGrant)
    const noneRead = await request('noGrant', `/schedule/appointments/${bothId}`)
    assert.equal(noneRead.status, 404)
    assert.equal((await noneRead.text()).includes(client.name), false)
    assert.equal((await create('actor', 19, [], 'valid-second-sector', otherSector.id)).status, 201)
    const onlyOne = await person('only-one')
    await m.UserSector.create({ user_id: onlyOne.id, sector_id: sector.id, granted_by: admin.id })
    const onlyOneJar = await login(onlyOne)
    jars.onlyOne = onlyOneJar
    const deniedOther = await request('onlyOne', `/schedule/appointments/${bothId}`)
    assert.equal(deniedOther.status, 404)
    assert.equal((await deniedOther.text()).includes(client.name), false)
    const allowedOwn = await request('onlyOne', `/schedule/appointments/${oneId}`)
    assert.equal(allowedOwn.status, 200)
    const deniedMutation = await create('onlyOne', 20, [], 'one-other-sector', otherSector.id)
    assert.equal(deniedMutation.status, 403)
    assert.equal((await deniedMutation.text()).includes(client.name), false)

    const original = await create('actor', 11, [worker.id], 'lifecycle-original')
    assert.equal(original.status, 201, await original.clone().text())
    const originalId = (await original.json()).appointment.id
    const etag = original.headers.get('etag')
    const concurrent = await Promise.all([
      request('actor', `/schedule/appointments/${originalId}`, 'PATCH',
        { address: { street: 'Nova rua' } }, 'patch-race', etag),
      request('actor', `/schedule/appointments/${originalId}/reschedule`, 'POST',
        interval(12), 'reschedule-race', etag),
    ])
    assert.deepEqual(concurrent.map(r => r.status).sort(), [200, 412],
      await Promise.all(concurrent.map(r => r.clone().text())))
    const current = await request('actor', `/schedule/appointments/${originalId}`)
    const state = (await current.json()).appointment
    assert.equal(state.version, 2)
    assert.equal(state.creatorUserId, actor.id)
    assert.deepEqual(state.participantIds, [worker.id])
    assert.equal(state.sync.state === 'SYNCED', false)
    assert.equal(await m.ScheduleAudit.count({ where: { appointment_id: originalId,
      action: ['PATCH', 'RESCHEDULE'] } }), 1)
    assert.equal(await m.ScheduleReservation.count({ where: { appointment_id: originalId, state: 'ACTIVE' } }), 1)
    assert.equal(await m.CalendarOperation.count({ where: { appointment_id: originalId } }), 2)
    assert.equal(await m.ScheduleOutbox.count({ where: { operation_id: (await m.CalendarOperation.findAll({
      where: { appointment_id: originalId } })).map(row => row.id) } }), 2)

    await m.UserSector.create({ user_id: worker.id, sector_id: otherSector.id, granted_by: admin.id })
    const occupied = await create('admin', 13, [worker.id], 'occupied', otherSector.id)
    assert.equal(occupied.status, 201, await occupied.clone().text())
    const before = await m.ScheduleReservation.count({ where: { appointment_id: originalId, state: 'ACTIVE' } })
    const clash = await request('actor', `/schedule/appointments/${originalId}/reschedule`, 'POST',
      interval(13), 'conflict', current.headers.get('etag'))
    assert.equal(clash.status, 409, await clash.clone().text())
    assert.equal(await m.ScheduleReservation.count({ where: { appointment_id: originalId, state: 'ACTIVE' } }), before)
    const unchanged = (await (await request('actor', `/schedule/appointments/${originalId}`)).json()).appointment
    assert.equal(unchanged.version, 2)
    assert.equal(new Date(unchanged.startsAt).toISOString(), new Date(state.startsAt).toISOString())
    assert.equal(new Date(unchanged.endsAt).toISOString(), new Date(state.endsAt).toISOString())
    assert.equal(await m.ScheduleAudit.count({ where: { appointment_id: originalId,
      action: 'RESCHEDULE' } }), concurrent.find(response => response.status === 200) === concurrent[1] ? 1 : 0)
    const cancel = await request('actor', `/schedule/appointments/${originalId}/cancel`, 'POST', {},
      'cancel', current.headers.get('etag'))
    assert.equal(cancel.status, 200, await cancel.clone().text())
    assert.equal((await cancel.json()).appointment.status, 'CANCELLED')
    assert.equal(await m.ScheduleReservation.count({ where: { appointment_id: originalId, state: 'ACTIVE' } }), 0)
    assert.equal(await m.ScheduleAudit.count({ where: { appointment_id: originalId, action: 'CANCEL',
      actor_user_id: actor.id } }), 1)
    assert.equal(await m.CalendarOperation.count({ where: { appointment_id: originalId, action: 'DELETE',
      actor_user_id: actor.id, state: 'PENDING' } }), 1)
    const operations = await m.CalendarOperation.findAll({ where: { appointment_id: originalId } })
    assert.equal(operations.length, 3)
    assert.equal(await m.ScheduleOutbox.count({ where: { operation_id: operations.map(row => row.id) } }), 3)

    // Outbox failure occurs after release/reassignment and appointment UPDATE. Every write,
    // including the command claim, must roll back before the same key can be retried.
    const atomic = await create('actor', 15, [worker.id], 'atomic-create')
    assert.equal(atomic.status, 201, await atomic.clone().text())
    const atomicId = (await atomic.json()).appointment.id
    const originalReservation = await m.ScheduleReservation.findOne({ where: {
      appointment_id: atomicId, state: 'ACTIVE', resource_id: worker.id } })
    const originalOperation = await m.CalendarOperation.findOne({ where: { appointment_id: atomicId } })
    const originalOutbox = await m.ScheduleOutbox.findOne({ where: { operation_id: originalOperation.id } })
    const failOutbox = () => { throw new Error('INJECTED_OUTBOX_FAILURE') }
    m.ScheduleOutbox.addHook('beforeCreate', 't010-outbox-rollback', failOutbox)
    try {
      const failure = await request('actor', `/schedule/appointments/${atomicId}`, 'PATCH',
        { address: { street: 'Not committed' } }, 'atomic-patch', atomic.headers.get('etag'))
      assert.equal(failure.status, 500)
      assert.equal((await failure.text()).includes('INJECTED_OUTBOX_FAILURE'), false)
    } finally { m.ScheduleOutbox.removeHook('beforeCreate', 't010-outbox-rollback') }
    const afterFailure = (await (await request('actor', `/schedule/appointments/${atomicId}`)).json()).appointment
    assert.equal(afterFailure.version, 1)
    assert.equal(afterFailure.address.street, input(15).address.street)
    assert.equal(await m.ScheduleReservation.count({ where: { appointment_id: atomicId } }), 1)
    assert.equal((await m.ScheduleReservation.findByPk(originalReservation.id)).state, 'ACTIVE')
    assert.equal(await m.AppointmentParticipant.count({ where: { appointment_id: atomicId, removed_at: null } }), 1)
    assert.equal(await m.ScheduleAudit.count({ where: { appointment_id: atomicId, action: 'PATCH' } }), 0)
    assert.equal(await m.CalendarOperation.count({ where: { appointment_id: atomicId } }), 1)
    assert.equal(await m.ScheduleOutbox.count({ where: { operation_id: originalOperation.id } }), 1)
    assert.equal((await m.ScheduleOutbox.findByPk(originalOutbox.message_event_id)).status, 'PENDING')
    assert.equal(await m.ScheduleCommand.count({ where: { actor_user_id: actor.id,
      scope: `appointment:${atomicId}:patch`, idempotency_key: `${marker}-atomic-patch` } }), 0)
    const hashScope = `t010:hash:${marker}`
    await assert.rejects(() => db.connection.transaction(async transaction => {
      const claimed = await scheduleRepository.claim(actor.id, hashScope, `${marker}-hash`, 'a'.repeat(64), transaction)
      await scheduleRepository.finish(claimed.id, 'b'.repeat(64), 200, { ok: true }, transaction)
    }), error => error.code === 'idempotencyConflict')
    assert.equal(await m.ScheduleCommand.count({ where: { actor_user_id: actor.id,
      scope: hashScope, idempotency_key: `${marker}-hash` } }), 0)
    const recoveredPatch = await request('actor', `/schedule/appointments/${atomicId}`, 'PATCH',
      { address: { street: 'Not committed' } }, 'atomic-patch', atomic.headers.get('etag'))
    assert.equal(recoveredPatch.status, 200, await recoveredPatch.clone().text())
    assert.equal(await m.CalendarOperation.count({ where: { appointment_id: atomicId } }), 2)
    assert.equal(await m.ScheduleOutbox.count({ where: { operation_id: (await m.CalendarOperation.findAll({
      where: { appointment_id: atomicId } })).map(op => op.id) } }), 2)
    // Two distinct scopes with the same If-Match still serialize on the appointment row.
    const racing = await Promise.all([
      request('actor', `/schedule/appointments/${atomicId}`, 'PATCH',
        { address: { street: 'Race' } }, 'atomic-race', recoveredPatch.headers.get('etag')),
      request('actor', `/schedule/appointments/${atomicId}/refresh-presentation`, 'POST',
        {}, 'atomic-refresh', recoveredPatch.headers.get('etag')),
    ])
    assert.deepEqual(racing.map(result => result.status).sort(), [200, 412])
    assert.equal((await m.Appointment.findByPk(atomicId)).version, '3')
    assert.deepEqual((await m.CalendarOperation.findAll({ where: { appointment_id: atomicId },
      order: [['appointment_version', 'ASC']] })).map(op => Number(op.appointment_version)), [1, 2, 3])
    assert.equal(await m.ScheduleAudit.count({ where: { appointment_id: atomicId,
      action: ['PATCH', 'PRESENTATION_REFRESHED'] } }), 2)
    await assert.rejects(() => db.connection.transaction(transaction =>
      scheduleRepository.updateAppointmentVersion({ id: atomicId, version: 2 },
        { address_snapshot: { street: 'Stale writer' } }, transaction)),
    error => error.code === 'versionMismatch')
    assert.equal((await m.Appointment.findByPk(atomicId)).address_snapshot.street === 'Stale writer', false)
  } finally {
    if (server) await new Promise(resolve => server.close(resolve))
    await db.connection.close()
  }
})