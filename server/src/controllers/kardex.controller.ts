import { Request, Response, NextFunction } from 'express';
import { KardexService } from '../services/kardex.service';
import { resolveBranchScope, BranchScopeError } from '../utils/branch-scope';
import { parseOptionalQueryDateFrom, parseOptionalQueryDateTo } from '../utils/date-range';
import { buildPagination, parsePagination, sendPaged } from '../utils/pagination';

export class KardexController {
    /**
     * Generate Kardex report for a product
     * GET /api/reports/kardex?productId=1&warehouseId=1&dateFrom=2026-01-01&dateTo=2026-01-31
     */
    static async getKardex(req: Request, res: Response, next: NextFunction) {
        try {
            const companyId = req.user!.companyId;
            const productId = parseInt(req.query.productId as string);
            const warehouseId = req.query.warehouseId ? parseInt(req.query.warehouseId as string) : undefined;
            const requestedBranch = req.query.branchId ? parseInt(req.query.branchId as string) : undefined;
            const branchId = resolveBranchScope(req.user!, requestedBranch);
            const dateFrom = parseOptionalQueryDateFrom(req.query.dateFrom as string | undefined, req.user!.timezone);
            const dateTo = parseOptionalQueryDateTo(req.query.dateTo as string | undefined, req.user!.timezone);
            const type = req.query.type as 'IN' | 'OUT' | 'ADJUSTMENT' | 'TRANSFER' | undefined;

            if (!productId) {
                return res.status(400).json({ error: 'productId es requerido' });
            }

            // Opt-in: con page/limit/pageSize responde { success, data: movimientos de la página,
            // pagination, ...resto del kardex } (orden cronológico asc). Totales, saldo inicial
            // y final son del periodo completo; pageOpeningBalance es el saldo previo a la página.
            const pg = parsePagination(req.query as Record<string, unknown>, { defaultLimit: 50, maxLimit: 500 });
            const kardex = await KardexService.generateKardex(companyId, {
                productId,
                warehouseId,
                branchId,
                dateFrom,
                dateTo,
                type
            }, pg ?? undefined);

            if (pg) {
                const { movements, total, ...rest } = kardex as typeof kardex & { total?: number };
                return sendPaged(res, movements, buildPagination(pg.page, pg.limit, total ?? movements.length), rest);
            }

            res.json(kardex);
        } catch (error: unknown) {
            if (error instanceof BranchScopeError) {
                return res.status(error.statusCode).json({ error: error.message });
            }
            console.error('[KardexController] Error getting kardex:', error);
            next(error);
        }
    }

    /**
     * Generate Kardex summary for multiple products
     * GET /api/reports/kardex/summary?warehouseId=1&categoryId=1
     */
    static async getKardexSummary(req: Request, res: Response, next: NextFunction) {
        try {
            const companyId = req.user!.companyId;
            const warehouseId = req.query.warehouseId ? parseInt(req.query.warehouseId as string) : undefined;
            const categoryId = req.query.categoryId ? parseInt(req.query.categoryId as string) : undefined;
            const requestedBranch = req.query.branchId ? parseInt(req.query.branchId as string) : undefined;
            const branchId = resolveBranchScope(req.user!, requestedBranch);
            const dateFrom = parseOptionalQueryDateFrom(req.query.dateFrom as string | undefined, req.user!.timezone);
            const dateTo = parseOptionalQueryDateTo(req.query.dateTo as string | undefined, req.user!.timezone);

            const summary = await KardexService.generateKardexSummary(companyId, {
                warehouseId,
                categoryId,
                branchId,
                dateFrom,
                dateTo
            });

            res.json(summary);
        } catch (error: unknown) {
            if (error instanceof BranchScopeError) {
                return res.status(error.statusCode).json({ error: error.message });
            }
            console.error('[KardexController] Error getting kardex summary:', error);
            next(error);
        }
    }

    /**
     * Export Kardex to Excel
     * GET /api/reports/kardex/export?productId=1&warehouseId=1
     */
    static async exportKardex(req: Request, res: Response, next: NextFunction) {
        try {
            const companyId = req.user!.companyId;
            const productId = parseInt(req.query.productId as string);
            const warehouseId = req.query.warehouseId ? parseInt(req.query.warehouseId as string) : undefined;
            const requestedBranch = req.query.branchId ? parseInt(req.query.branchId as string) : undefined;
            const branchId = resolveBranchScope(req.user!, requestedBranch);
            const dateFrom = parseOptionalQueryDateFrom(req.query.dateFrom as string | undefined, req.user!.timezone);
            const dateTo = parseOptionalQueryDateTo(req.query.dateTo as string | undefined, req.user!.timezone);

            if (!productId) {
                return res.status(400).json({ error: 'productId es requerido' });
            }

            const buffer = await KardexService.exportToExcel(companyId, {
                productId,
                warehouseId,
                branchId,
                dateFrom,
                dateTo
            });

            // Get product name for filename
            const kardex = await KardexService.generateKardex(companyId, { productId });
            const filename = `Kardex_${kardex.product.name.replace(/\s+/g, '_')}_${new Date().toISOString().split('T')[0]}.xlsx`;

            res.setHeader('Content-Type', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
            res.setHeader('Content-Disposition', `attachment; filename="${filename}"`);
            res.send(buffer);
        } catch (error: unknown) {
            console.error('[KardexController] Error exporting kardex:', error);
            next(error);
        }
    }
}
