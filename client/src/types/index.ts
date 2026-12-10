export type UserAccountType = 'INTERNAL' | 'EXTERNAL';

export type EmployeeStatus = 'DRAFT' | 'ACTIVE' | 'INACTIVE' | 'ON_LEAVE' | 'SUSPENDED' | 'TERMINATED' | 'ARCHIVED';

export interface UserEmployeeLink {
  id: number;
  employeeCode?: string | null;
  employeeNumber?: string | null;
  status: EmployeeStatus;
}

export interface User {
  id: number;
  name: string;
  email: string;
  username: string;
  role: {
    id: number;
    name: string;
  };
  roles?: {
    id: number;
    name: string;
  }[];
  userRoles?: {
    role: {
      id: number;
      name: string;
    };
  }[];
  /** Effective grants across the primary and secondary roles. */
  permissions?: string[];
  companyId: number;
  /** Effective company timezone supplied by the authenticated session. */
  timezone?: string;
  company?: Company;
  branchId: number | null;
  branch?: {
    id: number;
    name: string;
  };
  allowedBranches?: {
    branch: { id: number; name: string; code?: string };
  }[];
  status: string;
  /** Historical users may omit this until the HR backfill is deployed. */
  accountType?: UserAccountType;
  employeeId?: number | null;
  employee?: UserEmployeeLink | null;
  color?: string | null;
  nif?: string;
  address?: string;
  phone?: string;
  createdAt?: string;
  /** Users list only: the account has a tablet PIN (never the PIN or its hash). */
  hasPin?: boolean;
  /** Users list only: the PIN was assigned by an admin and must be replaced on the tablet. */
  pinMustChange?: boolean;
  /** Pending temporary PIN assigned more than 48 h ago: it no longer opens a tablet. */
  pinTemporaryExpired?: boolean;
}

export interface LoginResponse {
  success: boolean;
  data: {
    token: string;
    user: User;
    requires2FA?: boolean;
    mustChangePassword?: boolean;
    passwordExpired?: boolean;
    sessionTimeoutMinutes?: number;
  };
}

export interface TableGroupSummary {
  id: number;
  primaryTableId: number;
  memberTableIds: number[];
  status: 'ACTIVE' | 'CLOSED';
  createdAt: string;
  primaryTable: { id: number; number: string };
}

export interface ActiveTableConsolidation {
  id: number;
  branchId: number;
  primaryOrderId: number;
  destinationTableId: number;
  status: 'ACTIVE';
  version: number;
  reason?: string | null;
  createdAt: string;
  affectedOrderIds: number[];
  originalTableIds: number[];
}

export interface LegacyTableConsolidationReview {
  id: number;
  revision: number;
  evidenceHash: string;
  classification: string;
  outcome: string;
  note: string;
  resolutionKey: string;
  reviewedById: number;
  reviewedAt: string;
  evidenceChangedAfterReview: boolean;
}

export interface LegacyTableConsolidationCandidate {
  candidateKey: string;
  evidenceHash: string;
  classification: 'NOT_REVERSIBLE' | 'AMBIGUOUS';
  reversible: false;
  branchId: number | null;
  primaryOrderId: number | null;
  absorbedOrderIds: number[];
  auditLogId: number | null;
  reasons: string[];
  reviewHistoryCount: number;
  currentEvidenceReviewed: boolean;
  review: LegacyTableConsolidationReview | null;
}

export interface LegacyTableConsolidationInventory {
  summary: {
    reversible: 0;
    notReversible: number;
    ambiguous: number;
    reviewed: number;
    evidenceChangedAfterReview: number;
  };
  candidates: LegacyTableConsolidationCandidate[];
}

export interface Table {
  id: number;
  number: string;
  capacity: number;
  status: 'AVAILABLE' | 'OCCUPIED' | 'RESERVED' | 'OUT_OF_SERVICE';
  location?: string;
  floorAreaId?: number | null;
  activeTableGroupId?: number | null;
  activeTableGroup?: TableGroupSummary | null;
  activeOrderCount?: number;
  mapX?: number;
  mapY?: number;
  mapWidth?: number;
  mapHeight?: number;
  mapRotation?: number;
  mapVersion?: number;
  mapShape?: 'RECTANGLE' | 'SQUARE' | 'ROUND';
  layoutUpdatedAt?: string;
  operationalState?: 'AVAILABLE' | 'RESERVED' | 'DISABLED' | 'OPEN_ORDER' | 'WAITING_KITCHEN'
    | 'PREPARING' | 'PARTIALLY_READY' | 'READY' | 'INVOICED' | 'PARTIAL_PAYMENT' | 'PAID' | 'ATTENTION' | 'JOINED';
  branchId: number;
  branch?: {
    id: number;
    name: string;
    code?: string;
  };
}

