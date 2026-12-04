import test from 'node:test'
import assert from 'node:assert/strict'
import Sequelize from 'sequelize'
import SectorAuthorizationAudit from '../../../src/app/models/SectorAuthorizationAudit.js'

test('sector grant audit supplies occurred_at before Sequelize validation', () => {
  SectorAuthorizationAudit.init(new Sequelize('postgres://unused:unused@127.0.0.1:1/unused', { logging: false }))
  assert.ok(SectorAuthorizationAudit.rawAttributes.occurred_at.defaultValue)
  const audit = SectorAuthorizationAudit.build({ actor_user_id: '00000000-0000-4000-8000-000000000001',
    affected_user_id: '00000000-0000-4000-8000-000000000002',
    sector_id: '00000000-0000-4000-8000-000000000003', action: 'GRANT', reason: 'E2E FEATURE 006' })
  assert.ok(audit.occurred_at instanceof Date)
})