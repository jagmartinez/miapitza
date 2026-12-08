import { Router, Request, Response, NextFunction } from 'express';
import { WasteReportService, type WasteReportFilters } from '../services/waste-report.service';
import { SettingService } from '../services/setting.service';
import { sendExcelResponse } from '../utils/excel-export';
import { AutoPurchaseOrderService } from '../services/auto-purchase-order.service';
import { DynamicPricingService } from '../services/dynamic-pricing.service';
import { RecipeScalingService } from '../services/recipe-scaling.service';
import { TicketPrintingService } from '../services/ticket-printing.service';
import { BankReconciliationService } from '../services/bank-reconciliation.service';
import { BankStatementReconciliationService } from '../services/bank-statement-reconciliation.service';
import { buildPagination, parsePagination, sendPaged } from '../utils/pagination';
import { authMiddleware, requireRole } from '../middlewares/auth';
import { ADMINS, CASHIERS, INVENTORY, KITCHEN, OPERATIONS } from '../constants/roles';
import { validate } from '../middlewares/validate';
import * as s from '../middlewares/validate-schemas';
import { getErrorMessage } from '../utils/error';
import { parseOptionalQueryDateFrom, parseOptionalQueryDateTo } from '../utils/date-range';
import { resolveBranchScope, assertBranchAccess, BranchScopeError } from '../utils/branch-scope';
import { validateQueryDates } from '../middlewares/validate-query-dates';
import { MenuItemService } from '../services/menu-item.service';
import { WarehouseService } from '../services/warehouse.service';

const router = Router();

router.use(authMiddleware);
router.use(validateQueryDates('startDate', 'endDate'));

// ==================== WASTE REPORTS ====================

router.post('/waste', requireRole(...INVENTORY), validate(s.recordWaste), async (req: Request, res: Response, next: NextFunction) => {
    try {
        const companyId = req.user!.companyId;
        const userId = req.user!.userId;
        const warehouse = await WarehouseService.getById(Number(req.body.warehouseId), companyId);
        assertBranchAccess(req.user!, warehouse.branchId, { allowGlobal: true });

        const result = await WasteReportService.recordWaste(companyId, {
            ...req.body,
            userId
        });

        res.json({ success: true, data: result });
    } catch (error: unknown) {
        if (error instanceof BranchScopeError) return next(error);
        next({ statusCode: 400, message: getErrorMessage(error) });
    }
});

/** Filtros del reporte de mermas con alcance: sucursal (admins pueden elegir; el resto queda fijado) y bodega validada. */
async function parseWasteFilters(req: Request): Promise<WasteReportFilters> {
    const companyId = req.user!.companyId;
    const { startDate, endDate, warehouseId, productId, categoryId, reason } = req.query;
    const toId = (v: unknown) => {
        const n = v ? parseInt(String(v), 10) : NaN;
        return Number.isInteger(n) && n > 0 ? n : undefined;
    };
    const branchId = resolveBranchScope(req.user!, toId(req.query.branchId));
    const warehouse = toId(warehouseId);
    if (warehouse) {
        const found = await WarehouseService.getById(warehouse, companyId);
        assertBranchAccess(req.user!, found.branchId, { allowGlobal: true });
    }
    return {
        startDate: parseOptionalQueryDateFrom(startDate as string | undefined, req.user!.timezone),
        endDate: parseOptionalQueryDateTo(endDate as string | undefined, req.user!.timezone),
        warehouseId: warehouse,
        productId: toId(productId),
        categoryId: toId(categoryId),
        reason: typeof reason === 'string' && reason.trim() ? reason.trim() : undefined,
        branchId
    };
}

router.get('/waste/report', requireRole(...INVENTORY), async (req: Request, res: Response, next: NextFunction) => {
    try {
        const companyId = req.user!.companyId;
        const filters = await parseWasteFilters(req);

        // Paginación opt-in (page/limit/pageSize): data = detalle de la página; summary, byReason, byProduct,
        // byUser y analytics (rango completo) van como hermanos. Sin ellos, la forma de siempre
        // { data: { summary, byReason, details, ... } } (app móvil).
        const pg = parsePagination(req.query);
        if (!pg) return res.json({ success: true, data: await WasteReportService.getWasteReport(companyId, filters) });
        const timeZone = await SettingService.getTimezone(companyId);
        const report = await WasteReportService.getWasteAnalytics(companyId, filters, timeZone);
        const { details, ...totals } = report;
        return sendPaged(res, details.slice(pg.skip, pg.skip + pg.take), buildPagination(pg.page, pg.limit, details.length), totals);
    } catch (error: unknown) {
        if (error instanceof BranchScopeError) return next(error);
        next({ statusCode: 500, message: getErrorMessage(error) });
    }
});

