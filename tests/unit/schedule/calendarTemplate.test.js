import test from 'node:test'
import assert from 'node:assert/strict'
import { renderPresentation, validateTemplate } from '../../../src/app/services/ScheduleCalendarTemplateService.js'

test('template grammar rejects unknown placeholders, incomplete titles and invalid colors', () => {
  const value = { name: 'Agenda', titleFormat: '{serviceType} {clientName}',
    descriptionFormat: '{address}\n{participants}',
    colors: { VISIT: '1', INSTALLATION: '2', MAINTENANCE: '3' } }
  assert.deepEqual(validateTemplate(value), value)
  assert.throws(() => validateTemplate({ ...value, titleFormat: '{unknown}' }))
  assert.throws(() => validateTemplate({ ...value, descriptionFormat: '{address} {oops}' }))
  assert.throws(() => validateTemplate({ ...value, colors: { ...value.colors, VISIT: '99' } }))
})

test('renderer omits absent optional lines and selects color by type', () => {
  const template = { name: 'Agenda', title_format: '{serviceType} {clientName}',
    description_format: '{address}\n{participants}\n{vehicle}',
    color_ids: { VISIT: '1', INSTALLATION: '2', MAINTENANCE: '3' } }
  for (const type of Object.keys(template.color_ids)) {
    assert.deepEqual(renderPresentation(template, { type, serviceType: type, clientName: 'Cliente', address: 'Rua',
      participants: 'Ana', vehicle: '' }), { title: `${type} Cliente`, description: 'Rua\nAna', colorId: template.color_ids[type] })
  }
})

test('required fields cannot be removed or rendered empty; optional labels disappear entirely', () => {
  const input = { name: 'Agenda', titleFormat: '{serviceType}: {clientName}',
    descriptionFormat: 'Endereço: {address}\nEquipe: {participants}\nVeículo: {vehicle}\nNotas: {notes}',
    colors: { VISIT: '1', INSTALLATION: '2', MAINTENANCE: '3' } }
  assert.throws(() => validateTemplate({ ...input, descriptionFormat: 'Endereço: {address}' }),
    error => error.code === 'invalidInput')
  assert.throws(() => validateTemplate({ ...input, descriptionFormat: '{address} ({vehicle})\n{participants}' }),
    error => error.code === 'invalidInput')
  assert.throws(() => validateTemplate({ ...input, titleFormat: '{serviceType} {clientName} {notes}' }),
    error => error.code === 'invalidInput')
  assert.throws(() => renderPresentation(null, { type: 'VISIT' }),
    error => error.code === 'PRESENTATION_INVALID')
  const template = { name: input.name, title_format: input.titleFormat, description_format: input.descriptionFormat,
    color_ids: input.colors }
  for (const type of ['VISIT', 'MAINTENANCE']) {
    assert.deepEqual(renderPresentation(template, { type, serviceType: type,
      clientName: 'Cliente', address: 'Rua', participants: 'Ana', vehicle: '', notes: '' }),
    { title: `${type}: Cliente`, description: 'Endereço: Rua\nEquipe: Ana', colorId: input.colors[type] })
  }
  for (const field of ['serviceType', 'clientName', 'address', 'participants']) {
    assert.throws(() => renderPresentation(template, { type: 'VISIT', serviceType: 'Visita',
      clientName: 'Cliente', address: 'Rua', participants: 'Ana', [field]: ' ' }),
    error => error.code === 'PRESENTATION_INVALID')
  }
})