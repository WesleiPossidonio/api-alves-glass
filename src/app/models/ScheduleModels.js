import Sequelize, { Model } from 'sequelize'

function scheduleModel(name, tableName, attributes, timestamps = false) {
  return class extends Model {
    static init(sequelize) {
      // Sequelize annotates attribute objects in place; each Model needs its own copies.
      const ownAttributes = Object.fromEntries(Object.entries(attributes).map(([key, value]) =>
        [key, value && typeof value === 'object' ? { ...value } : value]))
      super.init(ownAttributes, { sequelize, modelName: name, tableName, underscored: true, timestamps })
      return this
    }
  }
}

const id = { type: Sequelize.UUID, primaryKey: true, defaultValue: Sequelize.UUIDV4 }
const uuid = { type: Sequelize.UUID, allowNull: false }
const time = { type: Sequelize.DATE, allowNull: false, defaultValue: Sequelize.NOW }
const text = { type: Sequelize.STRING, allowNull: false }

export const Appointment = scheduleModel('Appointment', 'appointments', {
  id, sector_id: uuid, client_id: uuid, service_order_id: Sequelize.UUID,
  type: text, status: text, starts_at: time, ends_at: time,
  address_snapshot: { type: Sequelize.JSONB, allowNull: false }, address_source: text,
  creator_user_id: uuid, version: Sequelize.BIGINT, cancelled_at: Sequelize.DATE,
  created_at: time, updated_at: time,
})
export const AppointmentParticipant = scheduleModel('AppointmentParticipant', 'appointment_participants', {
  id, appointment_id: uuid, user_id: uuid, assigned_at: time, removed_at: Sequelize.DATE,
})
export const AppointmentVehicle = scheduleModel('AppointmentVehicle', 'appointment_vehicles', {
  id, appointment_id: uuid, vehicle_id: uuid, assigned_at: time, removed_at: Sequelize.DATE,
})
export const ScheduleVehicle = scheduleModel('ScheduleVehicle', 'schedule_vehicles', {
  id, identifier: text, operational_state: text, revision: Sequelize.BIGINT,
  created_at: time, updated_at: time,
})
export const ScheduleResourceGuard = scheduleModel('ScheduleResourceGuard', 'schedule_resource_guards', {
  resource_kind: { ...text, primaryKey: true }, resource_id: { ...uuid, primaryKey: true },
  user_id: Sequelize.UUID, vehicle_id: Sequelize.UUID,
})
export const ScheduleReservation = scheduleModel('ScheduleReservation', 'schedule_reservations', {
  id, appointment_id: uuid, resource_kind: text, resource_id: uuid,
  starts_at: time, ends_at: time, state: text, released_at: Sequelize.DATE,
  version: Sequelize.BIGINT, created_at: time,
})
export const ScheduleAvailabilityBlock = scheduleModel('ScheduleAvailabilityBlock', 'schedule_availability_blocks', {
  id, resource_kind: text, resource_id: uuid, starts_at: time, ends_at: time,
  reason: text, status: text, actor_user_id: uuid, version: Sequelize.BIGINT,
  created_at: time, updated_at: time,
})
export const ScheduleAudit = scheduleModel('ScheduleAudit', 'schedule_audits', {
  id, appointment_id: Sequelize.UUID, actor_user_id: uuid, action: text,
  metadata: { type: Sequelize.JSONB, allowNull: false }, occurred_at: time,
})
export const ScheduleCommand = scheduleModel('ScheduleCommand', 'schedule_commands', {
  id, actor_user_id: uuid, channel: text, scope: text, idempotency_key: text,
  request_hash: text, http_status: Sequelize.INTEGER, response_body: Sequelize.JSONB,
  created_at: time,
})
export const ScheduleBatchPreview = scheduleModel('ScheduleBatchPreview', 'schedule_batch_previews', {
  id, actor_user_id: uuid, payload: { type: Sequelize.JSONB, allowNull: false },
  payload_hash: text, expires_at: time, status: text, version: Sequelize.BIGINT,
  result_operation_id: Sequelize.UUID, created_at: time, updated_at: time,
})
export const CalendarTemplate = scheduleModel('CalendarTemplate', 'schedule_calendar_templates', {
  id, company_scope: text, name: text, title_format: text, description_format: text,
  color_ids: { type: Sequelize.JSONB, allowNull: false }, active: Sequelize.BOOLEAN,
  version: Sequelize.BIGINT, updated_by: Sequelize.UUID, updated_at: time,
})
export const CalendarLink = scheduleModel('CalendarLink', 'schedule_calendar_links', {
  appointment_id: { ...uuid, primaryKey: true }, sector_id: uuid, calendar_id: text,
  google_event_id: text, provider: { ...text, defaultValue: 'LOCAL' }, sync_state: text, last_confirmed_operation_id: Sequelize.UUID,
  last_error_code: Sequelize.TEXT,
})
export const CalendarOperation = scheduleModel('CalendarOperation', 'schedule_calendar_operations', {
  id, appointment_id: uuid, provider: { ...text, defaultValue: 'LOCAL' }, appointment_version: Sequelize.BIGINT, action: text,
  template_version: Sequelize.BIGINT, rendered_payload: { type: Sequelize.JSONB, allowNull: false },
  actor_user_id: uuid, state: text, attempts: Sequelize.INTEGER, last_error_code: Sequelize.TEXT,
  delivery_mode: text,
  suspended_at: Sequelize.DATE, suspension_reason: Sequelize.TEXT, suspension_decision_id: Sequelize.UUID,
  created_at: time,
})
export const ScheduleOutbox = scheduleModel('ScheduleOutbox', 'schedule_outbox', {
  message_event_id: { ...uuid, primaryKey: true }, operation_id: uuid, provider: { ...text, defaultValue: 'LOCAL' }, status: text,
  attempts: Sequelize.INTEGER, available_at: time, locked_until: Sequelize.DATE,
  delivery_mode: text,
  locked_by: Sequelize.UUID, last_error: Sequelize.TEXT, created_at: time,
})
export const ScheduleDeliveryReceipt = scheduleModel('ScheduleDeliveryReceipt', 'schedule_delivery_receipts', {
  consumer: { ...text, primaryKey: true }, message_event_id: { ...uuid, primaryKey: true },
  operation_id: uuid, provider: { ...text, defaultValue: 'LOCAL' }, attempt_id: uuid, outcome: text, received_at: time,
})
export const ScheduleSectorCalendarMapping = scheduleModel('ScheduleSectorCalendarMapping', 'schedule_sector_calendar_mappings', {
  sector_id: { ...uuid, primaryKey: true }, calendar_id: text, state: text,
  version: Sequelize.BIGINT, updated_by: uuid, updated_at: time,
})
export const ScheduleGoogleRemoteAttempt = scheduleModel('ScheduleGoogleRemoteAttempt', 'schedule_google_remote_attempts', {
  id, operation_id: uuid, message_event_id: uuid, mapping_version: Sequelize.BIGINT,
  calendar_id: text, event_id: text, state: text, reason: Sequelize.TEXT,
  created_at: time, updated_at: time,
})