router.get('/waste/report/export', requireRole(...INVENTORY), async (req: Request, res: Response, next: NextFunction) => {
    try {
        const filters = await parseWasteFilters(req);
        const report = await WasteReportService.getWasteReport(req.user!.companyId, filters);
        const labels: Record<string, string> = {};
        if (req.query.startDate) labels.Desde = String(req.query.startDate);
        if (req.query.endDate) labels.Hasta = String(req.query.endDate);
        if (filters.branchId) labels.Sucursal = `#${filters.branchId}`;
        if (filters.warehouseId) labels.Bodega = `#${filters.warehouseId}`;
        if (filters.categoryId) labels['Categoría'] = `#${filters.categoryId}`;
        if (filters.productId) labels.Producto = `#${filters.productId}`;
        if (filters.reason) labels.Motivo = filters.reason;
        const buffer = await WasteReportService.buildWasteWorkbook(report, { filters: labels });
        const suffix = [req.query.startDate, req.query.endDate].filter(Boolean).join('_') || 'todo';
        sendExcelResponse(res, buffer, `mermas_${String(suffix).replace(/[^0-9_-]/g, '')}.xlsx`);
    } catch (error: unknown) {
        if (error instanceof BranchScopeError) return next(error);
        next({ statusCode: 500, message: getErrorMessage(error) });
    }
});

router.get('/waste/reasons', (req: Request, res: Response) => {
    res.json({ success: true, data: WasteReportService.getWasteReasons() });
});

// ==================== AUTO PURCHASE ORDERS ====================

router.get('/auto-po/suggestions', async (req: Request, res: Response, next: NextFunction) => {
    try {
        const companyId = req.user!.companyId;
        const warehouseId = req.query.warehouseId ? parseInt(req.query.warehouseId as string) : undefined;
        const branchId = resolveBranchScope(req.user!);
        if (warehouseId) {
            const warehouse = await WarehouseService.getById(warehouseId, companyId);
            assertBranchAccess(req.user!, warehouse.branchId, { allowGlobal: true });
        }

        const suggestions = await AutoPurchaseOrderService.generateSuggestions(companyId, warehouseId, branchId);
        res.json({ success: true, data: suggestions });
    } catch (error: unknown) {
        if (error instanceof BranchScopeError) return next(error);
        next({ statusCode: 500, message: getErrorMessage(error) });
    }
});

router.post('/auto-po/create', requireRole('ADMIN', 'SUPERADMIN', 'BODEGA'), validate(s.createAutoPO), async (req: Request, res: Response, next: NextFunction) => {
    try {
        const companyId = req.user!.companyId;
        const { branchId, supplierId, items } = req.body;
        const scopedBranchId = resolveBranchScope(req.user!, Number(branchId));
        if (!scopedBranchId) return next({ statusCode: 400, message: 'ID de sucursal requerido' });

        const po = await AutoPurchaseOrderService.createFromSuggestions(companyId, scopedBranchId, supplierId, items);
        res.json({ success: true, data: po });
    } catch (error: unknown) {
        if (error instanceof BranchScopeError) return next(error);
        next({ statusCode: 500, message: getErrorMessage(error) });
    }
});

// ==================== DYNAMIC PRICING ====================

router.get('/pricing/:menuItemId', async (req: Request, res: Response, next: NextFunction) => {
    try {
        const companyId = req.user!.companyId;
        const menuItemId = parseInt(req.params.menuItemId);
        const branchId = resolveBranchScope(req.user!);

        const prices = await DynamicPricingService.getBranchPrices(menuItemId, companyId, branchId);
        res.json({ success: true, data: prices });
    } catch (error: unknown) {
        if (error instanceof BranchScopeError) return next(error);
        next({ statusCode: 500, message: getErrorMessage(error) });
    }
});

