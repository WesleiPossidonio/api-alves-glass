import { scheduleCalendarController } from './app/controllers/ScheduleCalendarController.js'
import { scheduleTelegramAccessController } from './app/controllers/ScheduleTelegramAccessController.js'
import { requestTelegramActivation } from './app/controllers/ScheduleTelegramActivationController.js'
import { checkTelegramConversationAccess } from './app/controllers/ScheduleTelegramConversationController.js'
import { createScheduleMachineAuth } from './app/meddleawares/scheduleMachineAuth.js'
import { reconcileGoogleRemoteDelete } from './app/controllers/ScheduleGoogleRemoteDeleteReconciliationController.js'
import { Router } from 'express';
import BudgetController from './app/controllers/BudgetController.js';
import ClientController from './app/controllers/ClientController.js';
import EmailController from './app/controllers/EmailController.js';
import GoogleSessionController from './app/controllers/GoogleSessionController.js';
import OrderController from './app/controllers/OrderController.js';
import OrderProductsController from './app/controllers/OrderProductsController.js';
import SessionClientController from './app/controllers/SessionClientController.js';
import SessionsController from './app/controllers/SessionsController.js';
import SessionLifecycleController from './app/controllers/SessionLifecycleController.js';
import UserController from './app/controllers/UserController.js';
import SectorController from './app/controllers/SectorController.js'
import MaterialCatalogController from './app/controllers/MaterialCatalogController.js'
import PinCredentialController from './app/controllers/PinCredentialController.js'
import QrStockController from './app/controllers/QrStockController.js'
import StockReportController from './app/controllers/StockReportController.js'
import authMiddlewares from './app/meddleawares/auth.js';
import upload from './config/multer.js';
import { createAuthRateLimit } from './app/meddleawares/authRateLimit.js'
import { requireAdmin, requireClient, requireUser } from './app/meddleawares/authorize.js'
import { requireOwner } from './app/meddleawares/ownership.js'

import { createBudgetPdfRouter, createClientBudgetPdfRouter, createBudgetPermissionRouter } from './app/meddleawares/budgetPdfHttp.js';
import ServiceOrderController from './app/controllers/ServiceOrderController.js';
import { scheduleController } from './app/controllers/ScheduleController.js'

const routes = new Router();
const userLoginRateLimit = createAuthRateLimit({ max: 5 })
const clientLoginRateLimit = createAuthRateLimit({ max: 5 })
const googleLoginRateLimit = createAuthRateLimit({ max: 10 })
const refreshRateLimit = createAuthRateLimit({ max: 30 })

routes.post('/session/user', userLoginRateLimit, SessionsController.store);
routes.post('/session/client', clientLoginRateLimit, SessionClientController.store);
routes.post('/google-session', googleLoginRateLimit, GoogleSessionController.store);
routes.post('/session/refresh', refreshRateLimit, SessionLifecycleController.refresh.bind(SessionLifecycleController));
routes.post('/session/logout', SessionLifecycleController.logout.bind(SessionLifecycleController));


