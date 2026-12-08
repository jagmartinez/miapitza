import type { Prisma } from '@prisma/client';
import prisma from '../utils/prisma';
import { InventoryEngineService } from './inventory-engine.service';
import { UnitConversionService } from './unit-conversion.service';
import { ExcelExporter } from '../utils/excel-export';
import { zonedDateKey } from '../utils/timezone';

export interface WasteReportFilters {
    startDate?: Date;
    endDate?: Date;
    warehouseId?: number;
    productId?: number;
    branchId?: number;
    categoryId?: number;
    reason?: string;
}

const round2 = (n: number) => Math.round(n * 100) / 100;

/**
 * Waste Report Service
 * Handles tracking and reporting of waste/spoilage
 */
export class WasteReportService {
    /**
     * Record a waste entry
     */
    static async recordWaste(companyId: number, data: {
        warehouseId: number;
        productId: number;
        userId: number;
        quantity: number;
        reason: string;
        notes?: string;
        /** Unit of the entered quantity. When omitted, quantity is taken as base. */
        unit?: string;
    }) {
        if (!Number.isFinite(data.quantity) || data.quantity <= 0) {
            throw new Error('La cantidad de merma debe ser un número finito mayor a 0');
        }
        if (!data.reason?.trim()) {
            throw new Error('El motivo de la merma es requerido');
        }

        // Wrap in transaction for atomicity
        return await prisma.$transaction(async (tx: Prisma.TransactionClient) => {
            // Ensure both warehouse and product belong to the caller's company
            // before touching any stock (stock lookup is keyed only by ids).
            const warehouse = await tx.warehouse.findFirst({
                where: { id: data.warehouseId, companyId },
                select: { id: true }
            });
            if (!warehouse) throw new Error('Bodega no encontrada para esta empresa');

            const product = await tx.product.findFirst({
                where: { id: data.productId, companyId },
                select: {
                    id: true,
                    name: true,
                    unit: true,
                    baseUnit: { select: { abbreviation: true } }
                }
            });
            if (!product) throw new Error('Producto no encontrado para esta empresa');

            // Stock and costing live in the base unit. If the caller sent a unit,
            // convert the quantity to base BEFORE costing; otherwise keep the legacy
            // assumption that the quantity is already in the base unit.
            const effectiveUnit = data.unit || product.baseUnit?.abbreviation || product.unit;
            const conversion = await UnitConversionService.convert(
                data.productId,
                companyId,
                data.quantity,
                effectiveUnit,
                tx
            );
            const baseQuantity = conversion.baseQuantity;
            const originalQuantity = conversion.originalQuantity;
            const originalUnit = conversion.originalUnit;
            const conversionFactor = conversion.conversionFactor;

            // Stock lock, availability check, costing, FIFO-layer consumption and
            // the OUT movement are handled by the single inventory engine.
            const result = await InventoryEngineService.applyMovement(tx, {
                type: 'OUT',
                companyId,
                warehouseId: data.warehouseId,
                productId: data.productId,
                userId: data.userId,
                quantity: baseQuantity,
                reason: `WASTE: ${data.reason.trim()}`,
                reference: data.notes,
                originalQuantity,
                originalUnit,
                conversionFactor,
                productName: product.name,
                origin: 'WASTE'
            });

            return await tx.inventoryMovement.findUnique({ where: { id: result.movementId } });
        });
    }

    /**
     * Get waste report for a period
     */
    /** Filtros comunes (alcance de bodega/sucursal, producto, categoría y fechas) sobre movimientos. */
    private static scopeWhere(companyId: number, filters: WasteReportFilters): Prisma.InventoryMovementWhereInput {
        const where: Prisma.InventoryMovementWhereInput = { companyId };
        if (filters.warehouseId) {
            where.warehouseId = filters.warehouseId;
        } else if (filters.branchId) {
            where.warehouse = { OR: [{ branchId: filters.branchId }, { branchId: null }] };
        }
        if (filters.productId) where.productId = filters.productId;
        if (filters.categoryId) where.product = { categoryId: filters.categoryId };
        if (filters.startDate || filters.endDate) {
            where.createdAt = {};
            if (filters.startDate) where.createdAt.gte = filters.startDate;
            if (filters.endDate) where.createdAt.lte = filters.endDate;
        }
        return where;
    }

