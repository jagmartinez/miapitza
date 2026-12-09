import { Router } from 'express';
import { OrderController } from '../controllers/order.controller';
import { InvoiceController } from '../controllers/invoice.controller';
import { authMiddleware, requirePermission } from '../middlewares/auth';
import { validate } from '../middlewares/validate';
import { createDeviceAuthLimiter } from '../middlewares/device-rate-limit';
import * as s from '../middlewares/validate-schemas';

const router = Router();

const ORDER_READ_FALLBACK_ROLES = [
    'SUPERADMIN',
    'ADMIN',
    'MESERO',
    'HOST',
    'COCINA',
    'CHEF',
    'BODEGA',
    'CAJERO'
];

router.use(authMiddleware);

// These two routes are authenticated by a bearer session AND a tablet X-Device-Token.
// Tablets of one restaurant share a NAT IP, so they get the per-device limiter that
// the /api/auth device routes use (sha256 of the token, never the token itself).
const deviceLimiter = createDeviceAuthLimiter(process.env.NODE_ENV === 'production' ? 120 : 2000);

router.get('/', requirePermission('orders.view', ...ORDER_READ_FALLBACK_ROLES), OrderController.getAll);
router.get('/active', requirePermission('orders.view', ...ORDER_READ_FALLBACK_ROLES), OrderController.getActive);
router.get('/kitchen/config', requirePermission('kds.view', 'SUPERADMIN', 'ADMIN', 'COCINA', 'CHEF'), OrderController.getKitchenConfig);
router.get('/kitchen/queue', requirePermission('kds.view', 'SUPERADMIN', 'ADMIN', 'COCINA', 'CHEF'), OrderController.getKitchenQueue);
router.get('/kitchen/recent', requirePermission('kds.view', 'SUPERADMIN', 'ADMIN', 'COCINA', 'CHEF'), OrderController.getRecentKitchenBatches);
router.get('/kitchen/history', requirePermission('kds.view', 'SUPERADMIN', 'ADMIN', 'COCINA', 'CHEF'), OrderController.getKitchenHistory);
// Kitchen print jobs (comandas and notices). The branch is always explicit.
router.get('/kitchen/print-jobs/pending', requirePermission('kds.view', 'SUPERADMIN', 'ADMIN', 'COCINA', 'CHEF'), validate(s.kitchenPrintPending), OrderController.getKitchenPrintJobsPending);
router.post('/kitchen/print-jobs/:id/claim', requirePermission('kds.view', 'SUPERADMIN', 'ADMIN', 'COCINA', 'CHEF'), validate(s.kitchenPrintClaim), OrderController.claimKitchenPrintJob);
router.post('/kitchen/print-jobs/:id/printed', requirePermission('kds.view', 'SUPERADMIN', 'ADMIN', 'COCINA', 'CHEF'), validate(s.kitchenPrintConfirm), OrderController.confirmKitchenPrintJob);
router.post('/kitchen/print-jobs/:id/release', requirePermission('kds.view', 'SUPERADMIN', 'ADMIN', 'COCINA', 'CHEF'), validate(s.kitchenPrintConfirm), OrderController.releaseKitchenPrintJob);
router.post('/kitchen/batches/:batchId/reprint', requirePermission('kds.view', 'SUPERADMIN', 'ADMIN', 'COCINA', 'CHEF'), validate(s.kitchenBatchReprint), OrderController.reprintKitchenBatch);
router.post('/kitchen/print-settings/enable', requirePermission('printers.manage', 'SUPERADMIN', 'ADMIN'), validate(s.kitchenAutoPrintEnable), OrderController.enableKitchenAutoPrint);
router.get('/discount/supervisors', deviceLimiter, requirePermission('orders.edit', 'SUPERADMIN', 'ADMIN', 'MESERO', 'CAJERO'), OrderController.listDiscountSupervisors);
router.get('/:id', requirePermission('orders.view', ...ORDER_READ_FALLBACK_ROLES), validate(s.idParam), OrderController.getById);
router.post('/', requirePermission('orders.create', 'SUPERADMIN', 'ADMIN', 'MESERO', 'CAJERO'), validate(s.createOrder), OrderController.create);