router.post('/pricing/:menuItemId/branch/:branchId', requireRole('ADMIN', 'SUPERADMIN'), validate(s.setBranchPrice), async (req: Request, res: Response, next: NextFunction) => {
    try {
        const companyId = req.user!.companyId;
        const menuItemId = parseInt(req.params.menuItemId);
        const branchId = resolveBranchScope(req.user!, parseInt(req.params.branchId));
        if (!branchId) return next({ statusCode: 400, message: 'ID de sucursal requerido' });
        const { price } = req.body;

        const result = await DynamicPricingService.setBranchPrice(menuItemId, branchId, price, companyId);
        res.json({ success: true, data: result });
    } catch (error: unknown) {
        if (error instanceof BranchScopeError) return next(error);
        next({ statusCode: 500, message: getErrorMessage(error) });
    }
});

// ==================== RECIPE SCALING ====================

router.post('/recipes/:recipeId/scale', requireRole('ADMIN', 'SUPERADMIN', 'CHEF'), validate(s.scaleRecipe), async (req: Request, res: Response, next: NextFunction) => {
    try {
        const companyId = req.user!.companyId;
        const recipeId = parseInt(req.params.recipeId);
        const { targetPortions } = req.body;
        const branchId = await MenuItemService.getRecipeOwnerBranch(recipeId, companyId);
        assertBranchAccess(req.user!, branchId);

        const scaled = await RecipeScalingService.scaleRecipe(recipeId, companyId, targetPortions);
        res.json({ success: true, data: scaled });
    } catch (error: unknown) {
        if (error instanceof BranchScopeError) return next(error);
        next({ statusCode: 500, message: getErrorMessage(error) });
    }
});

router.post('/recipes/:menuItemId/yield', requireRole('ADMIN', 'SUPERADMIN', 'CHEF'), validate(s.calculateYield), async (req: Request, res: Response, next: NextFunction) => {
    try {
        const companyId = req.user!.companyId;
        const menuItemId = parseInt(req.params.menuItemId);
        const branchId = await MenuItemService.getOwnerBranch(menuItemId, companyId);
        assertBranchAccess(req.user!, branchId);

        const yieldCalc = await RecipeScalingService.calculateYield(menuItemId, companyId, req.body);
        res.json({ success: true, data: yieldCalc });
    } catch (error: unknown) {
        if (error instanceof BranchScopeError) return next(error);
        next({ statusCode: 500, message: getErrorMessage(error) });
    }
});

router.get('/recipes/portions/:category', (req: Request, res: Response) => {
    const suggestions = RecipeScalingService.getPortionSuggestions(req.params.category);
    res.json({ success: true, data: suggestions });
});

// ==================== TICKET PRINTING ====================

router.get('/tickets/:orderId', requireRole(...OPERATIONS), async (req: Request, res: Response, next: NextFunction) => {
    try {
        const companyId = req.user!.companyId;
        const orderId = parseInt(req.params.orderId);
        assertBranchAccess(req.user!, await TicketPrintingService.getOrderBranch(orderId, companyId));

        const ticket = await TicketPrintingService.generateOrderTicket(orderId, companyId);
        res.json({ success: true, data: ticket });
    } catch (error: unknown) {
        if (error instanceof BranchScopeError) return next(error);
        next({ statusCode: 500, message: getErrorMessage(error) });
    }
});

router.get('/tickets/:orderId/kitchen', requireRole(...OPERATIONS, ...KITCHEN), async (req: Request, res: Response, next: NextFunction) => {
    try {
        const companyId = req.user!.companyId;
        const orderId = parseInt(req.params.orderId);
        assertBranchAccess(req.user!, await TicketPrintingService.getOrderBranch(orderId, companyId));

        const ticket = await TicketPrintingService.generateKitchenTicket(orderId, companyId);
        res.json({ success: true, data: ticket });
    } catch (error: unknown) {
        if (error instanceof BranchScopeError) return next(error);
        next({ statusCode: 500, message: getErrorMessage(error) });
    }
});