    static async getWasteReport(companyId: number, filters: WasteReportFilters) {
        const wasteOrigin: Prisma.InventoryMovementWhereInput = {
            OR: [{ origin: 'WASTE' }, { reason: { startsWith: 'WASTE:' } }]
        };
        const where: Prisma.InventoryMovementWhereInput = {
            ...WasteReportService.scopeWhere(companyId, filters),
            OR: [
                wasteOrigin,
                { origin: 'REVERSAL', reversalOf: wasteOrigin }
            ]
        };

        const fetched = await prisma.inventoryMovement.findMany({
            where,
            include: {
                product: {
                    select: {
                        name: true,
                        unit: true,
                        cost: true,
                        currentAverageCost: true,
                        baseUnit: { select: { abbreviation: true } },
                        category: { select: { id: true, name: true } }
                    }
                },
                warehouse: { select: { name: true, branchId: true } },
                user: { select: { name: true } },
                reversalOf: { select: { id: true, reason: true, origin: true } }
            },
            orderBy: [{ createdAt: 'desc' }, { id: 'desc' }]
        });
        type Movement = (typeof fetched)[number];
        const reasonOf = (m: Movement): string => (m.reversalOf?.reason ?? m.reason ?? '').replace(/^WASTE:\s*/, '');
        // El motivo vive en el texto del movimiento (o del original, para un reverso): filtro en memoria.
        const wantedReason = filters.reason?.trim();
        const movements = wantedReason ? fetched.filter((m) => reasonOf(m) === wantedReason) : fetched;

        // Value each waste line at its immutable movement-time cost. A persisted
        // zero is valid. Live product averages/reference costs are not historical
        // evidence and must never be substituted for a legacy row with no cost.
        const lineCost = (m: (typeof movements)[number]): number => {
            const total = m.totalCost == null ? null : Number(m.totalCost);
            if (total != null && Number.isFinite(total) && total >= 0) return total;
            const unit = m.unitCost == null ? null : Number(m.unitCost);
            const quantity = Number(m.quantity);
            if (unit != null && Number.isFinite(unit) && unit >= 0 && Number.isFinite(quantity)) {
                return quantity * unit;
            }
            throw new Error(
                `La merma ${m.id} no tiene costo histórico total ni unitario íntegro; requiere remediación antes de reportar`
            );
        };

        const movementUnit = (m: (typeof movements)[number]): string =>
            m.product?.baseUnit?.abbreviation || m.product?.unit || '';
        const movementReason = reasonOf;
        const sign = (m: (typeof movements)[number]): 1 | -1 => m.reversalOfId == null ? 1 : -1;

        // Quantities of different dimensions are never added together.  A report
        // containing 2 kg and 3 L must expose two physical totals, not "5 units".
        const quantityByUnitMap = new Map<string, number>();
        for (const movement of movements) {
            const unit = movementUnit(movement);
            quantityByUnitMap.set(unit, (quantityByUnitMap.get(unit) || 0) + sign(movement) * Number(movement.quantity));
        }
        const quantities = Array.from(quantityByUnitMap, ([unit, quantity]) => ({ unit, quantity }));
        const totalCost = movements.reduce((sum, m) => sum + sign(m) * lineCost(m), 0);

        type ReasonAgg = { reason: string; unit: string; count: number; quantity: number; cost: number };
        // Group by reason AND physical unit. This keeps every subtotal meaningful.
        const byReasonMap = movements.reduce<Map<string, ReasonAgg>>((acc, m) => {
            const reason = movementReason(m);
            const unit = movementUnit(m);
            const key = `${reason}\u0000${unit}`;
            if (!acc.has(key)) {
                acc.set(key, { reason, unit, count: 0, quantity: 0, cost: 0 });
            }
            const row = acc.get(key)!;
            row.count += sign(m);
            row.quantity += sign(m) * Number(m.quantity);
            row.cost += sign(m) * lineCost(m);
            return acc;
        }, new Map<string, ReasonAgg>());

        // Pareto por producto y desglose por responsable (costo neto de reversos).
        type ProductAgg = { productId: number; product: string; category: string | null; unit: string; count: number; quantity: number; cost: number };
        const byProductMap = new Map<number, ProductAgg>();
        type UserAgg = { userId: number; user: string; count: number; cost: number };
        const byUserMap = new Map<number, UserAgg>();
        for (const m of movements) {
            const cost = sign(m) * lineCost(m);
            const pRow = byProductMap.get(m.productId) ?? {
                productId: m.productId,
                product: m.product?.name ?? `Producto ${m.productId}`,
                category: m.product?.category?.name ?? null,
                unit: movementUnit(m),
                count: 0, quantity: 0, cost: 0
            };
            pRow.count += sign(m);
            pRow.quantity += sign(m) * Number(m.quantity);
            pRow.cost += cost;
            byProductMap.set(m.productId, pRow);
            const uRow = byUserMap.get(m.userId) ?? { userId: m.userId, user: m.user?.name ?? `Usuario ${m.userId}`, count: 0, cost: 0 };
            uRow.count += sign(m);
            uRow.cost += cost;
            byUserMap.set(m.userId, uRow);
        }
        const roundCost = <T extends { cost: number }>(row: T): T => ({ ...row, cost: Math.round(row.cost * 100) / 100 });

        return {
            byProduct: Array.from(byProductMap.values()).map(roundCost).sort((a, b) => b.cost - a.cost),
            byUser: Array.from(byUserMap.values()).map(roundCost).sort((a, b) => b.cost - a.cost),
            summary: {
                totalEntries: movements.filter((movement) => movement.reversalOfId == null).length,
                reversedEntries: movements.filter((movement) => movement.reversalOfId != null).length,
                netEntries: movements.reduce((sum, movement) => sum + sign(movement), 0),
                quantities,
                totalCost: Math.round(totalCost * 100) / 100
            },
            byReason: Array.from(byReasonMap.values()).map((data) => ({
                ...data,
                cost: Math.round(data.cost * 100) / 100
            })).sort((a, b) => b.cost - a.cost),
            details: movements.map((m) => ({
                id: m.id,
                date: m.createdAt,
                productId: m.productId,
                product: m.product?.name,
                category: m.product?.category?.name ?? null,
                quantity: sign(m) * Number(m.quantity),
                unit: movementUnit(m),
                cost: Math.round(sign(m) * lineCost(m) * 100) / 100,
                reason: movementReason(m),
                reference: m.reference,
                warehouse: m.warehouse?.name,
                warehouseBranchId: m.warehouse?.branchId ?? null,
                user: m.user?.name,
                reversalOfId: m.reversalOfId,
                entryType: m.reversalOfId == null ? 'WASTE' : 'REVERSAL'
            }))
        };
    }

