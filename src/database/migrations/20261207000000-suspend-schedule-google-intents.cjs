'use strict';

module.exports = {
  async up(queryInterface) {
    await queryInterface.sequelize.transaction(async transaction => {
      await queryInterface.sequelize.query(`
        ALTER TABLE schedule_calendar_operations ADD COLUMN suspended_at timestamptz,
          ADD COLUMN suspension_reason text, ADD COLUMN suspension_decision_id uuid;
        CREATE INDEX schedule_google_suspended_idx ON schedule_calendar_operations(appointment_id)
          WHERE provider='GOOGLE' AND state IN ('SUSPENDED','REPAIR_NEEDED');
      `, { transaction })
    })
  },
  async down() { throw new Error('SCHEDULE_GOOGLE_SUSPENSION_ROLLBACK_REQUIRES_APPROVED_DATA_PRESERVATION') },
}