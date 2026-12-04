'use strict';

module.exports = {
  async up(queryInterface) {
    await queryInterface.sequelize.transaction(async transaction => {
      await queryInterface.sequelize.query(`
        CREATE TABLE schedule_sector_calendar_mappings (
          sector_id uuid PRIMARY KEY REFERENCES sectors(id), calendar_id text NOT NULL UNIQUE,
          state text NOT NULL CHECK (state IN ('PREPARED','REVOKED')),
          version bigint NOT NULL DEFAULT 1 CHECK (version > 0),
          updated_by uuid NOT NULL REFERENCES users(id), updated_at timestamptz NOT NULL DEFAULT now(),
          CHECK (length(calendar_id) > 0 AND calendar_id NOT LIKE 'local:%')
        );
        ALTER TABLE schedule_calendar_links ADD COLUMN provider text NOT NULL DEFAULT 'LOCAL'
          CHECK (provider IN ('LOCAL','GOOGLE'));
        ALTER TABLE schedule_calendar_operations ADD COLUMN provider text NOT NULL DEFAULT 'LOCAL'
          CHECK (provider IN ('LOCAL','GOOGLE'));
        ALTER TABLE schedule_outbox ADD COLUMN provider text NOT NULL DEFAULT 'LOCAL'
          CHECK (provider IN ('LOCAL','GOOGLE'));
        ALTER TABLE schedule_delivery_receipts ADD COLUMN provider text NOT NULL DEFAULT 'LOCAL'
          CHECK (provider IN ('LOCAL','GOOGLE'));
        ALTER TABLE schedule_calendar_links ADD CONSTRAINT schedule_links_provider_calendar_ck
          CHECK ((provider='LOCAL' AND calendar_id LIKE 'local:%') OR
            (provider='GOOGLE' AND calendar_id NOT LIKE 'local:%'));
        ALTER TABLE schedule_calendar_links ADD CONSTRAINT schedule_links_appointment_provider_uq UNIQUE (appointment_id,provider);
        ALTER TABLE schedule_calendar_operations ADD CONSTRAINT schedule_ops_id_provider_uq UNIQUE (id,provider);
        ALTER TABLE schedule_outbox ADD CONSTRAINT schedule_outbox_message_provider_uq UNIQUE (message_event_id,provider);
        ALTER TABLE schedule_calendar_operations ADD CONSTRAINT schedule_ops_link_provider_fk
          FOREIGN KEY (appointment_id,provider) REFERENCES schedule_calendar_links(appointment_id,provider);
        ALTER TABLE schedule_outbox ADD CONSTRAINT schedule_outbox_op_provider_fk
          FOREIGN KEY (operation_id,provider) REFERENCES schedule_calendar_operations(id,provider);
        ALTER TABLE schedule_delivery_receipts ADD CONSTRAINT schedule_receipt_message_provider_fk
          FOREIGN KEY (message_event_id,provider) REFERENCES schedule_outbox(message_event_id,provider);
        ALTER TABLE schedule_delivery_receipts ADD CONSTRAINT schedule_receipt_op_provider_fk
          FOREIGN KEY (operation_id,provider) REFERENCES schedule_calendar_operations(id,provider);
        CREATE INDEX schedule_outbox_provider_claim_idx ON schedule_outbox(provider,status,available_at);
      `, { transaction })
    })
  },
  async down() { throw new Error('SCHEDULE_PROVIDER_ROLLBACK_REQUIRES_APPROVED_DATA_PRESERVATION') },
}