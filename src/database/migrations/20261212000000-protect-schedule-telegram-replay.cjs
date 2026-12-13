'use strict'

module.exports = {
  async up(q) {
    await q.sequelize.transaction(async transaction => {
      await q.sequelize.query(`
        CREATE UNIQUE INDEX schedule_telegram_bindings_invite_uq
          ON public.schedule_telegram_bindings (invite_id);
        CREATE TABLE public.schedule_telegram_updates (
          update_id bigint PRIMARY KEY CHECK (update_id >= 0),
          created_at timestamptz NOT NULL DEFAULT now()
        );
        INSERT INTO public.schedule_telegram_updates (update_id)
          SELECT update_id FROM public.schedule_telegram_bindings;
        CREATE TABLE public.schedule_telegram_proposals (
          id uuid PRIMARY KEY,
          user_id uuid NOT NULL REFERENCES public.schedule_telegram_bindings(user_id) ON UPDATE RESTRICT ON DELETE RESTRICT,
          action varchar(32) NOT NULL CHECK (action IN ('CREATE','UPDATE','RESCHEDULE','CANCEL','BATCH')),
          payload jsonb NOT NULL CHECK (jsonb_typeof(payload) = 'object'),
          payload_hash char(64) NOT NULL CHECK (payload_hash ~ '^[0-9a-f]{64}$'),
          appointment_version bigint CHECK (appointment_version IS NULL OR appointment_version > 0),
          telegram_chat_id bigint NOT NULL CHECK (telegram_chat_id > 0),
          telegram_message_id bigint NOT NULL CHECK (telegram_message_id > 0),
          token_hash char(64) NOT NULL UNIQUE CHECK (token_hash ~ '^[0-9a-f]{64}$'),
          expires_at timestamptz NOT NULL,
          consumed_at timestamptz,
          consumed_update_id bigint UNIQUE REFERENCES public.schedule_telegram_updates(update_id)
            ON UPDATE RESTRICT ON DELETE RESTRICT,
          revoked_at timestamptz,
          created_at timestamptz NOT NULL DEFAULT now(),
          CHECK (expires_at > created_at),
          CHECK (consumed_at IS NULL OR revoked_at IS NULL),
          CHECK ((consumed_at IS NULL) = (consumed_update_id IS NULL))
        );
        CREATE INDEX schedule_telegram_proposals_active_user_idx
          ON public.schedule_telegram_proposals (user_id,expires_at)
          WHERE consumed_at IS NULL AND revoked_at IS NULL;
        CREATE FUNCTION public.guard_schedule_telegram_proposal() RETURNS trigger LANGUAGE plpgsql AS $$
        BEGIN
          IF NEW.user_id IS DISTINCT FROM OLD.user_id OR NEW.action IS DISTINCT FROM OLD.action
            OR NEW.payload IS DISTINCT FROM OLD.payload OR NEW.payload_hash IS DISTINCT FROM OLD.payload_hash
            OR NEW.appointment_version IS DISTINCT FROM OLD.appointment_version
            OR NEW.telegram_chat_id IS DISTINCT FROM OLD.telegram_chat_id
            OR NEW.telegram_message_id IS DISTINCT FROM OLD.telegram_message_id
            OR NEW.token_hash IS DISTINCT FROM OLD.token_hash OR NEW.expires_at IS DISTINCT FROM OLD.expires_at
            OR NEW.created_at IS DISTINCT FROM OLD.created_at
            OR (OLD.consumed_at IS NOT NULL AND (NEW.consumed_at IS DISTINCT FROM OLD.consumed_at
              OR NEW.consumed_update_id IS DISTINCT FROM OLD.consumed_update_id))
            OR (OLD.revoked_at IS NOT NULL AND NEW.revoked_at IS DISTINCT FROM OLD.revoked_at) THEN
            RAISE EXCEPTION 'TELEGRAM_PROPOSAL_IMMUTABLE' USING ERRCODE='23514';
          END IF;
          IF NEW.consumed_at IS NOT NULL AND OLD.consumed_at IS NULL THEN
            IF OLD.revoked_at IS NOT NULL OR OLD.expires_at <= now()
              OR NOT EXISTS (SELECT 1 FROM public.schedule_telegram_bindings
                WHERE user_id=OLD.user_id AND revoked_at IS NULL FOR UPDATE)
              OR NOT EXISTS (SELECT 1 FROM public.users
                WHERE id=OLD.user_id AND role='user' AND status_users='active'
                  AND telegram_access_enabled=true FOR UPDATE)
              OR (OLD.action = 'CANCEL' AND (
                NOT EXISTS (SELECT 1 FROM public.user_sectors
                  WHERE user_id=OLD.user_id AND sector_id=(OLD.payload->>'sectorId')::uuid FOR SHARE)
                OR NOT EXISTS (SELECT 1 FROM public.appointments
                  WHERE id=(OLD.payload->>'appointmentId')::uuid
                    AND sector_id=(OLD.payload->>'sectorId')::uuid
                    AND version=OLD.appointment_version AND status='CONFIRMED' FOR SHARE))) THEN
              RAISE EXCEPTION 'TELEGRAM_PROPOSAL_UNAVAILABLE' USING ERRCODE='23514';
            END IF;
          END IF;
          RETURN NEW;
        END $$;
        CREATE TRIGGER schedule_telegram_proposal_guard BEFORE UPDATE ON public.schedule_telegram_proposals
          FOR EACH ROW EXECUTE FUNCTION public.guard_schedule_telegram_proposal();
        CREATE FUNCTION public.revoke_schedule_telegram_proposals() RETURNS trigger LANGUAGE plpgsql AS $$
        BEGIN
          IF OLD.revoked_at IS NULL AND NEW.revoked_at IS NOT NULL THEN
            UPDATE public.schedule_telegram_proposals SET revoked_at=now()
              WHERE user_id=NEW.user_id AND consumed_at IS NULL AND revoked_at IS NULL;
          END IF;
          RETURN NEW;
        END $$;
        CREATE TRIGGER schedule_telegram_binding_revoke_proposals
          AFTER UPDATE OF revoked_at ON public.schedule_telegram_bindings
          FOR EACH ROW EXECUTE FUNCTION public.revoke_schedule_telegram_proposals();
      `, { transaction })
      const [roles] = await q.sequelize.query(`SELECT 1 FROM pg_roles WHERE rolname='feature006'`, { transaction })
      if (roles.length) await q.sequelize.query(`GRANT SELECT, INSERT ON public.schedule_telegram_updates TO feature006;
        GRANT SELECT, INSERT, UPDATE ON public.schedule_telegram_proposals TO feature006`,
        { transaction })
    })
  },
  async down() { throw new Error('TELEGRAM_REPLAY_ROLLBACK_REQUIRES_APPROVED_DATA_PRESERVATION') },
}