router.get('/tickets/:orderId/formatted', requireRole(...OPERATIONS), async (req: Request, res: Response, next: NextFunction) => {
    try {
        const companyId = req.user!.companyId;
        const orderId = parseInt(req.params.orderId);
        assertBranchAccess(req.user!, await TicketPrintingService.getOrderBranch(orderId, companyId));
        const width = req.query.width === '58' ? 58 : 80;

        const ticketData = await TicketPrintingService.generateOrderTicket(orderId, companyId);
        const formatted = TicketPrintingService.formatForPrinter(ticketData, width);

        res.type('text/plain').send(formatted);
    } catch (error: unknown) {
        if (error instanceof BranchScopeError) return next(error);
        next({ statusCode: 500, message: getErrorMessage(error) });
    }
});

// ==================== BANK RECONCILIATION ====================

router.get('/reconciliation', requireRole(...CASHIERS), async (req: Request, res: Response, next: NextFunction) => {
    try {
        const companyId = req.user!.companyId;
        const { startDate, endDate } = req.query;
        const branchId = resolveBranchScope(req.user!, req.query.branchId ? parseInt(req.query.branchId as string, 10) : undefined);
        const parsedStartDate = parseOptionalQueryDateFrom(startDate as string | undefined, req.user!.timezone);
        const parsedEndDate = parseOptionalQueryDateTo(endDate as string | undefined, req.user!.timezone);
        if (!parsedStartDate || !parsedEndDate) {
            return next({ statusCode: 400, message: 'startDate y endDate son obligatorios' });
        }

        const status = await BankReconciliationService.getReconciliationStatus(
            companyId,
            parsedStartDate,
            parsedEndDate,
            branchId
        );
        // Opt-in: los agregados (totals, reconciliation) siempre cubren TODO el periodo;
        // solo se pagina el detalle por turno (shiftDetails).
        const pg = parsePagination(req.query);
        if (pg) {
            // `data` es el arreglo de turnos de la página; los agregados del periodo van como hermanos.
            const { shiftDetails, ...aggregates } = status;
            return sendPaged(res, shiftDetails.slice(pg.skip, pg.skip + pg.take), buildPagination(pg.page, pg.limit, shiftDetails.length), aggregates);
        }
        res.json({ success: true, data: status });
    } catch (error: unknown) {
        if (error instanceof BranchScopeError) return next(error);
        next({ statusCode: 500, message: getErrorMessage(error) });
    }
});

router.get('/reconciliation/pending', requireRole(...CASHIERS), async (req: Request, res: Response, next: NextFunction) => {
    try {
        const companyId = req.user!.companyId;
        const branchId = resolveBranchScope(req.user!, req.query.branchId ? parseInt(req.query.branchId as string, 10) : undefined);
        const pg = parsePagination(req.query);
        if (pg) {
            const page = await BankReconciliationService.getPendingReconciliationsPage(companyId, branchId, pg);
            return sendPaged(res, page.items, buildPagination(pg.page, pg.limit, page.total));
        }
        const pending = await BankReconciliationService.getPendingReconciliations(companyId, branchId);
        res.json({ success: true, data: pending });
    } catch (error: unknown) {
        if (error instanceof BranchScopeError) return next(error);
        next({ statusCode: 500, message: getErrorMessage(error) });
    }
});

router.post('/reconciliation/deposit', requireRole(...ADMINS), validate(s.recordDeposit), async (req: Request, res: Response, next: NextFunction) => {
    try {
        const companyId = req.user!.companyId;
        const branchId = resolveBranchScope(req.user!, req.body.branchId ? Number(req.body.branchId) : undefined);
        await BankStatementReconciliationService.assertDepositDateOpen(companyId, req.body.bankAccount, req.body.date);
        const deposit = await BankReconciliationService.recordDeposit(companyId, req.user!.userId, req.body, branchId);
        res.json({ success: true, data: deposit });
    } catch (error: unknown) {
        if (error instanceof BranchScopeError) return next(error);
        next({ statusCode: 400, message: getErrorMessage(error) });
    }
});

router.get('/reconciliation/deposits', requireRole(...CASHIERS), async (req: Request, res: Response, next: NextFunction) => {
    try {
        const branchId = resolveBranchScope(req.user!, req.query.branchId ? parseInt(req.query.branchId as string, 10) : undefined);
        const pg = parsePagination(req.query);
        if (pg) {
            const page = await BankReconciliationService.getDeposits(req.user!.companyId, branchId, pg) as { items: unknown[]; total: number };
            return sendPaged(res, page.items, buildPagination(pg.page, pg.limit, page.total));
        }
        const deposits = await BankReconciliationService.getDeposits(req.user!.companyId, branchId);
        res.json({ success: true, data: deposits });
    } catch (error: unknown) {
        if (error instanceof BranchScopeError) return next(error);
        next({ statusCode: 500, message: getErrorMessage(error) });
    }
});

