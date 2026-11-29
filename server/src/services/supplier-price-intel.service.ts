import ExcelJS from 'exceljs';
import type { Prisma } from '@prisma/client';
import prisma from '../utils/prisma';
import { getZonedParts, zonedDateKey } from '../utils/timezone';

/**
 * Inteligencia de precios de compra (proveedores).
 *
 * Todo precio se compara en la unidad base del producto (baseCost/baseQuantity),
 * igual que el historial de precios: comparar unidades de compra mezcladas
 * (caja vs kg) haría que cualquier variación carezca de sentido.
 */

export const DEFAULT_PRICE_ALERT_THRESHOLD = 10;
const PARETO_CUTOFF = 80;
const PRICED_STATUSES = ['RECEIVED', 'PARTIALLY_RECEIVED'] as const;

export interface PriceIntelFilters {
    /** Sin proveedor = todos los proveedores de la compañía. */
    supplierId?: number;
    productId?: number;
    branchId?: number;
    dateFrom?: Date;
    dateTo?: Date;
    /** Umbral de alza (%) para alertas. */
    threshold?: number;
}

export interface PriceRow {
    itemId: number;
    date: Date;
    purchaseOrderId: number;
    supplierId: number;
    supplierName: string;
    branchName: string | null;
    productId: number;
    productName: string;
    productSku: string | null;
    /** Unidad base en la que se expresan quantity/unitCost. */
    unit: string;
    quantity: number;
    unitCost: number;
    subtotal: number;
}

export interface SupplierRef {
    supplierId: number;
    supplierName: string;
    price: number;
    date: string;
}

export interface ProductPriceIntel {
    productId: number;
    productName: string;
    productSku: string | null;
    unit: string;
    purchases: number;
    quantity: number;
    spend: number;
    sharePct: number;
    cumulativeSharePct: number;
    /** A = productos que concentran el 80 % del gasto (Pareto). */
    paretoClass: 'A' | 'B';
    lastPrice: number;
    lastDate: string;
    lastSupplierId: number;
    lastSupplierName: string;
    firstPrice: number;
    avgPrice: number;
    minPrice: number;
    maxPrice: number;
    /** Último precio vs promedio ponderado del mismo proveedor (null con una sola compra suya). */
    varVsAvgPct: number | null;
    /** Último vs primer precio de cada proveedor, ponderado por gasto (sin efecto mezcla). */
    inflationPct: number | null;
    volatilityPct: number | null;
    /** Proveedor con el último precio más bajo del período (incluye al actual). */
    cheapestSupplier: SupplierRef;
    /** Mejor precio de un proveedor distinto al de la última compra. */
    bestAlternative: SupplierRef | null;
    /** (último precio - mejor alternativa) × cantidad comprada; null sin alternativa. */
    potentialSavings: number | null;
    alerts: { strongIncrease: boolean; pricierThanAlternative: boolean };
}

export interface PriceIntelKpis {
    totalSpend: number;
    previousSpend: number | null;
    spendChangePct: number | null;
    paretoProducts: number;
    productsCount: number;
    weightedInflationPct: number | null;
    productsWithTrend: number;
    potentialSavings: number;
    savingsPctOfSpend: number | null;
    productsWithSavings: number;
    productsAboveThreshold: number;
    threshold: number;
}

export interface PriceIntelSummary {
    period: { dateFrom: string | null; dateTo: string | null };
    kpis: PriceIntelKpis;
    products: ProductPriceIntel[];
}

const round = (value: number, decimals = 6) => {
    const f = 10 ** decimals;
    return Math.round(value * f) / f;
};
const pct = (part: number, base: number): number | null => (base > 0 ? round(((part - base) / base) * 100, 2) : null);

const chronological = (a: PriceRow, b: PriceRow) =>
    a.date.getTime() - b.date.getTime() || a.purchaseOrderId - b.purchaseOrderId || a.itemId - b.itemId;