export const scheduleModels = [Appointment, AppointmentParticipant, AppointmentVehicle,
  ScheduleVehicle, ScheduleResourceGuard, ScheduleReservation, ScheduleAvailabilityBlock,
  ScheduleAudit, ScheduleCommand, ScheduleBatchPreview, CalendarTemplate, CalendarLink,
  CalendarOperation, ScheduleOutbox, ScheduleDeliveryReceipt, ScheduleSectorCalendarMapping, ScheduleGoogleRemoteAttempt]

export function associateScheduleModels(models) {
  Appointment.belongsTo(models.Sector, { foreignKey: 'sector_id', as: 'sector' })
  Appointment.belongsTo(models.Client, { foreignKey: 'client_id', as: 'client' })
  Appointment.belongsTo(models.ServiceOrder, { foreignKey: 'service_order_id', as: 'serviceOrder' })
  Appointment.belongsTo(models.User, { foreignKey: 'creator_user_id', as: 'creator' })
  Appointment.hasMany(AppointmentParticipant, { foreignKey: 'appointment_id', as: 'participants' })
  Appointment.hasMany(AppointmentVehicle, { foreignKey: 'appointment_id', as: 'vehicles' })
  Appointment.hasMany(ScheduleReservation, { foreignKey: 'appointment_id', as: 'reservations' })
  AppointmentParticipant.belongsTo(Appointment, { foreignKey: 'appointment_id', as: 'appointment' })
  AppointmentParticipant.belongsTo(models.User, { foreignKey: 'user_id', as: 'user' })
  AppointmentVehicle.belongsTo(Appointment, { foreignKey: 'appointment_id', as: 'appointment' })
  AppointmentVehicle.belongsTo(ScheduleVehicle, { foreignKey: 'vehicle_id', as: 'vehicle' })
  ScheduleResourceGuard.belongsTo(models.User, { foreignKey: 'user_id', as: 'user' })
  ScheduleResourceGuard.belongsTo(ScheduleVehicle, { foreignKey: 'vehicle_id', as: 'vehicle' })
  ScheduleReservation.belongsTo(Appointment, { foreignKey: 'appointment_id', as: 'appointment' })
  ScheduleAvailabilityBlock.belongsTo(models.User, { foreignKey: 'actor_user_id', as: 'actor' })
  ScheduleAudit.belongsTo(Appointment, { foreignKey: 'appointment_id', as: 'appointment' })
  ScheduleAudit.belongsTo(models.User, { foreignKey: 'actor_user_id', as: 'actor' })
  ScheduleCommand.belongsTo(models.User, { foreignKey: 'actor_user_id', as: 'actor' })
  ScheduleBatchPreview.belongsTo(models.User, { foreignKey: 'actor_user_id', as: 'actor' })
  CalendarTemplate.belongsTo(models.User, { foreignKey: 'updated_by', as: 'editor' })
  CalendarLink.belongsTo(Appointment, { foreignKey: 'appointment_id', as: 'appointment' })
  CalendarLink.belongsTo(models.Sector, { foreignKey: 'sector_id', as: 'sector' })
  CalendarOperation.belongsTo(models.User, { foreignKey: 'actor_user_id', as: 'actor' })
  ScheduleSectorCalendarMapping.belongsTo(models.Sector, { foreignKey: 'sector_id', as: 'sector' })
  ScheduleSectorCalendarMapping.belongsTo(models.User, { foreignKey: 'updated_by', as: 'editor' })
}