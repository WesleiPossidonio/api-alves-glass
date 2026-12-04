'use strict';

module.exports = {
  async up(queryInterface) {
    await queryInterface.sequelize.transaction(async transaction => {
      const [meta] = await queryInterface.sequelize.query(
        `SELECT count(*)::integer AS applied FROM public."SequelizeMeta"
         WHERE name = '20261201000000-create-schedule-local-foundation.cjs'`, { transaction });
      if (meta[0].applied !== 1) throw new Error('SCHEDULE_FOUNDATION_REQUIRED');
      await queryInterface.sequelize.query(`
        CREATE TABLE public.schedule_batch_previews (
          id uuid PRIMARY KEY,
          actor_user_id uuid NOT NULL REFERENCES public.users(id) ON UPDATE RESTRICT ON DELETE RESTRICT,
          payload jsonb NOT NULL CHECK (jsonb_typeof(payload) = 'array' AND jsonb_array_length(payload) BETWEEN 1 AND 25),
          payload_hash varchar(64) NOT NULL CHECK (length(payload_hash) = 64),
          expires_at timestamptz NOT NULL,
          status varchar(16) NOT NULL DEFAULT 'OPEN' CHECK (status IN ('OPEN','CONFIRMED','EXPIRED')),
          version bigint NOT NULL DEFAULT 1 CHECK (version > 0),
          result_operation_id uuid UNIQUE,
          created_at timestamptz NOT NULL DEFAULT now(),
          updated_at timestamptz NOT NULL DEFAULT now(),
          CONSTRAINT schedule_batch_preview_expiry_chk CHECK (expires_at > created_at),
          CONSTRAINT schedule_batch_preview_result_chk CHECK ((status = 'CONFIRMED') = (result_operation_id IS NOT NULL))
        );
        CREATE INDEX schedule_batch_previews_actor_expiry_idx
          ON public.schedule_batch_previews (actor_user_id, expires_at);
      `, { transaction });
    });
  },
  async down() {
    throw new Error('SCHEDULE_BATCH_PREVIEWS_ROLLBACK_REQUIRES_APPROVED_DATA_PRESERVATION');
  },
};