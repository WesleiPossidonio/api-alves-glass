'use strict';

module.exports = {
  async up(queryInterface) {
    await queryInterface.sequelize.query(`CREATE TABLE schedule_google_simulated_effects (
      calendar_id text NOT NULL, event_id text NOT NULL, payload jsonb,
      updated_at timestamptz NOT NULL DEFAULT now(), PRIMARY KEY(calendar_id,event_id),
      CHECK (calendar_id NOT LIKE 'local:%')
    )`)
  },
  async down() { throw new Error('SCHEDULE_GOOGLE_SIMULATION_ROLLBACK_REQUIRES_APPROVED_DATA_PRESERVATION') },
}