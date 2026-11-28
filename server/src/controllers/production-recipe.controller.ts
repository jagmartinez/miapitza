import { Request, Response, NextFunction } from 'express';
import { ProductionRecipeService } from '../services/production-recipe.service';
import { getErrorMessage } from '../utils/error';
import { parsePagination, buildPagination, sendPaged } from '../utils/pagination';

const RECIPE_STATUSES = new Set(['DRAFT', 'ACTIVE', 'INACTIVE']);

export class ProductionRecipeController {
    static async getAll(req: Request, res: Response, next: NextFunction) {
        try {
            const companyId = req.user!.companyId;
            const filters: { productId?: number; status?: string; search?: string } = {};
            if (req.query.productId) filters.productId = parseInt(req.query.productId as string);
            if (req.query.status) filters.status = req.query.status as string;
            if (req.query.search) filters.search = req.query.search as string;

            const pg = parsePagination(req.query);
            if (!pg) {
                const data = await ProductionRecipeService.list(companyId, filters);
                return res.json({ success: true, data });
            }

            // Modo paginado (opt-in): status admite lista separada por comas; `search` o `q`.
            const statuses = typeof req.query.status === 'string'
                ? req.query.status.split(',').map((v) => v.trim()).filter(Boolean)
                : [];
            if (statuses.some((v) => !RECIPE_STATUSES.has(v))) {
                return next({ statusCode: 400, message: 'Estado de receta no válido' });
            }
            const focus = req.query.focus === 'rising' || req.query.focus === 'nocost' ? req.query.focus : undefined;
            const rawSearch = typeof req.query.search === 'string' && req.query.search.trim()
                ? req.query.search
                : typeof req.query.q === 'string' ? req.query.q : '';
            const componentProductId = req.query.componentProductId ? parseInt(req.query.componentProductId as string) : undefined;
            const { items, total, counts, alerts } = await ProductionRecipeService.listPaged(companyId, {
                productId: filters.productId && Number.isFinite(filters.productId) ? filters.productId : undefined,
                statuses,
                search: rawSearch,
                componentProductId: componentProductId && Number.isFinite(componentProductId) ? componentProductId : undefined,
                focus
            }, pg);
            return sendPaged(res, items, buildPagination(pg.page, pg.limit, total), alerts ? { counts, alerts } : { counts });
        } catch (error: unknown) {
            next({ statusCode: 500, message: getErrorMessage(error) });
        }
    }

    static async getById(req: Request, res: Response, next: NextFunction) {
        try {
            const recipe = await ProductionRecipeService.getById(parseInt(req.params.id), req.user!.companyId);
            // Campos aditivos: versión anterior con su costo y recetas vigentes que usan este producto.
            const extras = await ProductionRecipeService.detailExtras(recipe, req.user!.companyId);
            res.json({ success: true, data: { ...recipe, ...extras } });
        } catch (error: unknown) {
            next({ statusCode: 404, message: getErrorMessage(error) });
        }
    }

    static async getByProduct(req: Request, res: Response, next: NextFunction) {
        try {
            const data = await ProductionRecipeService.list(req.user!.companyId, {
                productId: parseInt(req.params.productId)
            });
            res.json({ success: true, data });
        } catch (error: unknown) {
            next({ statusCode: 500, message: getErrorMessage(error) });
        }
    }

    /** Conteo de alertas de costo (al alza / sin costo calculable) sobre todo el catálogo. */
    static async getCostAlerts(req: Request, res: Response, next: NextFunction) {
        try {
            const sets = await ProductionRecipeService.costAlerts(req.user!.companyId);
            res.json({ success: true, data: { rising: sets.rising.length, nocost: sets.noCost.length } });
        } catch (error: unknown) {
            next({ statusCode: 500, message: getErrorMessage(error) });
        }
    }

    static async previewCost(req: Request, res: Response, next: NextFunction) {
        try {
            const data = await ProductionRecipeService.previewCost(req.user!.companyId, req.body);
            res.json({ success: true, data });
        } catch (error: unknown) {
            next({ statusCode: 400, message: getErrorMessage(error) });
        }
    }

    static async create(req: Request, res: Response, next: NextFunction) {
        try {
            const data = await ProductionRecipeService.create(req.user!.companyId, req.body, req.user!.userId);
            res.status(201).json({ success: true, message: 'Receta de producción creada', data });
        } catch (error: unknown) {
            next({ statusCode: 400, message: getErrorMessage(error) });
        }
    }

    static async update(req: Request, res: Response, next: NextFunction) {
        try {
            const data = await ProductionRecipeService.update(
                parseInt(req.params.id), req.user!.companyId, req.body, req.user!.userId
            );
            res.json({ success: true, message: 'Receta actualizada', data });
        } catch (error: unknown) {
            next({ statusCode: 400, message: getErrorMessage(error) });
        }
    }

    static async setStatus(req: Request, res: Response, next: NextFunction) {
        try {
            const status = req.body.status as 'DRAFT' | 'ACTIVE' | 'INACTIVE';
            const data = await ProductionRecipeService.setStatus(
                parseInt(req.params.id), req.user!.companyId, status, req.user!.userId
            );
            res.json({ success: true, message: 'Estado de receta actualizado', data });
        } catch (error: unknown) {
            next({ statusCode: 400, message: getErrorMessage(error) });
        }
    }

    static async createVersion(req: Request, res: Response, next: NextFunction) {
        try {
            const data = await ProductionRecipeService.createNewVersion(
                parseInt(req.params.id), req.user!.companyId, req.user!.userId
            );
            res.status(201).json({ success: true, message: 'Nueva versión creada', data });
        } catch (error: unknown) {
            next({ statusCode: 400, message: getErrorMessage(error) });
        }
    }

    static async remove(req: Request, res: Response, next: NextFunction) {
        try {
            await ProductionRecipeService.remove(parseInt(req.params.id), req.user!.companyId, req.user!.userId);
            res.json({ success: true, message: 'Receta eliminada' });
        } catch (error: unknown) {
            next({ statusCode: 400, message: getErrorMessage(error) });
        }
    }
}