router.post('/:id/items', requirePermission('orders.edit', 'SUPERADMIN', 'ADMIN', 'MESERO', 'CAJERO'), validate(s.addOrderItem), OrderController.addItem);
// Static `/items/...` paths stay ahead of the `/:id/...` routes below.
router.patch('/items/:itemId', requirePermission('orders.edit', 'SUPERADMIN', 'ADMIN', 'MESERO', 'CAJERO'), validate(s.updateOrderItem), OrderController.updateItem);
router.delete('/items/:itemId', requirePermission('orders.edit', 'SUPERADMIN', 'ADMIN', 'MESERO', 'CAJERO'), OrderController.removeItem);
router.patch('/:id/items/seat', requirePermission('orders.edit', 'SUPERADMIN', 'ADMIN', 'MESERO', 'CAJERO'), validate(s.setOrderItemsSeat), OrderController.setItemsSeat);
router.post('/:id/items/deliver', requirePermission('orders.deliver', 'SUPERADMIN', 'ADMIN', 'MESERO', 'CAJERO'), validate(s.deliverOrderItems), OrderController.deliverItems);
router.patch('/:id/guests', requirePermission('orders.edit', 'SUPERADMIN', 'ADMIN', 'MESERO', 'CAJERO'), validate(s.updateOrderGuests), OrderController.updateGuests);

// Voiding a line already sent to kitchen posts waste and reprices the account:
// a supervisor action (configurable through the orders.items.void grant).
router.post('/:id/items/:itemId/void', requirePermission('orders.items.void', 'SUPERADMIN', 'ADMIN'), validate(s.voidOrderItem), OrderController.voidItem);

router.post('/:id/send-to-kitchen', requirePermission('orders.edit', 'SUPERADMIN', 'ADMIN', 'MESERO'), validate(s.idParam), OrderController.sendToKitchen);
router.patch('/:id/status', requirePermission('orders.edit', 'SUPERADMIN', 'ADMIN', 'MESERO', 'CAJERO'), validate(s.updateOrderStatus), OrderController.updateStatus);
router.post('/:id/discount/authorize', deviceLimiter, requirePermission('orders.edit', 'SUPERADMIN', 'ADMIN', 'MESERO', 'CAJERO'), validate(s.idParam), OrderController.authorizeDiscount);
router.patch('/:id/pricing', requirePermission('orders.edit', 'SUPERADMIN', 'ADMIN', 'MESERO', 'CAJERO'), validate(s.idParam), OrderController.updatePricing);
// Per-diner invoicing plan (saved before charging the legs) and its invoices.
router.get('/:id/split-plan', requirePermission('bills.split', 'SUPERADMIN', 'ADMIN', 'CAJERO', 'MESERO'), validate(s.idParam), InvoiceController.getSplitPlan);
router.put('/:id/split-plan', requirePermission('bills.split', 'SUPERADMIN', 'ADMIN', 'CAJERO', 'MESERO'), validate(s.saveSplitPlan), InvoiceController.saveSplitPlan);
router.delete('/:id/split-plan', requirePermission('bills.split', 'SUPERADMIN', 'ADMIN', 'CAJERO', 'MESERO'), validate(s.idParam), InvoiceController.deleteSplitPlan);
router.get('/:id/split-invoices', requirePermission('invoices.view', 'SUPERADMIN', 'ADMIN', 'CAJERO'), validate(s.idParam), InvoiceController.listOrderSplitInvoices);
router.patch('/:id/fiscal-customer', requirePermission('invoices.issue', 'SUPERADMIN', 'ADMIN', 'CAJERO'), validate(s.updateFiscalCustomer), OrderController.updateFiscalCustomer);
router.post('/:id/complete', requirePermission('orders.deliver', 'SUPERADMIN', 'ADMIN', 'MESERO', 'CAJERO'), validate(s.idParam), OrderController.complete);
router.post('/:id/cancel', requirePermission('orders.cancel', 'SUPERADMIN', 'ADMIN', 'MESERO'), validate(s.idParam), OrderController.cancel);

router.patch('/:id/items/:itemId/start', requirePermission('kds.manage', 'SUPERADMIN', 'ADMIN', 'COCINA', 'CHEF'), validate(s.idParam), OrderController.startItem);
router.patch('/:id/items/:itemId/finish', requirePermission('kds.manage', 'SUPERADMIN', 'ADMIN', 'COCINA', 'CHEF'), validate(s.idParam), OrderController.finishItem);
router.post('/:id/kitchen/start', requirePermission('kds.manage', 'SUPERADMIN', 'ADMIN', 'COCINA', 'CHEF'), validate(s.idParam), OrderController.startKitchenPreparation);
router.post('/:id/kitchen/ready', requirePermission('kds.manage', 'SUPERADMIN', 'ADMIN', 'COCINA', 'CHEF'), validate(s.idParam), OrderController.markKitchenReady);
router.post('/:id/kitchen/release', requirePermission('kds.manage', 'SUPERADMIN', 'ADMIN', 'COCINA', 'CHEF'), validate(s.idParam), OrderController.releaseKitchenOrder);

router.post('/:id/report-problem', requirePermission('kds.manage', 'SUPERADMIN', 'ADMIN', 'COCINA', 'CHEF'), validate(s.idParam), OrderController.reportProblem);

export default router;
