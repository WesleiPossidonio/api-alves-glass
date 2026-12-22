import { randomUUID } from 'node:crypto';

// Feature 005 cleanup is not part of the first homologation GO. Keep every
// HTTP entry point that can create, publish, download, replace or delete a PDF
// fail-closed until an operator explicitly enables the complete lifecycle.
export function budgetPdfAvailability({ env = process.env } = {}) {
  return (_request, response, next) => {
    if (env.BUDGETS_PDF_ENABLED === 'yes') return next();
    const requestId = randomUUID();
    return response.status(503).json({
      error: {
        code: 'budgetPdfLifecycleUnavailable',
        message: 'budgetPdfLifecycleUnavailable',
        requestId,
      },
    });
  };
}

export default budgetPdfAvailability();