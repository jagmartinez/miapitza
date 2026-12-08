import { Request, Response, NextFunction } from 'express';
import { SupplierService } from '../services/supplier.service';
import { getErrorMessage } from '../utils/error';
import { buildPagination, parsePagination, sendPaged } from '../utils/pagination';
import { parseOptionalQueryDateFrom, parseOptionalQueryDateTo } from '../utils/date-range';
import { BranchScopeError, resolveBranchScope } from '../utils/branch-scope';

export class SupplierController {

    static async getAll(req: Request, res: Response, next: NextFunction) {
        try {
            const companyId = req.user!.companyId;
            const active = req.query.active !== undefined ? req.query.active === 'true' : undefined;
            const pg = parsePagination(req.query as Record<string, unknown>);
            if (pg) {
                const search = typeof req.query.search === 'string' && req.query.search.trim()
                    ? req.query.search
                    : typeof req.query.q === 'string' ? req.query.q : undefined;
                const supplyType = typeof req.query.supplyType === 'string' ? req.query.supplyType : undefined;
                const { items, total } = await SupplierService.getPaged(companyId, { active, search, supplyType }, pg);
                return sendPaged(res, items, buildPagination(pg.page, pg.limit, total));
            }
            const suppliers = await SupplierService.getAll(companyId, active);
            res.json({
                success: true,
                data: suppliers
            });
        } catch (error: unknown) {
            next({ statusCode: 500, message: getErrorMessage(error) });
        }
    }

    static async getById(req: Request, res: Response, next: NextFunction) {
        try {
            const id = parseInt(req.params.id);
            const companyId = req.user!.companyId;
            const supplier = await SupplierService.getById(id, companyId);
            res.json({
                success: true,
                data: supplier
            });
        } catch (error: unknown) {
            next({ statusCode: 404, message: getErrorMessage(error) });
        }
    }

    static async create(req: Request, res: Response, next: NextFunction) {
        try {
            const companyId = req.user!.companyId;
            const supplier = await SupplierService.create(companyId, req.body);
            res.status(201).json({
                success: true,
                message: 'Proveedor creado exitosamente',
                data: supplier
            });
        } catch (error: unknown) {
            next({ statusCode: 400, message: getErrorMessage(error) });
        }
    }

    static async update(req: Request, res: Response, next: NextFunction) {
        try {
            const id = parseInt(req.params.id);
            const companyId = req.user!.companyId;
            const supplier = await SupplierService.update(id, companyId, req.body);
            res.json({
                success: true,
                message: 'Proveedor actualizado exitosamente',
                data: supplier
            });
        } catch (error: unknown) {
            next({ statusCode: 400, message: getErrorMessage(error) });
        }
    }

    static async getPriceHistory(req: Request, res: Response, next: NextFunction) {
        try {
            const id = parseInt(req.params.id);
            const companyId = req.user!.companyId;
            const filters: NonNullable<Parameters<typeof SupplierService.getPriceHistory>[2]> = {};
            if (req.query.productId) filters.productId = parseInt(req.query.productId as string);
            filters.dateFrom = parseOptionalQueryDateFrom(req.query.dateFrom as string | undefined, req.user!.timezone);
            filters.dateTo = parseOptionalQueryDateTo(req.query.dateTo as string | undefined, req.user!.timezone);
            // Un usuario limitado a una sucursal solo ve las compras de su sucursal.
            const requestedBranch = req.query.branchId ? parseInt(req.query.branchId as string, 10) : undefined;
            filters.branchId = resolveBranchScope(req.user!, Number.isFinite(requestedBranch) ? requestedBranch : undefined);

            const history = await SupplierService.getPriceHistory(id, companyId, filters);
            res.json({ success: true, data: history });
        } catch (error: unknown) {
            if (error instanceof BranchScopeError) return next(error);
            next({ statusCode: 500, message: getErrorMessage(error) });
        }
    }

    static async delete(req: Request, res: Response, next: NextFunction) {
        try {
            const id = parseInt(req.params.id);
            const companyId = req.user!.companyId;
            await SupplierService.delete(id, companyId);
            res.json({
                success: true,
                message: 'Proveedor eliminado exitosamente'
            });
        } catch (error: unknown) {
            next({ statusCode: 400, message: getErrorMessage(error) });
        }
    }
}