export type FloorAreaKind = 'DINING' | 'TERRACE' | 'BAR' | 'PRIVATE' | 'TAKEAWAY' | 'OTHER';
export type FloorAreaShape = 'RECTANGLE' | 'ROUNDED' | 'OVAL' | 'L_SHAPE';

export interface FloorArea {
  id: number;
  floorPlanId: number;
  branchId: number;
  name: string;
  kind: FloorAreaKind;
  mapX: number;
  mapY: number;
  mapWidth: number;
  mapHeight: number;
  mapRotation: number;
  mapShape: FloorAreaShape;
  color?: string | null;
  mapVersion: number;
}

export interface TableFloorPlan {
  id: number | null;
  branchId: number;
  canvasWidth: number;
  canvasHeight: number;
  version: number;
  areas: FloorArea[];
  tables: Table[];
}

export interface ModifierOption {
  id: number;
  name: string;
  price: number;
  active?: boolean;
}

export interface ModifierGroupWithModifiers {
  id: number;
  name: string;
  description?: string | null;
  minSelect: number;
  maxSelect: number | null;
  modifiers: ModifierOption[];
}

export interface MenuItem {
  id: number;
  name: string;
  /** DIRECT = reventa sin preparación; PREPARED = lleva receta. */
  type?: 'PREPARED' | 'DIRECT';
  description?: string;
  price: number;
  defaultPrice?: number;
  categoryId: number;
  branchId?: number | null;
  brandId?: number | null;
  brand?: {
    id: number;
    name: string;
    color?: string | null;
  };
  branchAvailability?: {
    branchId: number;
    branchName: string;
    price: number;
    active: boolean;
  }[];
  category: {
    id: number;
    name: string;
  };
  recipes?: {
    id: number;
    productId: number;
    quantity: number;
    unit?: string;
    product: {
      id: number;
      name: string;
      unit: string;
      cost: number;
    };
  }[];
  images?: {
    id: number;
    imageUrl: string;
  }[];
  modifierGroups?: ModifierGroupWithModifiers[];
  _count?: {
    recipes?: number;
    modifierGroups?: number;
  };
  active: boolean;
}

/** A single inventory component consumed when one menu item is sold. */
export interface MenuRecipe {
  id: number;
  menuItemId: number;
  productId: number;
  quantity: number | string;
  unit?: string | null;
  unitId?: number | null;
  unitOfMeasure?: { id?: number; abbreviation: string } | null;
  product: Pick<Product, 'id' | 'name' | 'unit'>
    & Partial<Pick<Product, 'cost' | 'baseUnitId' | 'currentAverageCost' | 'type'>>;
}

export interface MenuRecipeCreateInput {
  productId: number;
  quantity: number;
  unit: string;
}

export interface MenuRecipeUpdateInput {
  quantity?: number;
  unit?: string;
}