routes.post('/sendEmail', EmailController.send);
routes.get('/stock/qr/:token', QrStockController.publicResolve.bind(QrStockController))
routes.get('/stock/qr/:token/withdrawal', QrStockController.resolve.bind(QrStockController))
routes.get('/stock/material-code/:code/withdrawal', QrStockController.manualResolveByCode.bind(QrStockController))
routes.post('/stock/withdrawals', QrStockController.withdraw.bind(QrStockController))
// Machine endpoint is deliberately before cookie-session authentication.
routes.post('/schedule/telegram/machine/activation-requests', createScheduleMachineAuth(), requestTelegramActivation)
routes.post('/schedule/telegram/machine/conversation-access', createScheduleMachineAuth(), checkTelegramConversationAccess)
routes.use('/client/budgets', createClientBudgetPdfRouter());
routes.use('/budgets', createBudgetPdfRouter());
routes.use('/sectors', createBudgetPermissionRouter());
routes.use(authMiddlewares);
routes.get('/schedule/telegram/users/:userId/access', requireAdmin, scheduleTelegramAccessController.get)
routes.get('/schedule/telegram/users/:userId/invitations/status', requireAdmin, scheduleTelegramAccessController.status)
routes.put('/schedule/telegram/users/:userId/access', requireAdmin, scheduleTelegramAccessController.enable)
routes.delete('/schedule/telegram/users/:userId/access', requireAdmin, scheduleTelegramAccessController.revoke)
routes.post('/schedule/telegram/users/:userId/invitations', requireAdmin, scheduleTelegramAccessController.resend)
routes.post('/schedule/google-remote/operations/:operationId/reconcile-delete', requireAdmin, reconcileGoogleRemoteDelete)
routes.get('/schedule/appointments', requireUser, scheduleController.list)
routes.post('/schedule/batches/previews', requireUser, scheduleController.previewBatch)
routes.get('/schedule/batches/:previewId', requireUser, scheduleController.showBatch)
routes.post('/schedule/batches/:previewId/confirm', requireUser, scheduleController.confirmBatch)
routes.get('/schedule/availability', requireUser, scheduleController.availability)
routes.get('/schedule/vehicles', requireUser, scheduleController.vehicles)
routes.post('/schedule/vehicles', requireAdmin, scheduleController.addVehicle)
routes.patch('/schedule/vehicles/:id', requireAdmin, scheduleController.patchVehicle)
routes.patch('/schedule/vehicles/:id/state', requireAdmin, scheduleController.setVehicleState)
routes.post('/schedule/blocks', requireUser, scheduleController.block)
routes.get('/schedule/blocks', requireUser, scheduleController.blocks)
routes.delete('/schedule/blocks/:id', requireAdmin, scheduleController.removeBlock)
routes.post('/schedule/appointments', requireUser, scheduleController.create)
routes.get('/schedule/template', requireAdmin, scheduleCalendarController.template)
routes.get('/schedule/delivery/observability', requireAdmin, scheduleCalendarController.deliveryObservability)
routes.put('/schedule/template', requireAdmin, scheduleCalendarController.updateTemplate)
routes.get('/schedule/appointments/:id/sync', requireUser, scheduleCalendarController.sync)
routes.post('/schedule/appointments/:id/refresh-presentation', requireUser, scheduleCalendarController.refresh)
routes.get('/schedule/appointments/:id', requireUser, scheduleController.show)
routes.patch('/schedule/appointments/:id', requireUser, scheduleController.patch)
routes.post('/schedule/appointments/:id/reschedule', requireUser, scheduleController.reschedule)
routes.post('/schedule/appointments/:id/cancel', requireUser, scheduleController.cancel)
routes.get('/check-auth', (request, response) => response.json({ authenticated: true, userId: request.userId, role: request.userRole, actorType: request.actorType }));
routes.get('/sectors', SectorController.index.bind(SectorController))
routes.get('/sectors/:sectorId/warehouses', SectorController.warehouses.bind(SectorController))
routes.put('/users/:userId/sectors/:sectorId', requireAdmin, SectorController.grant.bind(SectorController))
routes.delete('/users/:userId/sectors/:sectorId', requireAdmin, SectorController.revoke.bind(SectorController))
routes.route('/warehouses/:warehouseId/categories').get(MaterialCatalogController.categories.bind(MaterialCatalogController)).post(MaterialCatalogController.categories.bind(MaterialCatalogController))
routes.route('/categories/:id').patch(MaterialCatalogController.category.bind(MaterialCatalogController))
routes.route('/categories/:categoryId/subcategories').get(MaterialCatalogController.subcategories.bind(MaterialCatalogController)).post(MaterialCatalogController.subcategories.bind(MaterialCatalogController))
routes.route('/subcategories/:id').patch(MaterialCatalogController.subcategory.bind(MaterialCatalogController))
routes.route('/warehouses/:warehouseId/materials').get(MaterialCatalogController.materials.bind(MaterialCatalogController)).post(MaterialCatalogController.materials.bind(MaterialCatalogController))
routes.route('/materials/:id').get(MaterialCatalogController.material.bind(MaterialCatalogController)).patch(MaterialCatalogController.material.bind(MaterialCatalogController))
routes.get('/reports/stock', requireUser, StockReportController.summary.bind(StockReportController))
routes.get('/reports/stock/statement', requireUser, StockReportController.statement.bind(StockReportController))
routes.post('/materials/:materialId/qr-token', requireAdmin, QrStockController.issue.bind(QrStockController))
routes.delete('/materials/:materialId/qr-token', requireAdmin, QrStockController.revoke.bind(QrStockController))
routes.post('/users/:userId/pin', requireAdmin, PinCredentialController.set.bind(PinCredentialController))
routes.put('/users/:userId/pin', requireAdmin, PinCredentialController.set.bind(PinCredentialController))
routes.delete('/users/:userId/pin', requireAdmin, PinCredentialController.revoke.bind(PinCredentialController))
routes.post('/createUser', requireAdmin, UserController.store);
routes.get('/user/all', requireAdmin, UserController.index);
routes.put('/user/:id', requireUser, requireOwner({ roles: ['admin'], resourceType: 'user' }), UserController.update);
routes.post('/budged', requireAdmin, upload.single('file'), BudgetController.store)

