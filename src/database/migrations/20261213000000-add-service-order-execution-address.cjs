'use strict';

module.exports = {
  async up(queryInterface, Sequelize) {
    await queryInterface.sequelize.transaction(async transaction => {
      const [rows] = await queryInterface.sequelize.query(
        `SELECT 1 FROM public."SequelizeMeta" WHERE name='20261126000000-add-service-order-informational-priority.cjs'`,
        { transaction });
      if (rows.length !== 1) throw new Error('SERVICE_ORDER_EXECUTION_ADDRESS_PRIOR_MIGRATIONS_REQUIRED');
      await queryInterface.addColumn({ tableName: 'service_orders', schema: 'public' }, 'execution_address',
        { type: Sequelize.JSONB, allowNull: true }, { transaction });
      await queryInterface.addColumn({ tableName: 'service_orders', schema: 'public' }, 'execution_address_revision',
        { type: Sequelize.INTEGER, allowNull: false, defaultValue: 0 }, { transaction });
      await queryInterface.sequelize.query(`ALTER TABLE public.service_orders
        ADD CONSTRAINT service_orders_execution_address_revision_ck CHECK (
          (execution_address IS NULL AND execution_address_revision=0) OR
          (execution_address IS NOT NULL AND execution_address_revision>0
            AND jsonb_typeof(execution_address)='object'
            AND execution_address ?& array['cep','rua','number_house','bairro','cidade','uf']
            AND jsonb_typeof(execution_address->'cep')='string'
            AND jsonb_typeof(execution_address->'rua')='string'
            AND jsonb_typeof(execution_address->'number_house')='string'
            AND jsonb_typeof(execution_address->'bairro')='string'
            AND jsonb_typeof(execution_address->'cidade')='string'
            AND jsonb_typeof(execution_address->'uf')='string'
            AND execution_address->>'cep' ~ '^[0-9]{5}-?[0-9]{3}$'
            AND length(trim(execution_address->>'rua')) BETWEEN 1 AND 255
            AND length(trim(execution_address->>'number_house')) BETWEEN 1 AND 255
            AND length(trim(execution_address->>'bairro')) BETWEEN 1 AND 255
            AND length(trim(execution_address->>'cidade')) BETWEEN 1 AND 255
            AND execution_address->>'uf' ~ '^[A-Z]{2}$'))`, { transaction });
    });
  },
  async down() { throw new Error('Forward-only service order execution address; preserve history'); },
};