router.post('/reconciliation/deposit/:id/reverse', requireRole(...ADMINS), validate(s.reverseDeposit), async (req: Request, res: Response, next: NextFunction) => {
    try {
        const branchId = resolveBranchScope(req.user!, req.body.branchId ? Number(req.body.branchId) : undefined);
        await BankStatementReconciliationService.assertDepositReversible(req.user!.companyId, parseInt(req.params.id));
        const result = await BankReconciliationService.reverseDeposit(req.user!.companyId, parseInt(req.params.id), req.user!.userId, req.body.reason, branchId);
        res.json({ success: true, data: result });
    } catch (error: unknown) {
        if (error instanceof BranchScopeError) return next(error);
        next({ statusCode: 400, message: getErrorMessage(error) });
    }
});

router.post('/reconciliation/mark-reconciled', requireRole(...ADMINS), validate(s.markReconciled), async (req: Request, res: Response, next: NextFunction) => {
    try {
        const companyId = req.user!.companyId;
        const { shiftIds, depositReference } = req.body;
        const branchId = resolveBranchScope(req.user!, req.body.branchId ? Number(req.body.branchId) : undefined);
        const result = await BankReconciliationService.markAsReconciled(companyId, shiftIds, depositReference, branchId);
        res.json({ success: true, data: result });
    } catch (error: unknown) {
        if (error instanceof BranchScopeError) return next(error);
        next({ statusCode: 500, message: getErrorMessage(error) });
    }
});

// ---- Conciliación contra estado de cuenta (por cuenta y mes) ----

const bankScope = (req: Request, source: Record<string, unknown>) =>
    resolveBranchScope(req.user!, source.branchId ? Number(source.branchId) : undefined);
const bankFail = (next: NextFunction, error: unknown, statusCode = 400) => {
    if (error instanceof BranchScopeError) return next(error);
    next({ statusCode, message: getErrorMessage(error) });
};

router.get('/reconciliation/bank/accounts', requireRole(...CASHIERS), async (req: Request, res: Response, next: NextFunction) => {
    try {
        const data = await BankStatementReconciliationService.listAccounts(req.user!.companyId, bankScope(req, req.query));
        res.json({ success: true, data });
    } catch (error: unknown) { bankFail(next, error, 500); }
});

router.get('/reconciliation/bank/workspace', requireRole(...CASHIERS), async (req: Request, res: Response, next: NextFunction) => {
    try {
        const period = BankStatementReconciliationService.parsePeriod(req.query);
        const data = await BankStatementReconciliationService.getWorkspace(req.user!.companyId, period, bankScope(req, req.query));
        res.json({ success: true, data });
    } catch (error: unknown) { bankFail(next, error); }
});

// Métodos de cobro (tarjeta/transferencia) → cuenta bancaria; sin cuenta en el schema de pagos.
router.get('/reconciliation/bank/payment-accounts', requireRole(...ADMINS), async (req: Request, res: Response, next: NextFunction) => {
    try {
        const data = await BankStatementReconciliationService.getPaymentAccounts(req.user!.companyId);
        res.json({ success: true, data });
    } catch (error: unknown) { bankFail(next, error, 500); }
});

router.put('/reconciliation/bank/payment-accounts', requireRole(...ADMINS), async (req: Request, res: Response, next: NextFunction) => {
    try {
        const data = await BankStatementReconciliationService.setPaymentAccounts(req.user!.companyId, req.user!.userId, req.body ?? {}, bankScope(req, req.body ?? {}));
        res.json({ success: true, data });
    } catch (error: unknown) { bankFail(next, error); }
});

router.post('/reconciliation/bank/statement/parse', requireRole(...ADMINS), async (req: Request, res: Response, next: NextFunction) => {
    try {
        const data = await BankStatementReconciliationService.parseStatementFile(req.body?.fileName, req.body?.contentBase64);
        res.json({ success: true, data });
    } catch (error: unknown) { bankFail(next, error); }
});