routes.post('/client', requireAdmin, ClientController.store);
routes.get('/client/all', requireAdmin, ClientController.index);
routes.get('/client/me', requireClient, ClientController.getclientData);
routes.put('/client/:id', requireAdmin, ClientController.update);

routes.post('/order', requireAdmin, OrderController.store);
routes.get('/order/all', requireAdmin, OrderController.index);
routes.get('/order/me', requireClient, OrderController.show);
routes.patch('/order/:id', requireAdmin, OrderController.update);
routes.patch('/orders/:id/products', requireAdmin, OrderProductsController.update);
routes.post(
  '/service-orders',
  requireUser,
  ServiceOrderController.create.bind(ServiceOrderController),
);
routes.get(
  '/service-orders/client/me',
  requireClient,
  ServiceOrderController.clientOrders.bind(ServiceOrderController),
);
routes.get(
  '/service-orders/:id',
  requireUser,
  ServiceOrderController.show.bind(ServiceOrderController),
);
routes.patch('/service-orders/:id/execution-address', requireUser,
  ServiceOrderController.updateExecutionAddress.bind(ServiceOrderController));
routes.get(
  '/sectors/:sectorId/service-orders/queue',
  requireUser,
  ServiceOrderController.queue.bind(ServiceOrderController),
);
routes.post(
  '/service-orders/assume',
  requireUser,
  ServiceOrderController.assume.bind(ServiceOrderController),
);
routes.post(
  '/service-orders/:id/responsibility/release',
  requireUser,
  ServiceOrderController.releaseResponsibility.bind(ServiceOrderController),
);
routes.post(
  '/service-orders/:id/cancel',
  requireUser,
  ServiceOrderController.cancel.bind(ServiceOrderController),
);
routes.post(
  '/service-orders/:id/priority',
  requireUser,
  ServiceOrderController.setPriority.bind(ServiceOrderController),
);
routes.patch(
  '/service-orders/:id/products/:productId',
  requireUser,
  ServiceOrderController.correctProduct.bind(ServiceOrderController),
);
routes.post(
  '/service-orders/:id/production/confirm-closure',
  requireUser,
  ServiceOrderController.closeProduction.bind(ServiceOrderController),
);
routes.post(
  '/service-orders/:id/confirm-completion',
  requireUser,
  ServiceOrderController.complete.bind(ServiceOrderController),
);
routes.post(
  '/service-orders/:id/status',
  requireUser,
  ServiceOrderController.transitionStatus.bind(ServiceOrderController),
);
routes.post(
  '/service-orders/:id/quality',
  requireUser,
  ServiceOrderController.reportQuality.bind(ServiceOrderController),
);
routes.get(
  '/sectors/:sectorId/service-order-quality/pending',
  requireUser,
  ServiceOrderController.pendingQuality.bind(ServiceOrderController),
);
routes.get(
  '/sectors/:sectorId/service-order-quality/queue',
  requireUser,
  ServiceOrderController.qualityQueue.bind(ServiceOrderController),
);
routes.post(
  '/service-order-quality/:qualityId/decision',
  requireUser,
  ServiceOrderController.decideQuality.bind(ServiceOrderController),
);
routes.post(
  '/service-order-quality/:qualityId/inspections',
  requireUser,
  ServiceOrderController.inspectQuality.bind(ServiceOrderController),
);
routes.put(
  '/service-order-permissions',
  requireUser,
  ServiceOrderController.configurePermission.bind(ServiceOrderController),
);
routes.delete(
  '/service-order-permissions/:grantId',
  requireAdmin,
  ServiceOrderController.revokePermission.bind(ServiceOrderController),
);
export default routes;