export interface Order {
  id: number;
  branchId: number;
  tableId?: number;
  table?: {
    id: number;
    number: string;
  };
  userId: number;
  total: number;
  subtotal?: number;
  tax?: number;
  discount?: number;
  tipAmount?: number;
  status: 'OPEN' | 'SENT_TO_KITCHEN' | 'IN_PREPARATION' | 'READY' | 'DELIVERED' | 'CANCELLED';
  financialStatus: 'UNPAID' | 'PARTIAL' | 'PAID';
  /** RESTAURANT, PEDIDOSYA, ... (channel orders have their own cancel flow). */
  salesChannel?: string;
  orderType?: 'DINE_IN' | 'TAKEOUT' | 'DELIVERY';
  customerName?: string;
  customerTaxId?: string;
  customerTaxIdType?: string;
  customerFiscalAddress?: string;
  customerEmail?: string;
  customerPhone?: string;
  invoiceNumber?: string;
  invoicedAt?: string;
  preInvoicedAt?: string;
  invoiceFiscalStatus?: 'NOT_ISSUED' | 'ISSUED' | 'PARTIALLY_CREDITED' | 'CREDITED' | 'CANCELLED' | 'SPLIT';
  fiscalCreditNote?: { id: number; number: string; status: 'ISSUED'; issuedAt: string } | null;
  fiscalInvoiceCancellation?: { id: number; cancelledAt: string; reason: string } | null;
  closedAt?: string;
  deliveredAt?: string;
  kitchenStartedAt?: string | null;
  kitchenReleasedAt?: string | null;
  kitchenStartedById?: number | null;
  kitchenReleasedById?: number | null;
  kitchenStartedBy?: { id: number; name: string } | null;
  kitchenReleasedBy?: { id: number; name: string } | null;
  kitchenBatchId?: number;
  kitchenBatchSequence?: number;
  kitchenBatchStatus?: 'PENDING' | 'IN_PREPARATION' | 'READY' | 'RELEASED';
  kitchenBatchSentAt?: string;
  /** Comanda de la tanda: null en `printedAt` = aún sin imprimir (solo en la cola activa). */
  printJobId?: number | null;
  printedAt?: string | null;
  cancelledById?: number;
  cancelledBy?: { id: number; name: string };
  cancelReason?: string;
  cancelledAt?: string;
  firstStartedAt?: string | null;
  readyAt?: string | null;
  items: OrderItem[];
  payments?: Payment[];
  createdAt: string;
  user: User & { color?: string | null };
}

export interface OrderItem {
  id: number;
  orderId: number;
  kitchenBatchId?: number | null;
  menuItemId: number;
  menuItem: MenuItem;
  quantity: number;
  price: number;
  subtotal: number;
  notes?: string;
  /** Cuentas por silla: null = de la mesa. */
  seat?: number | null;
  /** Mesa de la que vino la línea por traslado o unión (null = de esta mesa). */
  originTableId?: number | null;
  /** Número de la mesa de `originTableId`; lo envía el servidor en las tandas de cocina (null/ausente = desconocido). */
  originTableNumber?: string | null;
  status: 'PENDING' | 'IN_PROGRESS' | 'DONE';
  sentAt?: string;
  startedAt?: string;
  finishedAt?: string;
  /** Kitchen void: a voided row keeps quantity 0 and records what was wasted. */
  voidedQuantity?: number;
  voidedAt?: string | null;
  voidedById?: number | null;
  voidReason?: string | null;
  voidedFromItemId?: number | null;
  voidWasteReference?: string | null;
  /** Part of the order discount attributed to this line by a per-item / combo / happy-hour promotion. */
  promotionDiscount?: number | string;
  modifiers?: Array<{ id?: number; name?: string; price: number | string }>;
}

export interface Payment {
  id: number;
  orderId: number;
  paymentMethodId: number;
  paymentMethod: {
    id: number;
    name: string;
    type: PaymentMethodType;
  };
  amount: number;
  reference?: string;
  payerName?: string;
  registeredById?: number;
  createdAt?: string;
  status?: 'ACTIVE' | 'REVERSED';
  reversedAt?: string | null;
  reversedById?: number | null;
  reversedBy?: { id: number; name: string } | null;
  reversalReason?: string | null;
}

export interface UnitOfMeasure {
  id: number;
  companyId: number;
  name: string;
  abbreviation: string;
  measurementType: 'MASS' | 'VOLUME' | 'UNIT' | 'PACKAGE';
  systemFactor: number;
  active: boolean;
}

export interface ProductAllowedUnit {
  unitId: number;
  abbreviation: string;
  name: string;
  conversionFactor: number;
  isBase: boolean;
  isDefault: boolean;
}

export interface Product {
  id: number;
  name: string;
  sku?: string;
  unit: string;
  baseUnitId?: number;
  baseUnit?: UnitOfMeasure;
  cost: number;
  referenceCostKnown?: boolean;
  price?: number;
  minStock: number;
  categoryId?: number;
  type: ProductType;
  storageType?: 'PERISHABLE' | 'FROZEN' | 'NON_PERISHABLE' | null;
  observation?: string | null;
  active: boolean;
  allowedUnits?: ProductAllowedUnit[];
  currentAverageCost?: number;
  averageCostKnown?: boolean;
  lastPurchaseCost?: number;
  lastPurchaseCostKnown?: boolean;
  costQuality?: {
    value: number;
    known: boolean;
    source: 'AVERAGE' | 'REFERENCE' | 'MISSING';
    anomaly: 'PRODUCT_COST_MISSING' | null;
  };
}