    /**
     * Denominador de "% de merma sobre consumo": costo del consumo de insumos comprados del
     * período, es decir salidas (type OUT) por venta, catering y consumo de producción de
     * productos que NO se fabrican internamente. Así la cadena de producción se cuenta una
     * sola vez (la materia prima al producir; el intermedio o el producto fabricado no).
     * Excluye: la propia merma (origen WASTE o motivo "WASTE:"), traslados, salidas ya
     * reversadas y ajustes (type ADJUSTMENT). Con filtro de sucursal solo cuenta las
     * bodegas de esa sucursal (no la bodega central compartida).
     */
    static async getOutboundCost(companyId: number, filters: WasteReportFilters): Promise<number> {
        const where: Prisma.InventoryMovementWhereInput = {
            ...WasteReportService.scopeWhere(companyId, filters),
            type: 'OUT',
            reversalOfId: null,
            reversal: { is: null },
            product: {
                ...(filters.categoryId ? { categoryId: filters.categoryId } : {}),
                type: { not: 'INTERMEDIATE' },
                productionRecipes: { none: { status: 'ACTIVE' } }
            },
            AND: [
                { OR: [{ origin: null }, { origin: { notIn: ['TRANSFER', 'WASTE'] } }] },
                { OR: [{ reason: null }, { NOT: { reason: { startsWith: 'WASTE:' } } }] }
            ]
        };
        if (!filters.warehouseId && filters.branchId) where.warehouse = { branchId: filters.branchId };
        const result = await prisma.inventoryMovement.aggregate({ _sum: { totalCost: true }, where });
        const total = Number(result._sum.totalCost ?? 0);
        return Number.isFinite(total) ? round2(total) : 0;
    }

    /**
     * Numerador del % en el mismo alcance que el denominador: con filtro de sucursal (sin
     * bodega) solo la merma de las bodegas de esa sucursal; el reporte sí incluye la central.
     */
    private static scopedWasteCost(
        report: Awaited<ReturnType<typeof WasteReportService.getWasteReport>>,
        filters: WasteReportFilters
    ): number {
        if (filters.warehouseId || !filters.branchId) return report.summary.totalCost;
        return round2(report.details
            .filter((d) => d.warehouseBranchId === filters.branchId)
            .reduce((sum, d) => sum + d.cost, 0));
    }

