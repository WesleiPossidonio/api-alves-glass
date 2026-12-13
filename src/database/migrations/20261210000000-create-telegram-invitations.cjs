'use strict'

module.exports = {
  async up(q) {
    await q.sequelize.transaction(async transaction => {
      await q.sequelize.query(`
        ALTER TABLE public.users ADD COLUMN phone varchar(16);
        ALTER TABLE public.users ADD CONSTRAINT users_phone_e164_ck
          CHECK (phone IS NULL OR phone ~ '^\\+[1-9][0-9]{7,14}$');
        CREATE FUNCTION public.reject_telegram_phone_change() RETURNS trigger LANGUAGE plpgsql AS $$
        BEGIN
          IF OLD.phone IS DISTINCT FROM NEW.phone AND OLD.telegram_access_enabled THEN
            RAISE EXCEPTION 'REVOKE_TELEGRAM_ACCESS_BEFORE_PHONE_CHANGE' USING ERRCODE='23514';
          END IF;
          RETURN NEW;
        END $$;
        CREATE TRIGGER users_telegram_phone_guard BEFORE UPDATE OF phone ON public.users
          FOR EACH ROW EXECUTE FUNCTION public.reject_telegram_phone_change();
        CREATE TABLE public.schedule_telegram_invites (
          id uuid PRIMARY KEY, user_id uuid NOT NULL REFERENCES public.users(id),
          token_hash char(64) NOT NULL UNIQUE, token_secret text NOT NULL,
          phone_snapshot varchar(16) NOT NULL,
          expires_at timestamptz NOT NULL, consumed_at timestamptz, revoked_at timestamptz,
          created_at timestamptz NOT NULL DEFAULT now(),
          CHECK (phone_snapshot ~ '^\\+[1-9][0-9]{7,14}$'),
          CHECK (expires_at > created_at)
        );
        CREATE UNIQUE INDEX schedule_telegram_invites_active_user_uq ON public.schedule_telegram_invites(user_id)
          WHERE consumed_at IS NULL AND revoked_at IS NULL;
        CREATE TABLE public.schedule_telegram_invite_outbox (
          id uuid PRIMARY KEY, invite_id uuid NOT NULL REFERENCES public.schedule_telegram_invites(id),
          user_id uuid NOT NULL REFERENCES public.users(id),
          idempotency_key varchar(255) NOT NULL,
          state varchar(24) NOT NULL DEFAULT 'PENDING'
            CHECK (state IN ('PENDING','IN_FLIGHT','ACCEPTED_TECHNICAL','UNCERTAIN','PRE_CALL_FAILED','REVOKED')),
          created_at timestamptz NOT NULL DEFAULT now(), started_at timestamptz, finished_at timestamptz,
          UNIQUE(user_id,idempotency_key)
        );
        CREATE INDEX schedule_telegram_invite_outbox_user_time_idx
          ON public.schedule_telegram_invite_outbox(user_id,started_at DESC);
      `, { transaction })
      // This dev deployment uses a separate schema owner and application role.
      // Provision only the DML needed by the existing application role.
      const [roles] = await q.sequelize.query(`SELECT 1 FROM pg_roles WHERE rolname='feature006'`, { transaction })
      if (roles.length) await q.sequelize.query(`GRANT SELECT, INSERT, UPDATE ON
        public.schedule_telegram_invites, public.schedule_telegram_invite_outbox TO feature006`, { transaction })
    })
  },
  async down() { throw new Error('TELEGRAM_INVITES_ROLLBACK_REQUIRES_APPROVED_DATA_PRESERVATION') },
}