/** Último precio de cada proveedor para un producto (filas ya ordenadas cronológicamente). */
function latestBySupplier(rows: PriceRow[]): Map<number, SupplierRef> {
    const map = new Map<number, SupplierRef>();
    for (const r of rows) {
        map.set(r.supplierId, { supplierId: r.supplierId, supplierName: r.supplierName, price: r.unitCost, date: r.date.toISOString() });
    }
    return map;
}

/**
 * Calcula los indicadores por producto y los KPIs del período.
 * @param focusRows compras analizadas (del proveedor o de todos).
 * @param marketRows compras de cualquier proveedor de los mismos productos y período,
 *                   para buscar alternativas más baratas. Puede incluir focusRows.
 */
export function computePriceIntel(
    focusRows: PriceRow[],
    marketRows: PriceRow[],
    options: { threshold?: number; previousSpend?: number | null; dateFrom?: Date; dateTo?: Date } = {},
): PriceIntelSummary {
    const threshold = options.threshold ?? DEFAULT_PRICE_ALERT_THRESHOLD;
    const byProduct = new Map<number, PriceRow[]>();
    for (const r of [...focusRows].sort(chronological)) {
        const list = byProduct.get(r.productId) ?? [];
        list.push(r);
        byProduct.set(r.productId, list);
    }
    const marketByProduct = new Map<number, PriceRow[]>();
    const seenMarket = new Set<number>();
    for (const r of [...marketRows, ...focusRows].sort(chronological)) {
        if (seenMarket.has(r.itemId)) continue;
        seenMarket.add(r.itemId);
        const list = marketByProduct.get(r.productId) ?? [];
        list.push(r);
        marketByProduct.set(r.productId, list);
    }

    const products: ProductPriceIntel[] = [];
    for (const [productId, rows] of byProduct) {
        const first = rows[0];
        const last = rows[rows.length - 1];
        const quantity = rows.reduce((s, r) => s + r.quantity, 0);
        const spend = rows.reduce((s, r) => s + r.subtotal, 0);
        const weighted = rows.reduce((s, r) => s + r.quantity * r.unitCost, 0);
        const prices = rows.map((r) => r.unitCost);
        const mean = prices.reduce((s, p) => s + p, 0) / prices.length;
        const avgPrice = quantity > 0 ? weighted / quantity : mean;
        const multiple = rows.length > 1;
        const variance = prices.reduce((s, p) => s + (p - mean) ** 2, 0) / prices.length;

        const latest = latestBySupplier(marketByProduct.get(productId) ?? rows);
        latest.set(last.supplierId, { supplierId: last.supplierId, supplierName: last.supplierName, price: last.unitCost, date: last.date.toISOString() });
        let cheapest: SupplierRef | null = null;
        let bestAlternative: SupplierRef | null = null;
        for (const ref of latest.values()) {
            if (!cheapest || ref.price < cheapest.price) cheapest = ref;
            if (ref.supplierId !== last.supplierId && (!bestAlternative || ref.price < bestAlternative.price)) bestAlternative = ref;
        }
        // Solo la cantidad comprada al proveedor actual podría haberse comprado más barata
        // (en la vista global no se cuenta lo ya comprado al proveedor alternativo).
        const lastSupplierQty = rows.reduce((s, r) => s + (r.supplierId === last.supplierId ? r.quantity : 0), 0);
        const potentialSavings = bestAlternative
            ? round(Math.max(0, last.unitCost - bestAlternative.price) * lastSupplierQty, 2)
            : null;

        // Inflación y variación por par producto+proveedor: en la vista global, pasar de un
        // proveedor barato a uno caro no es «inflación» (ese efecto mezcla ya lo marca
        // pricierThanAlternative). La inflación se pondera por el gasto de cada proveedor.
        const bySupplier = new Map<number, PriceRow[]>();
        for (const r of rows) {
            const list = bySupplier.get(r.supplierId) ?? [];
            list.push(r);
            bySupplier.set(r.supplierId, list);
        }
        let inflationWeighted = 0;
        let inflationSpend = 0;
        for (const list of bySupplier.values()) {
            if (list.length < 2) continue;
            const change = pct(list[list.length - 1].unitCost, list[0].unitCost);
            const supplierSpend = list.reduce((s, r) => s + r.subtotal, 0);
            if (change === null || supplierSpend <= 0) continue;
            inflationWeighted += change * supplierSpend;
            inflationSpend += supplierSpend;
        }
        const inflationPct = inflationSpend > 0 ? round(inflationWeighted / inflationSpend, 2) : null;
        const lastSupplierRows = bySupplier.get(last.supplierId) ?? [last];
        const lastSupplierQtyTotal = lastSupplierRows.reduce((s, r) => s + r.quantity, 0);
        const lastSupplierAvg = lastSupplierQtyTotal > 0
            ? lastSupplierRows.reduce((s, r) => s + r.quantity * r.unitCost, 0) / lastSupplierQtyTotal
            : lastSupplierRows.reduce((s, r) => s + r.unitCost, 0) / lastSupplierRows.length;
        const varVsAvgPct = lastSupplierRows.length > 1 ? pct(last.unitCost, lastSupplierAvg) : null;
        products.push({
            productId,
            productName: last.productName,
            productSku: last.productSku,
            unit: last.unit,
            purchases: rows.length,
            quantity: round(quantity, 4),
            spend: round(spend, 2),
            sharePct: 0,
            cumulativeSharePct: 0,
            paretoClass: 'B',
            lastPrice: last.unitCost,
            lastDate: last.date.toISOString(),
            lastSupplierId: last.supplierId,
            lastSupplierName: last.supplierName,
            firstPrice: first.unitCost,
            avgPrice: round(avgPrice),
            minPrice: Math.min(...prices),
            maxPrice: Math.max(...prices),
            varVsAvgPct,
            inflationPct,
            volatilityPct: multiple && mean > 0 ? round((Math.sqrt(variance) / mean) * 100, 2) : null,
            cheapestSupplier: cheapest as SupplierRef,
            bestAlternative,
            potentialSavings,
            alerts: {
                strongIncrease: (inflationPct ?? -Infinity) > threshold || (varVsAvgPct ?? -Infinity) > threshold,
                pricierThanAlternative: (potentialSavings ?? 0) > 0,
            },
        });
    }

    products.sort((a, b) => b.spend - a.spend || a.productName.localeCompare(b.productName));
    const totalSpend = round(products.reduce((s, p) => s + p.spend, 0), 2);
    let cumulative = 0;
    for (const p of products) {
        const before = cumulative;
        p.sharePct = totalSpend > 0 ? round((p.spend / totalSpend) * 100, 2) : 0;
        cumulative += p.sharePct;
        p.cumulativeSharePct = round(Math.min(cumulative, 100), 2);
        // El producto que cruza el 80 % también es clase A.
        p.paretoClass = totalSpend > 0 && before < PARETO_CUTOFF ? 'A' : 'B';
    }

    const trend = products.filter((p) => p.inflationPct !== null);
    const trendSpend = trend.reduce((s, p) => s + p.spend, 0);
    const potentialSavings = round(products.reduce((s, p) => s + (p.potentialSavings ?? 0), 0), 2);
    const previousSpend = options.previousSpend ?? null;

    return {
        period: {
            dateFrom: options.dateFrom ? options.dateFrom.toISOString() : null,
            dateTo: options.dateTo ? options.dateTo.toISOString() : null,
        },
        kpis: {
            totalSpend,
            previousSpend,
            spendChangePct: previousSpend !== null ? pct(totalSpend, previousSpend) : null,
            paretoProducts: products.filter((p) => p.paretoClass === 'A').length,
            productsCount: products.length,
            weightedInflationPct: trendSpend > 0
                ? round(trend.reduce((s, p) => s + (p.inflationPct as number) * p.spend, 0) / trendSpend, 2)
                : null,
            productsWithTrend: trend.length,
            potentialSavings,
            savingsPctOfSpend: totalSpend > 0 ? round((potentialSavings / totalSpend) * 100, 2) : null,
            productsWithSavings: products.filter((p) => p.alerts.pricierThanAlternative).length,
            productsAboveThreshold: products.filter((p) => p.alerts.strongIncrease).length,
            threshold,
        },
        products,
    };
}

