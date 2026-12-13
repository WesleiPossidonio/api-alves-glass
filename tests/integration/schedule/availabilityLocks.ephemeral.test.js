import test from 'node:test'
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'

test('T012: PostgreSQL grant/guard locks serialize writers and retry the whole transaction', {
  skip: process.env.T012_EPHEMERAL_POSTGRES_APPROVED !== '1',
}, async () => {
  assert.equal(process.env.NODE_ENV, 'test')
  assert.equal(process.env.DB_HOST, '127.0.0.1')
  assert.equal(process.env.DB_PORT, '55412')
  assert.equal(process.env.DB_DATABASE, 'feature006_t012_ephemeral')
  const { default: Database } = await import('../../../src/database/index.js')
  const { default: ScheduleRepository } = await import('../../../src/app/repositories/ScheduleRepository.js')
  const db = Database.connection
  const m = Database.models
  const repo = new ScheduleRepository()
  const id = randomUUID()
  try {
    const sector = await m.Sector.create({ name: id, code: `L${id.slice(0, 8)}` })
    const admin = await m.User.create({ name: `Admin ${id}`, email: `admin-${id}@example.test`, password: id, role: 'admin' })
    const user = await m.User.create({ name: id, email: `${id}@example.test`, password: id, role: 'user' })
    await m.UserSector.create({ user_id: user.id, sector_id: sector.id, granted_by: admin.id })
    const locked = await db.transaction()
    let removing
    try {
      assert.equal((await repo.lockGrants([{ userId: user.id, sectorId: sector.id }], locked)).length, 1)
      const [owner] = await db.query('SELECT pg_backend_pid() AS pid', { transaction: locked })
      removing = db.transaction(async transaction => {
        const [pid] = await db.query('SELECT pg_backend_pid() AS pid', { transaction })
        await m.UserSector.destroy({ where: { user_id: user.id, sector_id: sector.id }, transaction })
        return pid[0].pid
      })
      let waiting = false
      for (let attempt = 0; attempt < 100; attempt++) {
        const [rows] = await db.query(`SELECT 1 FROM pg_stat_activity
          WHERE cardinality(pg_blocking_pids(pid)) > 0 AND :owner = ANY(pg_blocking_pids(pid))`,
        { replacements: { owner: owner[0].pid } })
        if (rows.length) { waiting = true; break }
        await new Promise(resolve => setTimeout(resolve, 20))
      }
      assert.equal(waiting, true, 'DELETE must wait for the grant SHARE lock')
    } finally { await locked.commit() }
    await removing
    assert.deepEqual(await repo.transaction(transaction =>
      repo.lockGrants([{ userId: user.id, sectorId: sector.id }], transaction)), [])

    const resource = { kind: 'USER', id: user.id }
    const first = await db.transaction()
    let second
    try {
      await repo.lockResources([resource], first)
      const [owner] = await db.query('SELECT pg_backend_pid() AS pid', { transaction: first })
      second = repo.transaction(async transaction => {
        const [pid] = await db.query('SELECT pg_backend_pid() AS pid', { transaction })
        await repo.lockResources([resource], transaction)
        return { pid: pid[0].pid, count: await repo.reservations(resource,
          new Date('2030-06-12T10:00:00Z'), new Date('2030-06-12T11:00:00Z'), transaction) }
      })
      let waiting = false
      for (let attempt = 0; attempt < 100; attempt++) {
        const [rows] = await db.query(`SELECT 1 FROM pg_stat_activity
          WHERE cardinality(pg_blocking_pids(pid)) > 0 AND :owner = ANY(pg_blocking_pids(pid))`,
        { replacements: { owner: owner[0].pid } })
        if (rows.length) { waiting = true; break }
        await new Promise(resolve => setTimeout(resolve, 20))
      }
      assert.equal(waiting, true, 'second writer must wait for resource guard')
      const client = await m.Client.create({ name: id, email: `client-${id}@example.test`, phone: '123',
        cep: '00000', rua: 'Rua', number_house: '1', bairro: 'Centro', cidade: 'SP', uf: 'SP' }, { transaction: first })
      const appointment = await m.Appointment.create({ sector_id: sector.id, client_id: client.id,
        creator_user_id: admin.id, type: 'VISIT', status: 'CONFIRMED',
        starts_at: new Date('2030-06-12T10:00:00Z'), ends_at: new Date('2030-06-12T11:00:00Z'),
        address_snapshot: { street: id }, address_source: 'DIRECT', version: 1 }, { transaction: first })
      await m.ScheduleReservation.create({ appointment_id: appointment.id, resource_kind: 'USER', resource_id: user.id,
        starts_at: appointment.starts_at, ends_at: appointment.ends_at, state: 'ACTIVE' }, { transaction: first })
    } finally { await first.commit() }
    assert.equal((await second).count, 1)

    let attempts = 0
    assert.equal(await repo.transaction(async () => {
      if (++attempts === 1) throw Object.assign(new Error('serialization'), { code: '40001' })
      return 'committed'
    }), 'committed')
    assert.equal(attempts, 2)
  } finally { await db.close() }
})