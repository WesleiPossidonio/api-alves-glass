'use strict';

const { readdirSync } = require('node:fs');

// Local schedule foundation only. No external delivery, installation activation or broker.
module.exports = {
  async up(queryInterface) {
    // This migration is last in the versioned chain. Never accept a partial baseline.
    const previous = readdirSync(__dirname)
      .filter((name) => /^\d+.*\.cjs$/.test(name) && name < '20261201000000-create-schedule-local-foundation.cjs')
      .sort();
    if (previous.length !== 29 || previous.at(-1) !== '20261130000000-enforce-budget-pdf-lifecycle.cjs') {
      throw new Error('SCHEDULE_VERSIONED_CHAIN_CHANGED');
    }
    await queryInterface.sequelize.transaction(async (transaction) => {
      const [rows] = await queryInterface.sequelize.query(
        `SELECT count(*)::integer AS applied FROM public."SequelizeMeta"
         WHERE name IN (:names)`,
        {
          transaction,
          replacements: {
            names: previous,
          },
        },
      );
      if (Number(rows[0]?.applied) !== previous.length) throw new Error('SCHEDULE_PRIOR_MIGRATIONS_REQUIRED');
      await queryInterface.sequelize.query(`
        CREATE TABLE public.schedule_vehicles (
          id uuid PRIMARY KEY,
          identifier text NOT NULL,
          operational_state varchar(16) NOT NULL DEFAULT 'AVAILABLE'
            CHECK (operational_state IN ('AVAILABLE','UNAVAILABLE')),
          revision bigint NOT NULL DEFAULT 1 CHECK (revision > 0),
          created_at timestamptz NOT NULL DEFAULT now(),
          updated_at timestamptz NOT NULL DEFAULT now(),
          CONSTRAINT schedule_vehicles_identifier_nonempty CHECK (length(btrim(identifier)) > 0)
        );
        CREATE UNIQUE INDEX schedule_vehicles_identifier_uq ON public.schedule_vehicles (lower(btrim(identifier)));

        CREATE TABLE public.appointments (
          id uuid PRIMARY KEY,
          sector_id uuid NOT NULL REFERENCES public.sectors(id) ON UPDATE RESTRICT ON DELETE RESTRICT,
          client_id uuid NOT NULL REFERENCES public.client(id) ON UPDATE RESTRICT ON DELETE RESTRICT,
          service_order_id uuid REFERENCES public.service_orders(id) ON UPDATE RESTRICT ON DELETE RESTRICT,
          type varchar(16) NOT NULL CHECK (type IN ('VISIT','INSTALLATION','MAINTENANCE')),
          status varchar(16) NOT NULL DEFAULT 'CONFIRMED' CHECK (status IN ('CONFIRMED','CANCELLED')),
          starts_at timestamptz NOT NULL,
          ends_at timestamptz NOT NULL,
          address_snapshot jsonb NOT NULL CHECK (jsonb_typeof(address_snapshot) = 'object' AND address_snapshot <> '{}'::jsonb),
          address_source varchar(16) NOT NULL CHECK (address_source IN ('DIRECT','SERVICE_ORDER')),
          creator_user_id uuid NOT NULL REFERENCES public.users(id) ON UPDATE RESTRICT ON DELETE RESTRICT,
          version bigint NOT NULL DEFAULT 1 CHECK (version > 0),
          created_at timestamptz NOT NULL DEFAULT now(),
          updated_at timestamptz NOT NULL DEFAULT now(),
          cancelled_at timestamptz,
          CONSTRAINT appointments_interval_chk CHECK (starts_at < ends_at),
          CONSTRAINT appointments_installation_source_chk CHECK (
            (type = 'INSTALLATION' AND service_order_id IS NOT NULL AND address_source = 'SERVICE_ORDER')
            OR (type <> 'INSTALLATION' AND address_source = 'DIRECT')),
          CONSTRAINT appointments_cancelled_at_chk CHECK (
            (status = 'CANCELLED') = (cancelled_at IS NOT NULL))
        );
        CREATE INDEX appointments_sector_time_idx ON public.appointments (sector_id, starts_at, id);
        CREATE INDEX appointments_service_order_idx ON public.appointments (service_order_id) WHERE service_order_id IS NOT NULL;

        CREATE TABLE public.appointment_participants (
          id uuid PRIMARY KEY,
          appointment_id uuid NOT NULL REFERENCES public.appointments(id) ON UPDATE RESTRICT ON DELETE RESTRICT,
          user_id uuid NOT NULL REFERENCES public.users(id) ON UPDATE RESTRICT ON DELETE RESTRICT,
          assigned_at timestamptz NOT NULL DEFAULT now(),
          removed_at timestamptz CHECK (removed_at IS NULL OR removed_at >= assigned_at)
        );
        CREATE UNIQUE INDEX appointment_participants_active_uq ON public.appointment_participants (appointment_id,user_id) WHERE removed_at IS NULL;
        CREATE TABLE public.appointment_vehicles (
          id uuid PRIMARY KEY,
          appointment_id uuid NOT NULL REFERENCES public.appointments(id) ON UPDATE RESTRICT ON DELETE RESTRICT,
          vehicle_id uuid NOT NULL REFERENCES public.schedule_vehicles(id) ON UPDATE RESTRICT ON DELETE RESTRICT,
          assigned_at timestamptz NOT NULL DEFAULT now(),
          removed_at timestamptz CHECK (removed_at IS NULL OR removed_at >= assigned_at)
        );
        CREATE UNIQUE INDEX appointment_vehicles_active_uq ON public.appointment_vehicles (appointment_id,vehicle_id) WHERE removed_at IS NULL;

        CREATE TABLE public.schedule_resource_guards (
          resource_kind varchar(8) NOT NULL CHECK (resource_kind IN ('USER','VEHICLE')),
          resource_id uuid NOT NULL,
          user_id uuid UNIQUE REFERENCES public.users(id) ON UPDATE RESTRICT ON DELETE RESTRICT,
          vehicle_id uuid UNIQUE REFERENCES public.schedule_vehicles(id) ON UPDATE RESTRICT ON DELETE RESTRICT,
          PRIMARY KEY (resource_kind, resource_id),
          CONSTRAINT schedule_guard_identity_chk CHECK (
            (resource_kind = 'USER' AND user_id IS NOT NULL AND user_id = resource_id AND vehicle_id IS NULL)
            OR (resource_kind = 'VEHICLE' AND vehicle_id IS NOT NULL AND vehicle_id = resource_id AND user_id IS NULL))
        );
        CREATE TABLE public.schedule_reservations (
          id uuid PRIMARY KEY,
          appointment_id uuid NOT NULL REFERENCES public.appointments(id) ON UPDATE RESTRICT ON DELETE RESTRICT,
          resource_kind varchar(8) NOT NULL,
          resource_id uuid NOT NULL,
          starts_at timestamptz NOT NULL,
          ends_at timestamptz NOT NULL,
          state varchar(8) NOT NULL CHECK (state IN ('HELD','ACTIVE','RELEASED')),
          released_at timestamptz,
          version bigint NOT NULL DEFAULT 1 CHECK (version > 0),
          created_at timestamptz NOT NULL DEFAULT now(),
          CONSTRAINT schedule_reservations_guard_fk FOREIGN KEY (resource_kind,resource_id)
            REFERENCES public.schedule_resource_guards(resource_kind,resource_id) ON UPDATE RESTRICT ON DELETE RESTRICT,
          CONSTRAINT schedule_reservations_interval_chk CHECK (starts_at < ends_at),
          CONSTRAINT schedule_reservations_release_chk CHECK ((state = 'RELEASED') = (released_at IS NOT NULL))
        );
        CREATE INDEX schedule_reservations_resource_idx ON public.schedule_reservations
          (resource_kind,resource_id,starts_at,ends_at) WHERE state IN ('HELD','ACTIVE');
        CREATE INDEX schedule_reservations_appointment_idx ON public.schedule_reservations (appointment_id);

        CREATE TABLE public.schedule_availability_blocks (
          id uuid PRIMARY KEY,
          resource_kind varchar(8) NOT NULL,
          resource_id uuid NOT NULL,
          starts_at timestamptz NOT NULL,
          ends_at timestamptz NOT NULL,
          reason varchar(16) NOT NULL CHECK (reason IN ('ABSENCE','MANUAL','MAINTENANCE','UNAVAILABLE')),
          status varchar(8) NOT NULL DEFAULT 'ACTIVE' CHECK (status IN ('ACTIVE','REMOVED')),
          actor_user_id uuid NOT NULL REFERENCES public.users(id) ON UPDATE RESTRICT ON DELETE RESTRICT,
          version bigint NOT NULL DEFAULT 1 CHECK (version > 0),
          created_at timestamptz NOT NULL DEFAULT now(),
          updated_at timestamptz NOT NULL DEFAULT now(),
          CONSTRAINT schedule_blocks_guard_fk FOREIGN KEY (resource_kind,resource_id)
            REFERENCES public.schedule_resource_guards(resource_kind,resource_id) ON UPDATE RESTRICT ON DELETE RESTRICT,
          CONSTRAINT schedule_blocks_interval_chk CHECK (starts_at < ends_at)
        );
        CREATE INDEX schedule_blocks_resource_idx ON public.schedule_availability_blocks
          (resource_kind,resource_id,starts_at,ends_at) WHERE status = 'ACTIVE';

        CREATE TABLE public.schedule_audits (
          id uuid PRIMARY KEY,
          appointment_id uuid REFERENCES public.appointments(id) ON UPDATE RESTRICT ON DELETE RESTRICT,
          actor_user_id uuid NOT NULL REFERENCES public.users(id) ON UPDATE RESTRICT ON DELETE RESTRICT,
          action varchar(64) NOT NULL CHECK (length(btrim(action)) > 0),
          metadata jsonb NOT NULL DEFAULT '{}'::jsonb CHECK (jsonb_typeof(metadata) = 'object'),
          occurred_at timestamptz NOT NULL DEFAULT now()
        );
        CREATE INDEX schedule_audits_appointment_time_idx ON public.schedule_audits (appointment_id,occurred_at);
        CREATE FUNCTION public.reject_schedule_audit_mutation() RETURNS trigger LANGUAGE plpgsql AS $$
        BEGIN RAISE EXCEPTION 'SCHEDULE_AUDIT_APPEND_ONLY' USING ERRCODE='23514'; END $$;
        CREATE TRIGGER schedule_audits_append_only BEFORE UPDATE OR DELETE ON public.schedule_audits
          FOR EACH ROW EXECUTE FUNCTION public.reject_schedule_audit_mutation();
        CREATE TABLE public.schedule_commands (
          id uuid PRIMARY KEY,
          actor_user_id uuid NOT NULL REFERENCES public.users(id) ON UPDATE RESTRICT ON DELETE RESTRICT,
          channel varchar(16) NOT NULL CHECK (channel IN ('WEB','TELEGRAM')),
          scope varchar(128) NOT NULL CHECK (length(btrim(scope)) > 0),
          idempotency_key varchar(255) NOT NULL CHECK (length(btrim(idempotency_key)) > 0),
          request_hash varchar(64) NOT NULL CHECK (length(request_hash) = 64),
          http_status integer CHECK (http_status BETWEEN 200 AND 599),
          response_body jsonb,
          created_at timestamptz NOT NULL DEFAULT now(),
          CONSTRAINT schedule_commands_result_chk CHECK ((http_status IS NULL) = (response_body IS NULL)),
          CONSTRAINT schedule_commands_dedup_uq UNIQUE (actor_user_id,channel,scope,idempotency_key)
        );
      `, { transaction });
    });
  },

  async down() {
    // Historical appointments, audit and reservations must not be removed by CLI rollback.
    throw new Error('SCHEDULE_FOUNDATION_ROLLBACK_REQUIRES_APPROVED_DATA_PRESERVATION');
  },
};