/** Variación % de cada compra frente a la compra anterior del mismo producto y proveedor. */
export function withPreviousVariation(rows: PriceRow[]): Array<PriceRow & { variationPct: number | null }> {
    const lastPrice = new Map<string, number>();
    const result = [...rows].sort(chronological).map((r) => {
        const key = `${r.productId}:${r.supplierId}`;
        const previous = lastPrice.get(key);
        lastPrice.set(key, r.unitCost);
        return { ...r, variationPct: previous !== undefined ? pct(r.unitCost, previous) : null };
    });
    return result.reverse();
}

/**
 * Solo cuenta lo que llegó: una OC recibida completa (sin cierre de saldo) usa lo pedido;
 * una parcial o con saldo cerrado (receivingClosedAt) usa receivedQuantity y excluye
 * las líneas que no se recibieron.
 */
const RECEIVED_LINES: Prisma.PurchaseOrderItemWhereInput = {
    OR: [
        { purchaseOrder: { status: 'RECEIVED', receivingClosedAt: null } },
        { receivedQuantity: { gt: 0 } },
    ],
};

function buildWhere(companyId: number, filters: PriceIntelFilters, range: { from?: Date; to?: Date }): Prisma.PurchaseOrderItemWhereInput {
    return {
        ...RECEIVED_LINES,
        ...(filters.productId ? { productId: filters.productId } : {}),
        purchaseOrder: {
            companyId,
            status: { in: [...PRICED_STATUSES] },
            ...(filters.supplierId ? { supplierId: filters.supplierId } : {}),
            ...(filters.branchId ? { branchId: filters.branchId } : {}),
            ...(range.from || range.to
                ? { date: { ...(range.from ? { gte: range.from } : {}), ...(range.to ? { lte: range.to } : {}) } }
                : {}),
        },
    };
}

