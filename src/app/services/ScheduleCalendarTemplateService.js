import { scheduleRepository as repo, scheduleFail as fail, scheduleCommand } from './AppointmentService.js'
import Database from '../../database/index.js'

const m = Database.models
const allowed = new Set(['serviceType', 'clientName', 'address', 'participants', 'vehicle', 'notes'])
const types = ['VISIT', 'INSTALLATION', 'MAINTENANCE']
const defaults = { name: 'Agenda', titleFormat: '{serviceType} — {clientName}',
  descriptionFormat: '{address}\n{participants}\n{vehicle}',
  colors: { VISIT: '1', INSTALLATION: '2', MAINTENANCE: '3' } }

export function validateTemplate(input) {
  if (!input || Object.keys(input).sort().join(',') !== 'colors,descriptionFormat,name,titleFormat' ||
    typeof input.name !== 'string' || !input.name.trim() || input.name.length > 100 ||
    typeof input.titleFormat !== 'string' || typeof input.descriptionFormat !== 'string' ||
    !input.titleFormat.trim() || !input.descriptionFormat.trim() ||
    !input.colors || Object.keys(input.colors).sort().join(',') !== types.sort().join(',') ||
    types.some(t => !/^(?:[1-9]|10|11)$/.test(String(input.colors[t])))) fail('invalidInput', 400)
  for (const format of [input.titleFormat, input.descriptionFormat]) {
    if (format.length > 2000 || [...format.matchAll(/\{([^{}]*)\}/g)].some(([, key]) => !allowed.has(key)) ||
      /[{}]/.test(format.replace(/\{[^{}]*\}/g, ''))) fail('invalidInput', 400)
  }
  if (!input.titleFormat.includes('{serviceType}') || !input.titleFormat.includes('{clientName}') ||
    !input.descriptionFormat.includes('{address}') || !input.descriptionFormat.includes('{participants}')) fail('invalidInput', 400)
  // Optional fields must occupy their own line, otherwise hiding them removes required content.
  if ([input.titleFormat, input.descriptionFormat].some(format => format.split('\n').some(line => {
    const keys = [...line.matchAll(/\{(\w+)\}/g)].map(([, key]) => key)
    return keys.some(key => ['vehicle', 'notes'].includes(key)) &&
      keys.some(key => ['serviceType', 'clientName', 'address', 'participants'].includes(key))
  }))) fail('invalidInput', 400)
  return input
}

export function renderPresentation(template, fields) {
  // Stored rows may predate the current grammar: validate them again at capture time.
  try { validateTemplate({ name: template?.name, titleFormat: template?.title_format,
    descriptionFormat: template?.description_format, colors: template?.color_ids }) }
  catch { throw Object.assign(new Error('PRESENTATION_INVALID'), { code: 'PRESENTATION_INVALID' }) }
  if (!template || !template.title_format || !template.description_format ||
    !template.title_format.includes('{serviceType}') || !template.title_format.includes('{clientName}') ||
    !template.description_format.includes('{address}') || !template.description_format.includes('{participants}') ||
    !['serviceType', 'clientName', 'address', 'participants'].every(key =>
      typeof fields[key] === 'string' && fields[key].trim()) ||
    !/^(?:[1-9]|10|11)$/.test(String(template.color_ids?.[fields.type]))) {
    throw Object.assign(new Error('PRESENTATION_INVALID'), { code: 'PRESENTATION_INVALID' })
  }
  const render = format => format.split('\n').filter(line => {
    const keys = [...line.matchAll(/\{(\w+)\}/g)].map(([, key]) => key)
    return keys.every(key => typeof fields[key] === 'string' && fields[key].trim())
  }).map(line => line.replace(/\{(\w+)\}/g,
    (_, key) => fields[key].trim())).map(line => line.trim().replace(/\s{2,}/g, ' '))
    .filter(Boolean).join('\n')
  return { title: render(template.title_format), description: render(template.description_format),
    colorId: template.color_ids[fields.type] }
}

export async function activeTemplate(transaction) {
  return m.CalendarTemplate.findOne({ where: { company_scope: 'CURRENT', active: true }, transaction })
}

async function admin(actorId, transaction) {
  const [actor] = await repo.lockUsers([actorId], transaction)
  if (actor?.role !== 'admin' || actor.status_users !== 'active') fail('forbidden', 403)
}

export const scheduleCalendarTemplateService = {
  async get(actorId) {
    return repo.transaction(async transaction => {
      await admin(actorId, transaction)
      const row = await activeTemplate(transaction)
      return row ? { id: row.id, name: row.name, titleFormat: row.title_format,
        descriptionFormat: row.description_format, colors: row.color_ids, version: Number(row.version), updatedAt: row.updated_at } : null
    })
  },
  async put(actorId, version, key, input) {
    validateTemplate(input)
    if (!version) fail('versionRequired', 428)
    return scheduleCommand(actorId, 'schedule:template', key, { version, input }, async transaction => {
      await admin(actorId, transaction)
      await Database.connection.query('SELECT pg_advisory_xact_lock(hashtextextended(:scope,0))', {
        replacements: { scope: 'schedule:template:CURRENT' }, transaction })
      const row = await activeTemplate(transaction)
      const expected = row ? `"schedule-template-${row.id}-${row.version}"` : '"schedule-template-new-0"'
      if (version !== expected) fail('versionMismatch', 412)
      const values = { name: input.name.trim(), title_format: input.titleFormat,
        description_format: input.descriptionFormat, color_ids: input.colors, updated_by: actorId, updated_at: new Date() }
      const updated = row ? await row.update({ ...values, version: Number(row.version) + 1 }, { transaction })
        : await m.CalendarTemplate.create({ ...values, company_scope: 'CURRENT', active: true, version: 1 }, { transaction })
      await repo.auditBatch(actorId, 'CALENDAR_TEMPLATE_UPDATED', { templateId: updated.id, version: Number(updated.version) }, transaction)
      return { status: 200, body: { id: updated.id, version: Number(updated.version), updatedAt: updated.updated_at } }
    }, transaction => admin(actorId, transaction))
  },
  defaults,
}