export type ProductType = 'INGREDIENT' | 'PRODUCT_FOR_SALE' | 'BOTH' | 'INTERMEDIATE' | 'PACKAGING';

export type ProductionRecipeStatus = 'DRAFT' | 'ACTIVE' | 'INACTIVE';

export interface ProductionRecipeComponent {
  id?: number;
  componentProductId: number;
  componentProduct?: Pick<Product, 'id' | 'name' | 'sku' | 'type' | 'unit'> & { currentAverageCost?: number };
  quantity: number;
  unitId?: number | null;
  unit?: string | null;
  notes?: string | null;
}

export interface RecipeCostLine {
  componentProductId: number;
  componentName: string;
  componentType: string;
  unit: string;
  baseUnit: string;
  quantity: number;
  baseQuantity: number;
  unitCost: number;
  totalCost: number;
}

export interface RecipeCost {
  batchCost: number;
  yieldBaseQuantity: number;
  yieldBaseUnit: string;
  unitCost: number;
  lines: RecipeCostLine[];
}

export interface ProductionRecipe {
  id: number;
  companyId: number;
  productId: number;
  product?: Pick<Product, 'id' | 'name' | 'sku' | 'type' | 'unit' | 'baseUnit'>;
  name: string;
  version: number;
  status: ProductionRecipeStatus;
  yieldQuantity: number;
  yieldUnitId?: number | null;
  yieldUnit?: { id: number; name: string; abbreviation: string } | null;
  yieldUnitAbbreviation: string;
  yieldUnitSource: 'RECIPE' | 'PRODUCT_BASE' | 'PRODUCT_LEGACY';
  notes?: string | null;
  createdBy?: { id: number; name: string } | null;
  createdAt: string;
  updatedAt: string;
  components: ProductionRecipeComponent[];
  cost?: RecipeCost | null;
  costError?: string | null;
}

export interface KitchenNotification {
  id: number;
  orderId: number;
  eventType: 'ORDER_ITEM_READY' | 'ORDER_READY' | 'ORDER_RELEASED';
  status: 'UNREAD' | 'SEEN' | 'ATTENDED';
  tableNumber?: string | null;
  message: string;
  payload?: {
    complete?: boolean;
    released?: boolean;
    orderNumber?: number;
    readyProducts?: Array<{ id: number; name: string; quantity: number }>;
  } | null;
  seenAt?: string | null;
  attendedAt?: string | null;
  createdAt: string;
}

export type ProductionOrderStatus = 'DRAFT' | 'PENDING' | 'IN_PROGRESS' | 'FINISHED' | 'CANCELLED';

export interface ProductionOrderItem {
  id: number;
  componentProductId: number;
  componentProduct?: Pick<Product, 'id' | 'name' | 'sku' | 'type' | 'unit' | 'baseUnit'>;
  requiredQuantity: number;
  consumedQuantity: number;
  unitId?: number | null;
  unit?: string | null;
  unitCost: number;
  totalCost: number;
}

export interface ProductionOrder {
  id: number;
  companyId: number;
  branchId: number;
  code: string;
  productId: number;
  product?: Pick<Product, 'id' | 'name' | 'sku' | 'type' | 'unit' | 'baseUnit'>;
  recipeId?: number | null;
  recipe?: { id: number; name: string; version: number; yieldQuantity: number } | null;
  warehouseId: number;
  warehouse?: { id: number; name: string; code?: string };
  status: ProductionOrderStatus;
  plannedQuantity: number;
  producedQuantity: number;
  estimatedCost: number;
  estimatedUnitCost: number;
  realCost: number;
  realUnitCost: number;
  userId: number;
  user?: { id: number; name: string };
  notes?: string | null;
  date: string;
  startedAt?: string | null;
  finishedAt?: string | null;
  cancelledAt?: string | null;
  cancelReason?: string | null;
  createdAt: string;
  updatedAt: string;
  items: ProductionOrderItem[];
}

export interface ProductionRequirementLine {
  componentProductId: number;
  componentName: string;
  componentType: string;
  unit: string;
  requiredQuantity: number;
  availableQuantity: number;
  sufficient: boolean;
  producible: boolean;
  unitCost: number;
  totalCost: number;
}

export interface ProductionPreview {
  productId: number;
  recipeId: number;
  plannedQuantity: number;
  yieldBaseQuantity: number;
  estimatedCost: number;
  estimatedUnitCost: number;
  canProduce: boolean;
  requirements: ProductionRequirementLine[];
}