    /**
     * Reporte + analítica para la pantalla web: % sobre consumo, comparación contra el período
     * anterior de igual duración, motivo principal (sumando unidades) y tendencia diaria.
     */
    static async getWasteAnalytics(companyId: number, filters: WasteReportFilters, timeZone: string) {
        const report = await WasteReportService.getWasteReport(companyId, filters);
        const outboundCost = await WasteReportService.getOutboundCost(companyId, filters);

        let previous: { totalCost: number; outboundCost: number; wastePct: number | null } | null = null;
        const pctOf = (waste: number, outbound: number) => (outbound > 0 ? round2((waste / outbound) * 100) : null);
        if (filters.startDate && filters.endDate) {
            const lengthMs = filters.endDate.getTime() - filters.startDate.getTime();
            const prevTo = new Date(filters.startDate.getTime() - 1);
            const prevFrom = new Date(prevTo.getTime() - lengthMs);
            const prevFilters = { ...filters, startDate: prevFrom, endDate: prevTo };
            const [prevReport, prevOutbound] = await Promise.all([
                WasteReportService.getWasteReport(companyId, prevFilters),
                WasteReportService.getOutboundCost(companyId, prevFilters)
            ]);
            previous = {
                totalCost: prevReport.summary.totalCost,
                outboundCost: prevOutbound,
                wastePct: pctOf(WasteReportService.scopedWasteCost(prevReport, prevFilters), prevOutbound)
            };
        }

        const reasonTotals = new Map<string, { reason: string; count: number; cost: number }>();
        for (const row of report.byReason) {
            const agg = reasonTotals.get(row.reason) ?? { reason: row.reason, count: 0, cost: 0 };
            agg.count += row.count;
            agg.cost += row.cost;
            reasonTotals.set(row.reason, agg);
        }
        const reasons = Array.from(reasonTotals.values())
            .map((r) => ({ ...r, cost: round2(r.cost) }))
            .sort((a, b) => b.cost - a.cost);

        const dayMap = new Map<string, { date: string; cost: number; entries: number }>();
        for (const d of report.details) {
            const key = zonedDateKey(d.date, timeZone);
            const day = dayMap.get(key) ?? { date: key, cost: 0, entries: 0 };
            day.cost += d.cost;
            day.entries += d.entryType === 'WASTE' ? 1 : -1;
            dayMap.set(key, day);
        }
        const trend = Array.from(dayMap.values())
            .map((d) => ({ ...d, cost: round2(d.cost) }))
            .sort((a, b) => a.date.localeCompare(b.date));

        const totalCost = report.summary.totalCost;
        return {
            ...report,
            analytics: {
                outboundCost,
                wastePct: pctOf(WasteReportService.scopedWasteCost(report, filters), outboundCost),
                previous,
                changePct: previous && previous.totalCost > 0 ? round2(((totalCost - previous.totalCost) / previous.totalCost) * 100) : null,
                topReason: reasons[0] && reasons[0].cost > 0 ? { ...reasons[0], sharePct: totalCost > 0 ? round2((reasons[0].cost / totalCost) * 100) : null } : null,
                reasons,
                trend
            }
        };
    }

    /** Libro Excel del reporte (detalle completo del rango filtrado). */
    static async buildWasteWorkbook(
        report: Awaited<ReturnType<typeof WasteReportService.getWasteReport>>,
        meta: { filters: Record<string, string>; userName?: string }
    ): Promise<Buffer> {
        return ExcelExporter.generateReport({
            title: 'Mermas y desperdicio',
            sheetName: 'Mermas',
            userName: meta.userName,
            filters: meta.filters,
            columns: [
                { header: 'Fecha', key: 'date', width: 14, style: 'date' },
                { header: 'Producto', key: 'product', width: 32 },
                { header: 'Categoría', key: 'category', width: 20 },
                { header: 'Cantidad', key: 'quantity', width: 12 },
                { header: 'Unidad', key: 'unit', width: 10 },
                { header: 'Costo', key: 'cost', width: 14, style: 'currency' },
                { header: 'Motivo', key: 'reason', width: 26 },
                { header: 'Bodega', key: 'warehouse', width: 20 },
                { header: 'Responsable', key: 'user', width: 22 },
                { header: 'Tipo', key: 'entryType', width: 12 },
                { header: 'Notas', key: 'reference', width: 30 }
            ],
            data: report.details.map((d) => ({
                ...d,
                category: d.category ?? '',
                entryType: d.entryType === 'WASTE' ? 'Merma' : 'Reverso',
                reference: d.reference ?? ''
            })),
            summary: {
                'Registros': report.summary.totalEntries,
                'Reversos': report.summary.reversedEntries,
                'Costo total de merma': report.summary.totalCost
            }
        });
    }

    /**
     * Get common waste reasons
     */
    static getWasteReasons() {
        return [
            'Caducidad',
            'Deterioro',
            'Derrame',
            'Error de preparación',
            'Contaminación',
            'Devolución de cliente',
            'Defecto de producto',
            'Sobre-producción',
            'Otro'
        ];
    }
}
