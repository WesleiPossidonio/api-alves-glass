'use strict';

module.exports = {
  async up(queryInterface) {
    await queryInterface.sequelize.transaction(async transaction => {
      await queryInterface.sequelize.query(`
        CREATE TABLE schedule_calendar_templates (
          id uuid PRIMARY KEY DEFAULT gen_random_uuid(), company_scope text NOT NULL DEFAULT 'CURRENT',
          name text NOT NULL, title_format text NOT NULL, description_format text NOT NULL,
          color_ids jsonb NOT NULL, active boolean NOT NULL DEFAULT true,
          version bigint NOT NULL DEFAULT 1 CHECK (version > 0),
          updated_by uuid REFERENCES users(id), updated_at timestamptz NOT NULL DEFAULT now()
        );
        CREATE UNIQUE INDEX schedule_calendar_template_active_idx ON schedule_calendar_templates(company_scope) WHERE active;
        CREATE TABLE schedule_calendar_links (
          appointment_id uuid PRIMARY KEY REFERENCES appointments(id) ON DELETE RESTRICT,
          sector_id uuid NOT NULL REFERENCES sectors(id), calendar_id text NOT NULL,
          google_event_id text NOT NULL, sync_state text NOT NULL DEFAULT 'PENDING',
          last_confirmed_operation_id uuid, last_error_code text,
          UNIQUE (calendar_id,google_event_id)
        );
        CREATE TABLE schedule_calendar_operations (
          id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
          appointment_id uuid NOT NULL REFERENCES schedule_calendar_links(appointment_id),
          appointment_version bigint NOT NULL,
          action text NOT NULL CHECK (action IN ('CREATE','UPDATE','DELETE','REFRESH_PRESENTATION')),
          template_version bigint, rendered_payload jsonb NOT NULL,
          actor_user_id uuid NOT NULL REFERENCES users(id),
          state text NOT NULL DEFAULT 'PENDING', attempts integer NOT NULL DEFAULT 0,
          last_error_code text, created_at timestamptz NOT NULL DEFAULT now(),
          UNIQUE (appointment_id,appointment_version)
        );
        CREATE TABLE schedule_outbox (
          message_event_id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
          operation_id uuid NOT NULL UNIQUE REFERENCES schedule_calendar_operations(id),
          status text NOT NULL DEFAULT 'PENDING', attempts integer NOT NULL DEFAULT 0,
          available_at timestamptz NOT NULL DEFAULT now(), locked_until timestamptz,
          locked_by uuid, last_error text, created_at timestamptz NOT NULL DEFAULT now()
        );
        CREATE INDEX schedule_outbox_claim_idx ON schedule_outbox(status,available_at);
        CREATE TABLE schedule_delivery_receipts (
          consumer text NOT NULL, message_event_id uuid NOT NULL REFERENCES schedule_outbox(message_event_id),
          operation_id uuid NOT NULL REFERENCES schedule_calendar_operations(id),
          attempt_id uuid NOT NULL, outcome text NOT NULL, received_at timestamptz NOT NULL DEFAULT now(),
          PRIMARY KEY (consumer,message_event_id)
        );
      `, { transaction })
    })
  },
  async down() { throw new Error('SCHEDULE_DELIVERY_ROLLBACK_REQUIRES_APPROVED_DATA_PRESERVATION') },
}