const ROW_INCLUDE = {
    product: { select: { id: true, name: true, sku: true, unit: true, baseUnit: { select: { abbreviation: true } } } },
    purchaseOrder: {
        select: {
            id: true, date: true, supplierId: true, status: true, receivingClosedAt: true,
            supplier: { select: { name: true } },
            branch: { select: { name: true } },
        },
    },
} satisfies Prisma.PurchaseOrderItemInclude;

type RawItem = Prisma.PurchaseOrderItemGetPayload<{ include: typeof ROW_INCLUDE }>;

type Num = Prisma.Decimal | number | null | undefined;
interface QuantityFields {
    quantity: Num;
    cost: Num;
    subtotal?: Num;
    receivedQuantity?: Num;
    conversionFactor?: Num;
    baseQuantity?: Num;
}

const has = (value: Num): value is Prisma.Decimal | number => value !== null && value !== undefined;

/** true si la línea debe medirse por lo recibido (OC parcial o con saldo cerrado). */
export const usesReceived = (order: { status: string; receivingClosedAt: Date | null }) =>
    order.status !== 'RECEIVED' || order.receivingClosedAt !== null;

/** Cantidad en unidad base y gasto efectivos de la línea (lo pedido o lo recibido). */
export function effectiveLine(item: QuantityFields, received: boolean): { baseQuantity: number; spend: number } {
    const ordered = Number(item.quantity ?? 0);
    const factor = has(item.conversionFactor) && Number(item.conversionFactor) > 0
        ? Number(item.conversionFactor)
        : has(item.baseQuantity) && ordered > 0
            ? Number(item.baseQuantity) / ordered
            : 1;
    if (received) {
        const quantity = Number(item.receivedQuantity ?? 0);
        return { baseQuantity: quantity * factor, spend: quantity * Number(item.cost ?? 0) };
    }
    return {
        baseQuantity: has(item.baseQuantity) ? Number(item.baseQuantity) : ordered * factor,
        spend: has(item.subtotal) ? Number(item.subtotal) : ordered * Number(item.cost ?? 0),
    };
}

