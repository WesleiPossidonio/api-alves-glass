'use strict'

module.exports = {
  async up(q) {
    await q.sequelize.transaction(async transaction => {
      await q.sequelize.query(`
        CREATE TABLE public.schedule_telegram_bindings (
          user_id uuid PRIMARY KEY REFERENCES public.users(id) ON UPDATE RESTRICT ON DELETE RESTRICT,
          telegram_user_id bigint NOT NULL UNIQUE CHECK (telegram_user_id > 0),
          invite_id uuid NOT NULL REFERENCES public.schedule_telegram_invites(id) ON UPDATE RESTRICT ON DELETE RESTRICT,
          update_id bigint NOT NULL UNIQUE CHECK (update_id >= 0),
          activated_at timestamptz NOT NULL DEFAULT now(),
          revoked_at timestamptz
        );
        CREATE INDEX schedule_telegram_bindings_invite_idx ON public.schedule_telegram_bindings(invite_id);
      `, { transaction })
      const [roles] = await q.sequelize.query(`SELECT 1 FROM pg_roles WHERE rolname='feature006'`, { transaction })
      if (roles.length) await q.sequelize.query(`GRANT SELECT, INSERT, UPDATE ON
        public.schedule_telegram_bindings TO feature006`, { transaction })
    })
  },
  async down() { throw new Error('TELEGRAM_BINDINGS_ROLLBACK_REQUIRES_APPROVED_DATA_PRESERVATION') },
}