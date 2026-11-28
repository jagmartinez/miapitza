import { Request, Response, NextFunction } from 'express';
import { ProductService, type ProductTypeValue } from '../services/product.service';
import { getErrorMessage } from '../utils/error';
import { buildPagination, parsePagination, sendPaged } from '../utils/pagination';
import { resolveBranchScope, BranchScopeError } from '../utils/branch-scope';

const PRODUCT_TYPES = ['INGREDIENT', 'PRODUCT_FOR_SALE', 'BOTH', 'INTERMEDIATE', 'PACKAGING'] as const;

function firstQueryValue(value: unknown): string | undefined {
    const v = Array.isArray(value) ? value[0] : value;
    return typeof v === 'string' ? v : undefined;
}

export class ProductController {

    static async getAll(req: Request, res: Response, next: NextFunction) {
        try {
            const companyId = req.user!.companyId;
            type ProductFilters = NonNullable<Parameters<typeof ProductService.getAll>[1]>;
            const filters: ProductFilters = {};

            const requestedBranch = req.query.branchId ? parseInt(req.query.branchId as string) : undefined;
            filters.branchId = resolveBranchScope(req.user!, requestedBranch);

            if (req.query.type) {
                // Uno o varios tipos separados por coma (?type=INGREDIENT,BOTH); valores desconocidos se ignoran.
                const types = String(req.query.type)
                    .split(',')
                    .map((t) => t.trim())
                    .filter((t): t is ProductTypeValue => (PRODUCT_TYPES as readonly string[]).includes(t));
                if (types.length === 1) filters.type = types[0];
                else if (types.length > 1) filters.types = Array.from(new Set(types));
            }

            // Búsqueda server-side por nombre o SKU: ?search= o ?q=.
            const rawSearch = firstQueryValue(req.query.search) ?? firstQueryValue(req.query.q);
            if (rawSearch && rawSearch.trim()) filters.search = rawSearch.trim().slice(0, 100);

            if (req.query.warehouseId) {
                const w = parseInt(String(firstQueryValue(req.query.warehouseId)), 10);
                if (Number.isFinite(w) && w > 0) filters.warehouseId = w;
            }

            if (req.query.ids) {
                const ids = String(req.query.ids)
                    .split(',')
                    .map((v) => parseInt(v.trim(), 10))
                    .filter((n) => Number.isFinite(n) && n > 0);
                if (ids.length > 0) filters.ids = Array.from(new Set(ids)).slice(0, 500);
            }

            if (req.query.categoryId) {
                filters.categoryId = parseInt(req.query.categoryId as string);
            }

            if (req.query.storageType) {
                const st = req.query.storageType as string;
                if (st === 'PERISHABLE' || st === 'FROZEN' || st === 'NON_PERISHABLE') {
                    filters.storageType = st;
                }
            }

            if (req.query.active !== undefined) {
                filters.active = req.query.active === 'true';
            }

            if (req.query.page) filters.page = parseInt(req.query.page as string);
            if (req.query.limit) filters.limit = parseInt(req.query.limit as string);
            else if (req.query.pageSize) filters.limit = parseInt(req.query.pageSize as string);

            const result = await ProductService.getAll(companyId, filters);
            res.json({
                success: true,
                data: result.data,
                pagination: result.pagination
            });
        } catch (error: unknown) {
            if (error instanceof BranchScopeError) return next(error);
            next({ statusCode: 500, message: getErrorMessage(error) });
        }
    }

    static async getById(req: Request, res: Response, next: NextFunction) {
        try {
            const id = parseInt(req.params.id);
            const companyId = req.user!.companyId;
            const product = await ProductService.getById(id, companyId);
            res.json({
                success: true,
                data: product
            });
        } catch (error: unknown) {
            next({ statusCode: 404, message: getErrorMessage(error) });
        }
    }

    static async getLowStock(req: Request, res: Response, next: NextFunction) {
        try {
            const companyId = req.user!.companyId;
            const requestedBranch = req.query.branchId ? parseInt(req.query.branchId as string) : undefined;
            const branchId = resolveBranchScope(req.user!, requestedBranch);
            // Opt-in: con page/limit/pageSize pagina en la base de datos y agrega `pagination`.
            const pg = parsePagination(req.query as Record<string, unknown>, { defaultLimit: 25, maxLimit: 500 });
            if (pg) {
                const { items, total } = await ProductService.getLowStockPaged(companyId, pg, branchId);
                return sendPaged(res, items, buildPagination(pg.page, pg.limit, total));
            }
            const products = await ProductService.getLowStock(companyId, branchId);

            res.json({
                success: true,
                data: products
            });
        } catch (error: unknown) {
            if (error instanceof BranchScopeError) return next(error);
            console.error('[ProductController.getLowStock] Error:', error);
            next({ statusCode: 500, message: getErrorMessage(error) });
        }
    }

    static async create(req: Request, res: Response, next: NextFunction) {
        try {
            const companyId = req.user!.companyId;
            const product = await ProductService.create(companyId, req.body, req.user!.userId);
            res.status(201).json({
                success: true,
                message: 'Producto creado exitosamente',
                data: product
            });
        } catch (error: unknown) {
            next({ statusCode: 400, message: getErrorMessage(error) });
        }
    }

    static async update(req: Request, res: Response, next: NextFunction) {
        try {
            const id = parseInt(req.params.id);
            const companyId = req.user!.companyId;
            const product = await ProductService.update(id, companyId, req.body, req.user!.userId);
            res.json({
                success: true,
                message: 'Producto actualizado exitosamente',
                data: product
            });
        } catch (error: unknown) {
            next({ statusCode: 400, message: getErrorMessage(error) });
        }
    }

    static async delete(req: Request, res: Response, next: NextFunction) {
        try {
            const id = parseInt(req.params.id);
            const companyId = req.user!.companyId;
            await ProductService.delete(id, companyId, req.user!.userId);
            res.json({
                success: true,
                message: 'Producto eliminado exitosamente'
            });
        } catch (error: unknown) {
            next({ statusCode: 400, message: getErrorMessage(error) });
        }
    }
}