export interface MenuBrand {
  id: number;
  name: string;
  color?: string | null;
  sortOrder: number;
  active: boolean;
  _count?: {
    menuItems?: number;
  };
}

export interface Branch {
  id: number;
  companyId: number;
  company?: Company;
  name: string;
  code: string;
  address?: string;
  phone?: string;
  status: string;
  latitude?: number | string | null;
  longitude?: number | string | null;
  geofenceRadiusM?: number | null;
  maxLocationAccuracyM?: number | null;
  timezone?: string | null;
  attendanceEnabled?: boolean;
  geofenceVersion?: number;
  /** Sale warehouse for auto-delivery / POS availability (BRANCH warehouse of this branch). */
  defaultSaleWarehouseId?: number | null;
  /** BRANCH warehouses of the branch (candidates for the default sale warehouse). */
  warehouses?: Array<{ id: number; name: string; code?: string; type?: 'CENTRAL' | 'BRANCH' }>;
  _count?: {
    users: number;
    tables: number;
    warehouses: number;
  };
}

export interface Supplier {
  id: number;
  name: string;
  contact?: string;
  phone?: string;
  email?: string;
  address?: string;
  taxId?: string;
  supplyType?: string;
  active: boolean;
}

export interface PurchaseOrder {
  id: number;
  branchId: number;
  supplierId: number;
  date: string;
  status: 'DRAFT' | 'ISSUED' | 'PARTIALLY_RECEIVED' | 'RECEIVED' | 'CANCELLED';
  total: number;
  /** Value of the goods received so far (payable for partial receipts). */
  receivedTotal?: number;
  receivingClosedAt?: string | null;
  receivingCloseReason?: string | null;
  notes?: string;
  invoiceNumber?: string;
  invoicePdf?: string;
  invoiceDate?: string;
  invoiceType?: 'CASH' | 'CREDIT';
  paymentDueDate?: string;
  bank?: string;
  transferNumber?: string;
  paidAmount?: number;
  paymentStatus?: 'PENDING' | 'PARTIAL' | 'PAID';
  supplier?: Supplier;
  items?: PurchaseOrderItem[];
  payments?: PurchaseOrderPayment[];
  branch?: Branch;
  _count?: { items: number };
}

export interface PurchaseOrderPayment {
  id: number;
  purchaseOrderId: number;
  amount: number;
  date: string;
  bank?: string;
  referenceNumber?: string;
  observations?: string;
  createdAt: string;
  status: 'ACTIVE' | 'REVERSED';
  reversedAt?: string | null;
  reversedById?: number | null;
  reversedBy?: { id: number; name: string } | null;
  reversalReason?: string | null;
}

export interface PurchaseOrderItem {
  id: number;
  purchaseOrderId: number;
  productId: number;
  product?: Product;
  quantity: number;
  cost: number;
  subtotal: number;
  purchaseUnit?: string;
  conversionFactor?: number;
  baseQuantity?: number;
  baseCost?: number;
  /** Quantity received so far, in the purchase unit. */
  receivedQuantity?: number;
}

export interface CashRegister {
  id: number;
  branchId: number | null;
  name: string;
  status: 'OPEN' | 'CLOSED';
  branch?: Branch;
}

export interface Warehouse {
  id: number;
  companyId?: number;
  name: string;
  code: string;
  branchId?: number | null;
  type: 'CENTRAL' | 'BRANCH';
  branch?: Branch | null;
  _count?: {
    stocks: number;
    movements: number;
  };
}

export interface CashShift {
  id: number;
  cashRegisterId: number;
  userId: number;
  startDate: string;
  endDate?: string;
  startAmount: number;
  endAmount?: number;
  difference?: number;
  notes?: string;
  user?: User;
  cashRegister?: CashRegister;
  register?: CashRegister;
  movements?: CashMovement[];
}

export interface CashClosePreview {
  expectedAmount: number;
  endAmount: number;
  difference: number;
  status: 'CUADRADO' | 'SOBRANTE' | 'FALTANTE';
  withinTolerance: boolean;
  tolerance: number;
}

