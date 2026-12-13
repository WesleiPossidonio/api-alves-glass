import test from 'node:test'
import assert from 'node:assert/strict'
import { createScheduleCalendarAclService } from '../../../src/app/services/ScheduleCalendarAclService.js'

test('ACL reader eligibility is scoped and cannot grant remote permissions', async () => {
  const sectorId = '00000000-0000-4000-8000-000000000001'
  let prepared = true
  const database = { connection: { async query(sql, options) {
    assert.deepEqual(options.replacements, { sectorId })
    assert.match(sql, /schedule_sector_calendar_mappings/)
    assert.match(sql, /u\.status_users='active'/)
    assert.match(sql, /us\.sector_id=:sectorId/)
    return [{ prepared, readers: ['eligible'] }]
  } } }
  const service = createScheduleCalendarAclService(database)
  assert.deepEqual(await service.eligibleReaders(sectorId), ['eligible'])
  prepared = false
  await assert.rejects(service.eligibleReaders(sectorId), /GOOGLE_ACL_MAPPING_NOT_PREPARED/)
  await assert.rejects(service.eligibleReaders('invalid'), /GOOGLE_ACL_SECTOR_REQUIRED/)
  await assert.rejects(service.reconcile(), /GOOGLE_ACL_REMOTE_VERIFICATION_REQUIRED/)
})