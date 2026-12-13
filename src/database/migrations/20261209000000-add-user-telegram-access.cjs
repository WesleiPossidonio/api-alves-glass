'use strict'

module.exports = {
  async up(queryInterface, Sequelize) {
    await queryInterface.addColumn('users', 'telegram_access_enabled', {
      type: Sequelize.BOOLEAN,
      allowNull: false,
      defaultValue: false,
    })
  },
  async down() {
    throw new Error('TELEGRAM_ACCESS_ROLLBACK_REQUIRES_APPROVED_DATA_PRESERVATION')
  },
}