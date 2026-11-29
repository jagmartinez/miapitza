import { Request, Response, NextFunction } from 'express';
import { ProductionReportService } from '../services/production-report.service';
import { getErrorMessage } from '../utils/error';
import { resolveBranchScope, BranchScopeError } from '../utils/branch-scope';
import { parseOptionalQueryDateFrom, parseOptionalQueryDateTo } from '../utils/date-range';
import { parsePagination, buildPagination, sendPaged } from '../utils/pagination';

type RowsReport = { items: unknown[]; summary?: unknown };

export class ProductionReportController {
    private static parseFilters(req: Request) {
        const requested = req.query.branchId ? parseInt(req.query.branchId as string) : undefined;
        return {
            branchId: resolveBranchScope(req.user!, requested),
            dateFrom: parseOptionalQueryDateFrom(req.query.dateFrom as string | undefined, req.user!.timezone),
            dateTo: parseOptionalQueryDateTo(req.query.dateTo as string | undefined, req.user!.timezone),
            productId: req.query.productId ? parseInt(req.query.productId as string) : undefined,
            warehouseId: req.query.warehouseId ? parseInt(req.query.warehouseId as string) : undefined,
            status: req.query.status as string | undefined
        };
    }

    private static handle(res: Response, next: NextFunction, fn: () => Promise<unknown>) {
        fn()
            .then((data) => res.json({ success: true, data }))
            .catch((error: unknown) => {
                if (error instanceof BranchScopeError) return next(error);
                next({ statusCode: 400, message: getErrorMessage(error) });
            });
    }

    /**
     * Reportes de filas con paginación opt-in (page/limit/pageSize). Sin ellos responde la forma de
     * siempre `{ success, data: { summary?, items } }`. Paginado: `{ success, data: items de la página,
     * pagination, summary }` donde `summary` sigue calculado sobre el rango completo.
     * Las filas se agregan/validan en memoria sobre todo el rango (los totales lo exigen) y se recorta la página.
     */
    private static handleRows(req: Request, res: Response, next: NextFunction, fn: () => Promise<RowsReport>) {
        const page = parsePagination(req.query);
        if (!page) return ProductionReportController.handle(res, next, fn);
        fn()
            .then((report) => {
                const { items, ...extra } = report;
                return sendPaged(
                    res,
                    items.slice(page.skip, page.skip + page.take),
                    buildPagination(page.page, page.limit, items.length),
                    extra
                );
            })
            .catch((error: unknown) => {
                if (error instanceof BranchScopeError) return next(error);
                next({ statusCode: 400, message: getErrorMessage(error) });
            });
    }

    static getProductions(req: Request, res: Response, next: NextFunction) {
        ProductionReportController.withFilters(req, next, (f) =>
            ProductionReportController.handleRows(req, res, next, () => ProductionReportService.getProductions(req.user!.companyId, f)));
    }

    static getInputConsumption(req: Request, res: Response, next: NextFunction) {
        ProductionReportController.withFilters(req, next, (f) =>
            ProductionReportController.handleRows(req, res, next, () => ProductionReportService.getInputConsumption(req.user!.companyId, f)));
    }

    static getPlanVsReal(req: Request, res: Response, next: NextFunction) {
        ProductionReportController.withFilters(req, next, (f) =>
            ProductionReportController.handleRows(req, res, next, () => ProductionReportService.getPlanVsReal(req.user!.companyId, f)));
    }

    static getProducedKardex(req: Request, res: Response, next: NextFunction) {
        ProductionReportController.withFilters(req, next, (f) =>
            ProductionReportController.handleRows(req, res, next, () => ProductionReportService.getProducedKardex(req.user!.companyId, f)));
    }

    /** Rentabilidad: paginado en BD (productos por nombre asc, id asc); `summary.products` = total. */
    static getProfitability(req: Request, res: Response, next: NextFunction) {
        ProductionReportController.withFilters(req, next, (f) => {
            const pg = parsePagination(req.query);
            if (!pg) {
                return ProductionReportController.handle(res, next, () => ProductionReportService.getProfitability(req.user!.companyId, f));
            }
            ProductionReportService.getProfitabilityPaged(req.user!.companyId, f, pg)
                .then(({ items, total, summary }) => sendPaged(res, items, buildPagination(pg.page, pg.limit, total), { summary }))
                .catch((error: unknown) => {
                    if (error instanceof BranchScopeError) return next(error);
                    next({ statusCode: 400, message: getErrorMessage(error) });
                });
        });
    }

    /** parseFilters puede lanzar (fecha inválida, sucursal fuera de alcance): se pasa a next tal cual, como antes. */
    private static withFilters(
        req: Request,
        next: NextFunction,
        run: (f: ReturnType<typeof ProductionReportController.parseFilters>) => void
    ) {
        let f: ReturnType<typeof ProductionReportController.parseFilters>;
        try {
            f = ProductionReportController.parseFilters(req);
        } catch (error: unknown) {
            return next(error);
        }
        run(f);
    }

    static getTraceability(req: Request, res: Response, next: NextFunction) {
        const orderId = parseInt(req.params.orderId);
        ProductionReportController.handle(res, next, async () => ProductionReportService.getTraceability(
            req.user!.companyId,
            orderId,
            resolveBranchScope(req.user!)
        ));
    }

    static getDashboard(req: Request, res: Response, next: NextFunction) {
        ProductionReportController.withFilters(req, next, (f) =>
            ProductionReportController.handle(res, next, () => ProductionReportService.getDashboard(req.user!.companyId, f)));
    }
}
