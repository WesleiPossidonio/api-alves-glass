import test from 'node:test'
import assert from 'node:assert/strict'
import { validateExecutionAddress } from '../../../src/app/services/serviceOrderDomain.js'

test('execution address requires six structured fields and never derives from free text', () => {
  const address = { cep: '12345-678', rua: 'Rua A', number_house: '42', bairro: 'Centro', cidade: 'São Paulo', uf: 'SP' }
  assert.deepEqual(validateExecutionAddress(address), address)
  assert.deepEqual(validateExecutionAddress({ ...address, complemento: 'Sala 3' }), { ...address, complemento: 'Sala 3' })
  for (const field of Object.keys(address)) {
    assert.throws(() => validateExecutionAddress({ ...address, [field]: ' ' }), { code: 'executionAddressInvalid' })
  }
  for (const value of [null, {}, 'Rua A', { ...address, uf: 'SP', notes: 'anything' }, { ...address, cep: '123' }]) {
    assert.throws(() => validateExecutionAddress(value), { code: 'executionAddressInvalid' })
  }
})