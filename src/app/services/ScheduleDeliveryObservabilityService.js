import { QueryTypes } from 'sequelize'
import Database from '../../database/index.js'

const source = `FROM schedule_calendar_operations op
  JOIN schedule_outbox o ON o.operation_id=op.id
  JOIN schedule_calendar_links l ON l.appointment_id=op.appointment_id
  LEFT JOIN schedule_delivery_receipts r ON r.message_event_id=o.message_event_id AND r.operation_id=op.id
  LEFT JOIN schedule_google_remote_attempts a ON a.operation_id=op.id
  WHERE (:appointmentId IS NULL OR op.appointment_id=:appointmentId)`

const safeCode = value => typeof value === 'string' && /^[A-Z][A-Z0-9_]{0,63}$/.test(value)
  ? value : null

export async function scheduleDeliveryObservability(appointmentId = null) {
  const replacements = { appointmentId }
  const [summary] = await Database.connection.query(`SELECT
    count(*) FILTER (WHERE r.message_event_id IS NULL AND op.state IN ('PENDING','IN_FLIGHT','UNCERTAIN'))::int AS "pendingOperations",
    coalesce(max(extract(epoch FROM (now()-op.created_at))) FILTER
      (WHERE r.message_event_id IS NULL AND op.state IN ('PENDING','IN_FLIGHT','UNCERTAIN')),0)::bigint AS "oldestPendingAgeSeconds",
    coalesce(sum(o.attempts),0)::bigint AS "publicationAttempts",
    coalesce(sum(op.attempts),0)::bigint AS "consumerFailures",
    count(*) FILTER (WHERE o.status='LEASED' AND o.locked_until < now() AND r.message_event_id IS NULL)::int AS "expiredLeases",
    count(*) FILTER (WHERE r.message_event_id IS NULL AND o.last_error IS NOT NULL
      AND (o.attempts >= 3 OR op.attempts >= 3 OR op.state='REPAIR_NEEDED' OR o.status='REPAIR_NEEDED'))::int AS "persistentFailures",
    count(*) FILTER (WHERE op.state='REPAIR_NEEDED' OR o.status='REPAIR_NEEDED')::int AS "repairNeeded",
    count(*) FILTER (WHERE l.sync_state='ERROR' OR l.last_error_code IS NOT NULL)::int AS "divergences",
    count(*) FILTER (WHERE o.status='PUBLISHED')::int AS "brokerPublished",
    count(*) FILTER (WHERE r.message_event_id IS NOT NULL)::int AS "receipted"
    ${source}`, { replacements, type: QueryTypes.SELECT })
  const rows = await Database.connection.query(`SELECT op.appointment_id AS "appointmentId", op.id AS "operationId",
    op.appointment_version AS "appointmentVersion", op.provider, op.delivery_mode AS "deliveryMode",
    op.state AS "operationState", op.attempts AS "consumerFailures", op.last_error_code AS "operationError",
    o.message_event_id AS "messageEventId", o.status AS "outboxStatus", o.attempts AS "publicationAttempts",
    o.last_error AS "outboxError", o.available_at AS "availableAt", o.locked_until AS "lockedUntil",
    l.sync_state AS "syncState", l.last_error_code AS "syncError",
    a.id AS "remoteAttemptId", a.state AS "remoteAttemptState", a.reason AS "remoteAttemptError",
    r.consumer, r.attempt_id AS "receiptAttemptId", r.outcome AS "receiptOutcome",
    r.received_at AS "receivedAt", op.created_at AS "createdAt"
    ${source} ORDER BY op.created_at DESC, op.id DESC LIMIT 50`,
  { replacements, type: QueryTypes.SELECT })
  return { summary: {
    ...summary, oldestPendingAgeSeconds: Number(summary.oldestPendingAgeSeconds),
    publicationAttempts: Number(summary.publicationAttempts), consumerFailures: Number(summary.consumerFailures),
  }, operations: rows.map(row => ({ ...row, appointmentVersion: Number(row.appointmentVersion),
    operationError: safeCode(row.operationError), outboxError: safeCode(row.outboxError),
    syncError: safeCode(row.syncError), remoteAttemptError: safeCode(row.remoteAttemptError),
    delivery: row.receivedAt ? 'RECEIPTED' : row.operationState === 'REPAIR_NEEDED' || row.outboxStatus === 'REPAIR_NEEDED'
      ? 'INTERVENTION_REQUIRED' : row.operationState === 'UNCERTAIN' || row.outboxError || row.operationError
        ? 'RECOVERABLE_FAILURE' : row.outboxStatus === 'PUBLISHED' ? 'BROKER_PUBLISHED' : 'AWAITING_PUBLICATION',
  })) }
}