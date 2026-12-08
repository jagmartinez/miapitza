import { Request, Response, NextFunction } from 'express';
import prisma from '../utils/prisma';
import { BranchScopeError, resolveBranchScope } from '../utils/branch-scope';
import { parseOptionalQueryDateFrom, parseOptionalQueryDateTo } from '../utils/date-range';
import { getErrorMessage } from '../utils/error';
import { getZonedDayBounds, getZonedDayStartOffset } from '../utils/timezone';
import {
    DEFAULT_PRICE_ALERT_THRESHOLD,
    SupplierPriceIntelService,
    localDayKey,
    type PriceIntelFilters,
} from '../services/supplier-price-intel.service';

const XLSX_MIME = 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet';

const positiveInt = (value: unknown): number | undefined => {
    const n = typeof value === 'number' ? value : typeof value === 'string' ? parseInt(value, 10) : NaN;
    return Number.isFinite(n) && n > 0 ? n : undefined;
};

/** Período por defecto cuando no llegan fechas (mismo valor que el cliente). */
export const DEFAULT_PRICE_INTEL_DAYS = 90;
/** Rango máximo consultable: acota lo que se trae y procesa en memoria (y el Excel). */
export const MAX_PRICE_INTEL_DAYS = 731;
const DAY_MS = 24 * 60 * 60 * 1000;

export class PriceIntelRangeError extends Error {
    readonly statusCode = 400;
}

/**
 * Período siempre acotado: sin fechas = últimos 90 días (zona del usuario); con una sola
 * fecha se completa la otra; más de 2 años se rechaza.
 */
export function resolvePriceIntelPeriod(
    rawFrom: string | undefined,
    rawTo: string | undefined,
    timeZone: string,
    now: Date = new Date(),
): { dateFrom: Date; dateTo: Date } {
    const parsedFrom = parseOptionalQueryDateFrom(rawFrom || undefined, timeZone);
    const parsedTo = parseOptionalQueryDateTo(rawTo || undefined, timeZone);
    const dateTo = parsedTo ?? getZonedDayBounds(timeZone, now).endInclusive;
    const dateFrom = parsedFrom
        ?? (parsedTo
            ? new Date(parsedTo.getTime() - DEFAULT_PRICE_INTEL_DAYS * DAY_MS + 1)
            : getZonedDayStartOffset(timeZone, -(DEFAULT_PRICE_INTEL_DAYS - 1), now));
    if (dateFrom > dateTo) throw new PriceIntelRangeError('La fecha inicial no puede ser posterior a la fecha final');
    if (dateTo.getTime() - dateFrom.getTime() > MAX_PRICE_INTEL_DAYS * DAY_MS) {
        throw new PriceIntelRangeError('El período no puede superar 2 años');
    }
    return { dateFrom, dateTo };
}

/** Filtros comunes: proveedor (ruta o query), producto, sucursal con scope y período. */
export function parsePriceIntelFilters(req: Request): PriceIntelFilters {
    const user = req.user!;
    const thresholdRaw = typeof req.query.threshold === 'string' ? Number(req.query.threshold) : NaN;
    const period = resolvePriceIntelPeriod(
        req.query.dateFrom as string | undefined,
        req.query.dateTo as string | undefined,
        user.timezone || 'UTC',
    );
    return {
        supplierId: positiveInt(req.params.id) ?? positiveInt(req.query.supplierId),
        productId: positiveInt(req.query.productId),
        branchId: resolveBranchScope(user, positiveInt(req.query.branchId)),
        dateFrom: period.dateFrom,
        dateTo: period.dateTo,
        threshold: Number.isFinite(thresholdRaw) && thresholdRaw >= 0 && thresholdRaw <= 1000
            ? thresholdRaw
            : DEFAULT_PRICE_ALERT_THRESHOLD,
    };
}

const asciiFilename = (text: string) =>
    text.normalize('NFD').replace(/[̀-ͯ]/g, '').replace(/[^A-Za-z0-9_-]+/g, '_').replace(/^_+|_+$/g, '') || 'proveedor';

async function supplierName(id: number, companyId: number): Promise<string | null> {
    const supplier = await prisma.supplier.findFirst({ where: { id, companyId }, select: { name: true } });
    return supplier?.name ?? null;
}

function forward(error: unknown, next: NextFunction) {
    if (error instanceof BranchScopeError) return next(error);
    if (error instanceof PriceIntelRangeError) return next({ statusCode: 400, message: error.message });
    return next({ statusCode: 500, message: getErrorMessage(error) });
}

export class SupplierPriceIntelController {
    /** GET /suppliers/price-intel/summary y /suppliers/:id/price-history/summary */
    static async summary(req: Request, res: Response, next: NextFunction) {
        try {
            const companyId = req.user!.companyId;
            const filters = parsePriceIntelFilters(req);
            if (filters.supplierId && !(await supplierName(filters.supplierId, companyId))) {
                return next({ statusCode: 404, message: 'Proveedor no encontrado' });
            }
            const data = await SupplierPriceIntelService.getSummary(companyId, filters);
            res.json({ success: true, data });
        } catch (error: unknown) {
            forward(error, next);
        }
    }

    /**
     * GET /suppliers/:id/price-history/rows — detalle de compras recibidas del proveedor,
     * con el mismo scope de sucursal y filtros que el resumen (y variación vs compra anterior).
     */
    static async rows(req: Request, res: Response, next: NextFunction) {
        try {
            const companyId = req.user!.companyId;
            const filters = parsePriceIntelFilters(req);
            if (!filters.supplierId || !(await supplierName(filters.supplierId, companyId))) {
                return next({ statusCode: 404, message: 'Proveedor no encontrado' });
            }
            const rows = await SupplierPriceIntelService.getRowsWithVariation(companyId, filters);
            res.json({ success: true, data: rows });
        } catch (error: unknown) {
            forward(error, next);
        }
    }

    /** GET /suppliers/price-intel/export y /suppliers/:id/price-history/export */
    static async exportExcel(req: Request, res: Response, next: NextFunction) {
        try {
            const companyId = req.user!.companyId;
            const filters = parsePriceIntelFilters(req);
            let label = 'Todos_los_proveedores';
            let title = 'Historial de precios · Todos los proveedores';
            if (filters.supplierId) {
                const name = await supplierName(filters.supplierId, companyId);
                if (!name) return next({ statusCode: 404, message: 'Proveedor no encontrado' });
                label = asciiFilename(name);
                title = `Historial de precios · ${name}`;
            }
            const timeZone = req.user!.timezone || 'UTC';
            const buffer = await SupplierPriceIntelService.exportToExcel(companyId, filters, title, timeZone);
            const day = localDayKey(new Date(), timeZone);
            res.setHeader('Content-Type', XLSX_MIME);
            res.setHeader('Content-Disposition', `attachment; filename="Historial_precios_${label}_${day}.xlsx"`);
            res.send(buffer);
        } catch (error: unknown) {
            forward(error, next);
        }
    }
}