function toRow(item: RawItem): PriceRow {
    const line = effectiveLine(item, usesReceived(item.purchaseOrder));
    const quantity = round(line.baseQuantity);
    const unitCost = Number(item.baseCost ?? item.cost);
    const subtotal = round(line.spend);
    return {
        itemId: item.id,
        date: item.purchaseOrder.date,
        purchaseOrderId: item.purchaseOrder.id,
        supplierId: item.purchaseOrder.supplierId,
        supplierName: item.purchaseOrder.supplier?.name ?? `Proveedor ${item.purchaseOrder.supplierId}`,
        branchName: item.purchaseOrder.branch?.name ?? null,
        productId: item.product.id,
        productName: item.product.name,
        productSku: item.product.sku ?? null,
        unit: item.product.baseUnit?.abbreviation || item.product.unit,
        quantity,
        unitCost,
        subtotal,
    };
}

export class SupplierPriceIntelService {
    /** Compras con precio (recibidas total o parcialmente) según filtros, en unidad base. */
    static async getRows(companyId: number, filters: PriceIntelFilters): Promise<PriceRow[]> {
        const items = await prisma.purchaseOrderItem.findMany({
            where: buildWhere(companyId, filters, { from: filters.dateFrom, to: filters.dateTo }),
            include: ROW_INCLUDE,
            orderBy: [{ purchaseOrder: { date: 'desc' } }, { id: 'desc' }],
        });
        return items.map(toRow);
    }

    /** Detalle de compras con la variación vs la compra anterior del mismo producto y proveedor. */
    static async getRowsWithVariation(companyId: number, filters: PriceIntelFilters) {
        return withPreviousVariation(await this.getRows(companyId, filters));
    }

    /** Gasto recibido en un rango: suma en BD para OC completas, recibido × costo para parciales. */
    static async spendBetween(companyId: number, filters: PriceIntelFilters, from: Date, to: Date): Promise<number> {
        const where = buildWhere(companyId, filters, { from, to });
        const [full, partial] = await Promise.all([
            prisma.purchaseOrderItem.aggregate({
                where: { AND: [where, { purchaseOrder: { status: 'RECEIVED', receivingClosedAt: null } }] },
                _sum: { subtotal: true },
            }),
            prisma.purchaseOrderItem.findMany({
                where: {
                    AND: [where, { receivedQuantity: { gt: 0 } }, {
                        OR: [
                            { purchaseOrder: { status: 'PARTIALLY_RECEIVED' } },
                            { purchaseOrder: { receivingClosedAt: { not: null } } },
                        ],
                    }],
                },
                select: { receivedQuantity: true, cost: true },
            }),
        ]);
        const fullSpend = Number(full._sum.subtotal ?? 0);
        const partialSpend = partial.reduce((s, r) => s + Number(r.receivedQuantity) * Number(r.cost), 0);
        return round(fullSpend + partialSpend, 2);
    }

    static async getSummary(companyId: number, filters: PriceIntelFilters): Promise<PriceIntelSummary> {
        const focusRows = await this.getRows(companyId, filters);
        return this.summarize(companyId, filters, focusRows);
    }

    static async summarize(companyId: number, filters: PriceIntelFilters, focusRows: PriceRow[]): Promise<PriceIntelSummary> {
        // Alternativas: mismos productos y período, cualquier otro proveedor (misma compañía/sucursal).
        let marketRows: PriceRow[] = focusRows;
        const productIds = [...new Set(focusRows.map((r) => r.productId))];
        if (filters.supplierId && productIds.length > 0) {
            const others = await prisma.purchaseOrderItem.findMany({
                where: {
                    ...buildWhere(companyId, { ...filters, supplierId: undefined }, { from: filters.dateFrom, to: filters.dateTo }),
                    productId: { in: productIds },
                    NOT: { purchaseOrder: { supplierId: filters.supplierId } },
                },
                include: ROW_INCLUDE,
            });
            marketRows = [...focusRows, ...others.map(toRow)];
        }

        // Gasto del período anterior de igual duración (contexto del KPI de gasto).
        let previousSpend: number | null = null;
        if (filters.dateFrom && filters.dateTo && filters.dateTo > filters.dateFrom) {
            const span = filters.dateTo.getTime() - filters.dateFrom.getTime();
            const to = new Date(filters.dateFrom.getTime() - 1);
            const from = new Date(to.getTime() - span);
            previousSpend = await this.spendBetween(companyId, filters, from, to);
        }

        return computePriceIntel(focusRows, marketRows, {
            threshold: filters.threshold,
            previousSpend,
            dateFrom: filters.dateFrom,
            dateTo: filters.dateTo,
        });
    }

