import Sequelize from 'sequelize'

import configDataBase from '../config/database.js'
import Client from '../app/models/Client.js'
import User from '../app/models/User.js'
import Order from '../app/models/Order.js'
import OrdersProducts from '../app/models/OrdersProducts.js'
import Budget from '../app/models/Budget.js'
import BudgetPdf from '../app/models/BudgetPdf.js'
import BudgetPdfObject from '../app/models/BudgetPdfObject.js'
import BudgetCommercialManager from '../app/models/BudgetCommercialManager.js'
import BudgetCommercialPermission from '../app/models/BudgetCommercialPermission.js'
import BudgetCommercialPermissionAudit from '../app/models/BudgetCommercialPermissionAudit.js'
import OrderAddress from '../app/models/OrderAddress.js'
import Category from '../app/models/Category.js'
import ProductCategory from '../app/models/ProductCategory.js'
import Product from '../app/models/Product.js'
import StockMovements from '../app/models/StockMovements.js'
import AuthSession from '../app/models/AuthSession.js'
import AuthSessionRefreshToken from '../app/models/AuthSessionRefreshToken.js'
import Sector from '../app/models/Sector.js'
import Warehouse from '../app/models/Warehouse.js'
import UserSector from '../app/models/UserSector.js'
import SectorAuthorizationAudit from '../app/models/SectorAuthorizationAudit.js'
import MaterialCategory from '../app/models/MaterialCategory.js'
import MaterialSubcategory from '../app/models/MaterialSubcategory.js'
import Material from '../app/models/Material.js'
import MaterialBalance from '../app/models/MaterialBalance.js'
import InventoryEvent from '../app/models/InventoryEvent.js'
import InventoryOutbox from '../app/models/InventoryOutbox.js'
import InventoryEventSnapshot from '../app/models/InventoryEventSnapshot.js'
import MovementIdempotency from '../app/models/MovementIdempotency.js'
import PinCredentialAudit from '../app/models/PinCredentialAudit.js'
import PinAttempt from '../app/models/PinAttempt.js'
import QrPublicRateLimit from '../app/models/QrPublicRateLimit.js'
import MinioCleanupJob from '../app/models/MinioCleanupJob.js'
import MinioUploadIntent from '../app/models/MinioUploadIntent.js'

import ServiceOrder from '../app/models/ServiceOrder.js';
import ServiceOrderProduct from '../app/models/ServiceOrderProduct.js';
import ServiceOrderEvent from '../app/models/ServiceOrderEvent.js';
import ServiceOrderOutbox from '../app/models/ServiceOrderOutbox.js';
import ServiceOrderOperationGrant from '../app/models/ServiceOrderOperationGrant.js';
import ServiceOrderGrantEvent from '../app/models/ServiceOrderGrantEvent.js';
import ServiceOrderCounter from '../app/models/ServiceOrderCounter.js';
import ServiceOrderPermission from '../app/models/ServiceOrderPermission.js';
import ServiceOrderAssignment from '../app/models/ServiceOrderAssignment.js';
import ServiceOrderQuality from '../app/models/ServiceOrderQuality.js';
import ServiceOrderCycle from '../app/models/ServiceOrderCycle.js';
import ServiceOrderProjectionCheckpoint from '../app/models/ServiceOrderProjectionCheckpoint.js';
import ServiceOrderResponsibility from '../app/models/ServiceOrderResponsibility.js';
import { scheduleModels, associateScheduleModels } from '../app/models/ScheduleModels.js'

const models = [
  Client,
  User,
  Order,
  OrdersProducts,
  Budget,
  BudgetPdf,
  BudgetPdfObject,
  BudgetCommercialManager,
  BudgetCommercialPermission,
  BudgetCommercialPermissionAudit,
  OrderAddress,
  Category,
  ProductCategory,
  Product,
  StockMovements,
  AuthSession,
  AuthSessionRefreshToken,
  Sector,
  Warehouse,
  UserSector,
  SectorAuthorizationAudit,
  MaterialCategory,
  MaterialSubcategory,
  Material,
  MaterialBalance,
  InventoryEvent,
  InventoryOutbox,
  InventoryEventSnapshot,
  MovementIdempotency,
  PinCredentialAudit,
  PinAttempt,
  QrPublicRateLimit,
  MinioCleanupJob,
  MinioUploadIntent,
  ServiceOrder,
  ServiceOrderProduct,
  ServiceOrderEvent,
  ServiceOrderOutbox,
  ServiceOrderOperationGrant,
  ServiceOrderGrantEvent,
  ServiceOrderCounter,
  ServiceOrderPermission,
  ServiceOrderAssignment,
  ServiceOrderQuality,
  ServiceOrderCycle,
  ServiceOrderProjectionCheckpoint,
  ServiceOrderResponsibility,
  ...scheduleModels,

]

class Database {
  constructor() {
    this.init()
  }

  init () {
    this.connection = new Sequelize(configDataBase)
    models
      .map((model) => model.init(this.connection))
      .map(
        (model) => model.associate && model.associate(this.connection.models)
      )
    associateScheduleModels(this.connection.models)
    this.models = this.connection.models
  }
}

export default new Database()