router.post('/reconciliation/bank/suggest', requireRole(...ADMINS), async (req: Request, res: Response, next: NextFunction) => {
    try {
        const period = BankStatementReconciliationService.parsePeriod(req.body ?? {});
        const data = await BankStatementReconciliationService.suggest(
            req.user!.companyId, period, req.body.lines ?? [], Number(req.body.dateWindowDays ?? 3), bankScope(req, req.body)
        );
        res.json({ success: true, data });
    } catch (error: unknown) { bankFail(next, error); }
});

router.post('/reconciliation/bank/match', requireRole(...ADMINS), async (req: Request, res: Response, next: NextFunction) => {
    try {
        const period = BankStatementReconciliationService.parsePeriod(req.body ?? {});
        const data = await BankStatementReconciliationService.match(
            req.user!.companyId, req.user!.userId, period, req.body.matches, bankScope(req, req.body)
        );
        res.json({ success: true, data });
    } catch (error: unknown) { bankFail(next, error); }
});

router.post('/reconciliation/bank/unmatch', requireRole(...ADMINS), async (req: Request, res: Response, next: NextFunction) => {
    try {
        const period = BankStatementReconciliationService.parsePeriod(req.body ?? {});
        const data = await BankStatementReconciliationService.unmatch(req.user!.companyId, req.user!.userId, period, req.body.group, req.body.reason, bankScope(req, req.body));
        res.json({ success: true, data });
    } catch (error: unknown) { bankFail(next, error); }
});

router.post('/reconciliation/bank/close', requireRole(...ADMINS), async (req: Request, res: Response, next: NextFunction) => {
    try {
        const period = BankStatementReconciliationService.parsePeriod(req.body ?? {});
        const data = await BankStatementReconciliationService.closePeriod(req.user!.companyId, req.user!.userId, period, req.body, bankScope(req, req.body));
        res.json({ success: true, data });
    } catch (error: unknown) { bankFail(next, error); }
});

router.post('/reconciliation/bank/reopen', requireRole(...ADMINS), async (req: Request, res: Response, next: NextFunction) => {
    try {
        const period = BankStatementReconciliationService.parsePeriod(req.body ?? {});
        const data = await BankStatementReconciliationService.reopenPeriod(req.user!.companyId, req.user!.userId, period, req.body.reason, bankScope(req, req.body));
        res.json({ success: true, data });
    } catch (error: unknown) { bankFail(next, error); }
});

router.post('/reconciliation/bank/export', requireRole(...CASHIERS), async (req: Request, res: Response, next: NextFunction) => {
    try {
        const period = BankStatementReconciliationService.parsePeriod(req.body ?? {});
        const format = req.body.format === 'pdf' ? 'pdf' : 'xlsx';
        const branchId = bankScope(req, req.body);
        const fileBase = `conciliacion-${BankStatementReconciliationService.periodKey(period)}`;
        if (format === 'pdf') {
            const buffer = await BankStatementReconciliationService.exportPdf(req.user!.companyId, period, req.body, branchId);
            res.setHeader('Content-Type', 'application/pdf');
            res.setHeader('Content-Disposition', `attachment; filename="${fileBase}.pdf"`);
            return res.send(buffer);
        }
        const buffer = await BankStatementReconciliationService.exportExcel(req.user!.companyId, period, req.body, branchId);
        res.setHeader('Content-Type', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
        res.setHeader('Content-Disposition', `attachment; filename="${fileBase}.xlsx"`);
        res.send(buffer);
    } catch (error: unknown) { bankFail(next, error); }
});

router.get('/reconciliation/report/:month/:year', requireRole(...CASHIERS), async (req: Request, res: Response, next: NextFunction) => {
    try {
        const companyId = req.user!.companyId;
        const month = parseInt(req.params.month);
        const year = parseInt(req.params.year);
        const branchId = resolveBranchScope(req.user!, req.query.branchId ? parseInt(req.query.branchId as string, 10) : undefined);

        const report = await BankReconciliationService.generateReport(companyId, month, year, branchId);
        res.json({ success: true, data: report });
    } catch (error: unknown) {
        if (error instanceof BranchScopeError) return next(error);
        next({ statusCode: 500, message: getErrorMessage(error) });
    }
});

export default router;
