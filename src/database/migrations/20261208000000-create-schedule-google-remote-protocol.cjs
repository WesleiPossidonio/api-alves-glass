'use strict';

module.exports = {
  async up(q) {
    await q.sequelize.transaction(async transaction => {
      await q.sequelize.query(`
        ALTER TABLE schedule_calendar_operations ADD COLUMN delivery_mode text;
        UPDATE schedule_calendar_operations SET delivery_mode=CASE WHEN provider='LOCAL' THEN 'LOCAL' ELSE 'GOOGLE_SIMULATED' END;
        ALTER TABLE schedule_calendar_operations ALTER COLUMN delivery_mode SET NOT NULL;
        ALTER TABLE schedule_calendar_operations ADD CONSTRAINT schedule_operation_mode_ck
          CHECK ((provider='LOCAL' AND delivery_mode='LOCAL') OR (provider='GOOGLE' AND delivery_mode IN ('GOOGLE_SIMULATED','GOOGLE_REMOTE')));
        ALTER TABLE schedule_outbox ADD COLUMN delivery_mode text;
        UPDATE schedule_outbox SET delivery_mode=CASE WHEN provider='LOCAL' THEN 'LOCAL' ELSE 'GOOGLE_SIMULATED' END;
        ALTER TABLE schedule_outbox ALTER COLUMN delivery_mode SET NOT NULL;
        ALTER TABLE schedule_outbox ADD CONSTRAINT schedule_outbox_mode_ck
          CHECK ((provider='LOCAL' AND delivery_mode='LOCAL') OR (provider='GOOGLE' AND delivery_mode IN ('GOOGLE_SIMULATED','GOOGLE_REMOTE')));
        CREATE TABLE schedule_google_remote_attempts (
          id uuid PRIMARY KEY, operation_id uuid NOT NULL REFERENCES schedule_calendar_operations(id),
          message_event_id uuid NOT NULL REFERENCES schedule_outbox(message_event_id),
          mapping_version bigint NOT NULL, calendar_id text NOT NULL, event_id text NOT NULL,
          state text NOT NULL CHECK (state IN ('AUTHORIZED','IN_FLIGHT','VERIFYING','UNCERTAIN','CONFIRMED','REVOKED')),
          reason text, created_at timestamptz NOT NULL DEFAULT now(), updated_at timestamptz NOT NULL DEFAULT now(),
          UNIQUE (operation_id)
        );
      `, { transaction })
    })
  },
  async down() { throw new Error('GOOGLE_REMOTE_PROTOCOL_ROLLBACK_REQUIRES_APPROVED_DATA_PRESERVATION') },
}