    static async exportToExcel(companyId: number, filters: PriceIntelFilters, title: string, timeZone = 'UTC'): Promise<Buffer> {
        const rows = await this.getRows(companyId, filters);
        const summary = await this.summarize(companyId, filters, rows);
        return buildPriceHistoryWorkbook(rows, summary, { title, includeSupplier: !filters.supplierId, timeZone });
    }
}

const MONEY_FMT = '#,##0.00####';
const QTY_FMT = '#,##0.###';
const PCT_FMT = '0.0%';
const fraction = (value: number | null) => (value === null ? null : value / 100);

/**
 * Fecha calendario local (zona del usuario) como medianoche UTC: exceljs serializa
 * en UTC, así una OC de las 19:00 en UTC-6 no aparece con la fecha del día siguiente.
 */
export function excelLocalDate(date: Date, timeZone: string): Date {
    const { year, month, day } = getZonedParts(date, timeZone);
    return new Date(Date.UTC(year, month - 1, day));
}

/** Día local yyyy-mm-dd (sufijo del nombre de archivo). */
export const localDayKey = (date: Date, timeZone: string) => zonedDateKey(date, timeZone);

function styleHeader(sheet: ExcelJS.Worksheet) {
    const header = sheet.getRow(1);
    header.font = { bold: true, color: { argb: 'FFFFFFFF' } };
    header.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FF1F4E78' } };
    header.alignment = { vertical: 'middle' };
    sheet.views = [{ state: 'frozen', ySplit: 1 }];
    sheet.autoFilter = { from: { row: 1, column: 1 }, to: { row: 1, column: sheet.columnCount } };
}

