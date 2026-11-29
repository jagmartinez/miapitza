import { Router } from 'express';
import { SupplierController } from '../controllers/supplier.controller';
import { SupplierPriceIntelController } from '../controllers/supplier-price-intel.controller';
import { authMiddleware, requireRole } from '../middlewares/auth';
import { validate } from '../middlewares/validate';
import { validateQueryDates } from '../middlewares/validate-query-dates';
import * as s from '../middlewares/validate-schemas';

const router = Router();

// Los indicadores y exportaciones de precios exponen costos de compra: mismos
// roles de lectura que las órdenes de compra.
const PRICE_INTEL_ROLES = ['SUPERADMIN', 'ADMIN', 'BODEGA', 'CHEF'] as const;

router.use(authMiddleware);

router.get('/', SupplierController.getAll);
// Rutas globales (todos los proveedores): antes de '/:id' para que no se lean como id.
router.get(
    '/price-intel/summary',
    requireRole(...PRICE_INTEL_ROLES),
    validateQueryDates('dateFrom', 'dateTo'),
    SupplierPriceIntelController.summary
);
router.get(
    '/price-intel/export',
    requireRole(...PRICE_INTEL_ROLES),
    validateQueryDates('dateFrom', 'dateTo'),
    SupplierPriceIntelController.exportExcel
);
router.get('/:id', validate(s.idParam), SupplierController.getById);
router.get(
    '/:id/price-history',
    requireRole(...PRICE_INTEL_ROLES),
    validate(s.idParam),
    validateQueryDates('dateFrom', 'dateTo'),
    SupplierController.getPriceHistory
);
router.get(
    '/:id/price-history/summary',
    requireRole(...PRICE_INTEL_ROLES),
    validate(s.idParam),
    validateQueryDates('dateFrom', 'dateTo'),
    SupplierPriceIntelController.summary
);
// Detalle de compras del análisis: mismo scope de sucursal y filtros que el resumen.
router.get(
    '/:id/price-history/rows',
    requireRole(...PRICE_INTEL_ROLES),
    validate(s.idParam),
    validateQueryDates('dateFrom', 'dateTo'),
    SupplierPriceIntelController.rows
);
router.get(
    '/:id/price-history/export',
    requireRole(...PRICE_INTEL_ROLES),
    validate(s.idParam),
    validateQueryDates('dateFrom', 'dateTo'),
    SupplierPriceIntelController.exportExcel
);
router.post('/', requireRole('SUPERADMIN', 'ADMIN', 'BODEGA'), validate(s.createSupplier), SupplierController.create);
router.put('/:id', requireRole('SUPERADMIN', 'ADMIN', 'BODEGA'), validate(s.idParam), SupplierController.update);
router.delete('/:id', requireRole('SUPERADMIN'), validate(s.idParam), SupplierController.delete);

export default router;
