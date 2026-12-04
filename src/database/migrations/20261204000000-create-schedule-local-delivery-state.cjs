'use strict'

module.exports = {
  async up(queryInterface) {
    await queryInterface.sequelize.transaction(async transaction => {
      await queryInterface.sequelize.query(`
        CREATE TABLE schedule_local_calendar_effects (
          calendar_id text NOT NULL,
          event_id text NOT NULL,
          payload jsonb,
          updated_at timestamptz NOT NULL DEFAULT now(),
          PRIMARY KEY (calendar_id,event_id)
        )
      `, { transaction })
    })
  },
  async down() { throw new Error('SCHEDULE_LOCAL_EFFECTS_ROLLBACK_REQUIRES_APPROVED_DATA_PRESERVATION') },
}