export async function buildPriceHistoryWorkbook(
    rows: PriceRow[],
    summary: PriceIntelSummary,
    meta: { title: string; includeSupplier: boolean; timeZone?: string },
): Promise<Buffer> {
    const workbook = new ExcelJS.Workbook();
    workbook.creator = 'MiaPitza';
    workbook.created = new Date();
    workbook.title = meta.title;

    const detail = workbook.addWorksheet('Detalle');
    detail.columns = [
        { header: 'Fecha', key: 'date', width: 12, style: { numFmt: 'dd/mm/yyyy' } },
        { header: 'OC', key: 'po', width: 8 },
        ...(meta.includeSupplier ? [{ header: 'Proveedor', key: 'supplier', width: 28 }] : []),
        { header: 'Sucursal', key: 'branch', width: 18 },
        { header: 'Producto', key: 'product', width: 32 },
        { header: 'SKU', key: 'sku', width: 14 },
        { header: 'Unidad', key: 'unit', width: 9 },
        { header: 'Cantidad', key: 'quantity', width: 12, style: { numFmt: QTY_FMT } },
        { header: 'Precio unitario', key: 'unitCost', width: 15, style: { numFmt: MONEY_FMT } },
        { header: 'Subtotal', key: 'subtotal', width: 14, style: { numFmt: '#,##0.00' } },
        { header: 'Var. vs compra anterior', key: 'variation', width: 14, style: { numFmt: PCT_FMT } },
    ];
    for (const r of withPreviousVariation(rows)) {
        detail.addRow({
            date: excelLocalDate(r.date, meta.timeZone ?? 'UTC'),
            po: r.purchaseOrderId,
            supplier: r.supplierName,
            branch: r.branchName ?? '',
            product: r.productName,
            sku: r.productSku ?? '',
            unit: r.unit,
            quantity: r.quantity,
            unitCost: r.unitCost,
            subtotal: r.subtotal,
            variation: fraction(r.variationPct),
        });
    }
    styleHeader(detail);

    const resume = workbook.addWorksheet('Resumen por producto');
    resume.columns = [
        { header: 'Producto', key: 'product', width: 32 },
        { header: 'SKU', key: 'sku', width: 14 },
        { header: 'Unidad', key: 'unit', width: 9 },
        { header: 'Compras', key: 'purchases', width: 9 },
        { header: 'Cantidad', key: 'quantity', width: 12, style: { numFmt: QTY_FMT } },
        { header: 'Gasto', key: 'spend', width: 14, style: { numFmt: '#,##0.00' } },
        { header: 'Participación', key: 'share', width: 12, style: { numFmt: PCT_FMT } },
        { header: 'Pareto', key: 'pareto', width: 8 },
        { header: 'Último precio', key: 'last', width: 14, style: { numFmt: MONEY_FMT } },
        { header: 'Proveedor último', key: 'lastSupplier', width: 26 },
        { header: 'Promedio ponderado', key: 'avg', width: 15, style: { numFmt: MONEY_FMT } },
        { header: 'Mínimo', key: 'min', width: 13, style: { numFmt: MONEY_FMT } },
        { header: 'Máximo', key: 'max', width: 13, style: { numFmt: MONEY_FMT } },
        { header: 'Var. último vs promedio', key: 'varAvg', width: 14, style: { numFmt: PCT_FMT } },
        { header: 'Inflación del período', key: 'inflation', width: 14, style: { numFmt: PCT_FMT } },
        { header: 'Volatilidad (CV)', key: 'cv', width: 13, style: { numFmt: PCT_FMT } },
        { header: 'Proveedor más barato', key: 'cheapest', width: 26 },
        { header: 'Mejor alternativa', key: 'alt', width: 26 },
        { header: 'Precio alternativa', key: 'altPrice', width: 15, style: { numFmt: MONEY_FMT } },
        { header: 'Ahorro potencial', key: 'savings', width: 15, style: { numFmt: '#,##0.00' } },
        { header: 'Alertas', key: 'alerts', width: 34 },
    ];
    const t = summary.kpis.threshold;
    for (const p of summary.products) {
        const alerts = [
            p.alerts.strongIncrease ? `Alza > ${t} %` : null,
            p.alerts.pricierThanAlternative ? 'Hay proveedor más barato' : null,
        ].filter(Boolean).join(' · ');
        const row = resume.addRow({
            product: p.productName,
            sku: p.productSku ?? '',
            unit: p.unit,
            purchases: p.purchases,
            quantity: p.quantity,
            spend: p.spend,
            share: fraction(p.sharePct),
            pareto: p.paretoClass,
            last: p.lastPrice,
            lastSupplier: p.lastSupplierName,
            avg: p.avgPrice,
            min: p.minPrice,
            max: p.maxPrice,
            varAvg: fraction(p.varVsAvgPct),
            inflation: fraction(p.inflationPct),
            cv: fraction(p.volatilityPct),
            cheapest: p.cheapestSupplier.supplierName,
            alt: p.bestAlternative?.supplierName ?? '',
            altPrice: p.bestAlternative?.price ?? null,
            savings: p.potentialSavings,
            alerts,
        });
        if (alerts) row.getCell('alerts').font = { color: { argb: 'FFC00000' }, bold: true };
    }
    const k = summary.kpis;
    resume.addRow({});
    resume.addRow({ product: 'Gasto del período', spend: k.totalSpend });
    resume.addRow({ product: 'Inflación ponderada por gasto', inflation: fraction(k.weightedInflationPct) });
    resume.addRow({ product: 'Ahorro potencial total', savings: k.potentialSavings });
    resume.addRow({ product: `Productos con alza > ${t} %`, purchases: k.productsAboveThreshold });
    styleHeader(resume);

    const buffer = await workbook.xlsx.writeBuffer();
    return Buffer.from(buffer as ArrayBuffer);
}
