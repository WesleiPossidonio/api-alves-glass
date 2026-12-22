import test from 'node:test';
import assert from 'node:assert/strict';
import { budgetPdfAvailability } from '../../../src/app/meddleawares/budgetPdfAvailability.js';

function response() {
  return {
    statusCode: null,
    body: null,
    status(code) { this.statusCode = code; return this; },
    json(body) { this.body = body; return this; },
  };
}

test('PDF lifecycle is blocked by default and does not reach the controller', () => {
  const res = response();
  let reached = false;
  budgetPdfAvailability({ env: {} })({}, res, () => { reached = true; });
  assert.equal(reached, false);
  assert.equal(res.statusCode, 503);
  assert.equal(res.body.error.code, 'budgetPdfLifecycleUnavailable');
  assert.match(res.body.error.requestId, /^[0-9a-f-]{36}$/);
});

test('PDF lifecycle can only be enabled explicitly for an approved environment', () => {
  const res = response();
  let reached = false;
  budgetPdfAvailability({ env: { BUDGETS_PDF_ENABLED: 'yes' } })({}, res, () => { reached = true; });
  assert.equal(reached, true);
  assert.equal(res.statusCode, null);
});