export interface CashMovement {
  id: number;
  shiftId: number;
  type: 'IN' | 'OUT';
  amount: number;
  description?: string;
  reference?: string;
  createdAt: string;
  documentDate?: string;
  documentType?: 'FACTURA' | 'RECIBO_GASTO' | 'RECIBO_CAJA' | 'NOTA_CREDITO' | 'NOTA_DEBITO';
  documentNumber?: string;
  supplierId?: number;
  supplier?: {
    id: number;
    name: string;
  };
  category?:
    | 'POS_SALE'
    | 'CATERING_SALE'
    | 'POS_PAYMENT_REVERSAL'
    | 'CATERING_PAYMENT_REVERSAL'
    | 'CREDIT_NOTE_REFUND'
    | 'MANUAL_INCOME'
    | 'MANUAL_OUTFLOW'
    | 'UNCLASSIFIED_INCOME'
    | 'UNCLASSIFIED_OUTFLOW';
  paymentMethod?: {
    id: number | null;
    name: string;
    type: PaymentMethodType | null;
    source: 'PAYMENT' | 'CATERING_PAYMENT' | 'MANUAL_CASH_MOVEMENT' | 'UNRESOLVED_REFERENCE';
    nameSource: 'CURRENT_PAYMENT_METHOD_CATALOG' | 'NOT_APPLICABLE';
  };
}

export interface InventoryMovement {
  id: number;
  type: 'IN' | 'OUT' | 'ADJUSTMENT' | 'TRANSFER';
  quantity: number;
  reference?: string;
  reason?: string | null;
  transferGroupId?: string | null;
  createdAt: string;
  warehouse?: Warehouse;
  product?: Product;
  user?: {
    id: number;
    name: string;
  };
}

export interface StockAlertItem {
  productId: number;
  productName: string;
  warehouseId: number;
  warehouseName: string;
  currentStock: number;
  minStock: number;
  deficit?: number;
  branchName?: string;
  priority?: 'LOW' | 'URGENT';
}

export interface AutoPurchaseSuggestion {
  productId: number;
  productName: string;
  warehouseId: number;
  warehouseName: string;
  currentStock?: number;
  minStock?: number;
  suggestedQuantity: number;
  estimatedCost?: number;
  estimatedUnitCost?: number;
  estimatedTotalCost?: number;
  priority: 'LOW' | 'URGENT' | 'NORMAL';
}

export type PaymentMethodType = 'CASH' | 'CARD' | 'BANK_TRANSFER' | 'OTHER';

export interface PaymentMethod {
  id: number;
  name: string;
  type: PaymentMethodType;
  active: boolean;
}

export interface Company {
  id: number;
  name: string;
  ruc: string | null;
  logo: string | null;
  payrollTaxRegime: 'GENERAL' | 'SIMPLIFIED_FIXED_QUOTA' | 'SPECIAL' | 'EXEMPT' | 'OTHER';
  payrollIncomeTaxWithholding: boolean;
  payrollTaxRegimeReference: string | null;
  payrollIncomeTaxException: string | null;
  payrollTaxProfileReady: boolean;
  active: boolean;
  createdAt: string;
}

/** Modo de impresión de la factura: SUMMARY colapsa el detalle a "Consumo de restaurante". */
export type InvoiceDisplayMode = 'DETAILED' | 'SUMMARY';

/** Datos enmendables de una factura emitida (nunca montos ni número). */
export interface InvoiceDetailsInput {
  customerName?: string;
  customerTaxId?: string;
  customerTaxIdType?: string;
  displayMode?: InvoiceDisplayMode;
}

export type SplitPlanStrategy = 'evenly' | 'by-items' | 'by-amount';

export interface SplitPlanPayer extends InvoiceDetailsInput {
  payerName: string;
  amount: number;
  units?: Array<{ orderItemId: number; quantity: number }>;
}

export interface SplitPlanInput {
  strategy: SplitPlanStrategy;
  payers: SplitPlanPayer[];
}

export type SplitInvoiceFiscalStatus = 'ISSUED' | 'CANCELLED';

/** Factura fiscal de un comensal (orden dividida). `data` es el documento imprimible. */
export interface SplitInvoice {
  id: number;
  orderId: number;
  branchId?: number;
  payerName: string;
  splitIndex?: number;
  total?: number | string;
  customerName?: string | null;
  customerTaxId?: string | null;
  invoiceNumber: string;
  invoicedAt: string;
  fiscalStatus: SplitInvoiceFiscalStatus;
  cancelledAt?: string | null;
  cancellationReason?: string | null;
  data?: unknown;
}
