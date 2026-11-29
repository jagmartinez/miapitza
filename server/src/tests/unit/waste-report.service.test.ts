import { afterEach, describe, expect, it, jest } from '@jest/globals';

import prisma from '../../utils/prisma';
import { WasteReportService } from '../../services/waste-report.service';

afterEach(() => {
    jest.restoreAllMocks();
});

describe('Waste report physical quantities', () => {
    it('never adds quantities expressed in different base units', async () => {
        jest.spyOn(prisma.inventoryMovement, 'findMany').mockResolvedValue([
            {
                id: 1, quantity: 2, totalCost: 10, unitCost: 5, reason: 'WASTE: Merma por cancelación de orden #44', reference: 'WASTE-ORD-44', createdAt: new Date(),
                product: { name: 'Harina', unit: 'kg', baseUnit: { abbreviation: 'kg' }, cost: 5, currentAverageCost: 5 },
                warehouse: { name: 'Central' }, user: { name: 'Ana' }
            },
            {
                id: 2, quantity: 3, totalCost: 6, unitCost: 2, reason: 'WASTE: Merma de modificador por cancelación de orden #44', reference: 'WASTE-ORD-44', createdAt: new Date(),
                product: { name: 'Leche', unit: 'l', baseUnit: { abbreviation: 'l' }, cost: 2, currentAverageCost: 2 },
                warehouse: { name: 'Central' }, user: { name: 'Ana' }
            }
        ] as never);

        const report = await WasteReportService.getWasteReport(1, {});

        expect(report.summary.quantities).toEqual([{ unit: 'kg', quantity: 2 }, { unit: 'l', quantity: 3 }]);
        expect(report.byReason).toEqual([
            expect.objectContaining({ reason: 'Merma por cancelación de orden #44', unit: 'kg', quantity: 2, cost: 10 }),
            expect.objectContaining({ reason: 'Merma de modificador por cancelación de orden #44', unit: 'l', quantity: 3, cost: 6 })
        ]);
        expect(report.summary.totalCost).toBe(16);
        expect(report.details).toEqual(expect.arrayContaining([
            expect.objectContaining({ reference: 'WASTE-ORD-44', unit: 'kg', quantity: 2, cost: 10 }),
            expect.objectContaining({ reference: 'WASTE-ORD-44', unit: 'l', quantity: 3, cost: 6 })
        ]));
    });

    it('does not replace a missing historical movement cost with the current product cost', async () => {
        jest.spyOn(prisma.inventoryMovement, 'findMany').mockResolvedValue([{
            id: 77,
            quantity: 2,
            totalCost: null,
            unitCost: null,
            reason: 'WASTE: Deterioro',
            reference: null,
            createdAt: new Date(),
            product: { name: 'Queso', unit: 'kg', baseUnit: { abbreviation: 'kg' }, cost: 99, currentAverageCost: 120 },
            warehouse: { name: 'Central' },
            user: { name: 'Ana' }
        }] as never);

        await expect(WasteReportService.getWasteReport(1, {}))
            .rejects.toThrow(/merma 77.*costo histórico.*remediación/i);
    });

    it('nets an immutable waste reversal instead of reporting the original as active loss', async () => {
        const common = {
            quantity: 2, totalCost: 10, unitCost: 5, createdAt: new Date(),
            product: { name: 'Harina', unit: 'kg', baseUnit: { abbreviation: 'kg' }, cost: 5, currentAverageCost: 5 },
            warehouse: { name: 'Central' }, user: { name: 'Ana' }
        };
        jest.spyOn(prisma.inventoryMovement, 'findMany').mockResolvedValue([
            {
                ...common, id: 1, reason: 'WASTE: Deterioro', reference: null,
                reversalOfId: null, reversalOf: null
            },
            {
                ...common, id: 2, reason: 'REVERSAL: Registro duplicado', reference: 'REV-MOV-1',
                reversalOfId: 1, reversalOf: { id: 1, reason: 'WASTE: Deterioro', origin: 'WASTE' }
            }
        ] as never);

        const report = await WasteReportService.getWasteReport(1, {});

        expect(report.summary).toEqual(expect.objectContaining({
            totalEntries: 1, reversedEntries: 1, netEntries: 0, totalCost: 0,
            quantities: [{ unit: 'kg', quantity: 0 }]
        }));
        expect(report.byReason[0]).toEqual(expect.objectContaining({ count: 0, quantity: 0, cost: 0 }));
        expect(report.details).toEqual(expect.arrayContaining([
            expect.objectContaining({ entryType: 'WASTE', quantity: 2, cost: 10 }),
            expect.objectContaining({ entryType: 'REVERSAL', quantity: -2, cost: -10, reversalOfId: 1 })
        ]));
    });
});

describe('Waste analytics', () => {
    const row = (over: Record<string, unknown>) => ({
        quantity: 1, unitCost: 5, totalCost: 5, reference: null, reversalOfId: null, reversalOf: null,
        createdAt: new Date('2026-07-10T18:00:00.000Z'),
        product: { name: 'Harina', unit: 'kg', baseUnit: { abbreviation: 'kg' }, category: { id: 3, name: 'Secos' } },
        warehouse: { name: 'Central' }, user: { name: 'Ana' }, productId: 1, userId: 7,
        ...over
    });

    it('agrupa por producto (Pareto) y responsable, y filtra por motivo', async () => {
        jest.spyOn(prisma.inventoryMovement, 'findMany').mockResolvedValue([
            row({ id: 1, reason: 'WASTE: Deterioro', totalCost: 30 }),
            row({ id: 2, reason: 'WASTE: Caducidad', totalCost: 10, productId: 2, userId: 8, user: { name: 'Luis' }, product: { name: 'Leche', unit: 'l', baseUnit: { abbreviation: 'l' }, category: null } }),
            row({ id: 3, reason: 'WASTE: Deterioro', totalCost: 5 })
        ] as never);

        const all = await WasteReportService.getWasteReport(1, {});
        expect(all.byProduct.map((p) => [p.product, p.cost, p.category])).toEqual([['Harina', 35, 'Secos'], ['Leche', 10, null]]);
        expect(all.byUser.map((u) => [u.user, u.cost])).toEqual([['Ana', 35], ['Luis', 10]]);
        expect(all.byReason[0]).toEqual(expect.objectContaining({ reason: 'Deterioro', cost: 35 }));
        expect(all.details[0]).toEqual(expect.objectContaining({ productId: 1, category: 'Secos' }));

        const onlyExpired = await WasteReportService.getWasteReport(1, { reason: 'Caducidad' });
        expect(onlyExpired.summary.totalCost).toBe(10);
        expect(onlyExpired.details).toHaveLength(1);
    });

    it('aplica categoría al alcance y calcula % sobre salidas, variación y tendencia', async () => {
        const findMany = jest.spyOn(prisma.inventoryMovement, 'findMany')
            .mockResolvedValueOnce([row({ id: 1, reason: 'WASTE: Deterioro', totalCost: 40 })] as never)
            .mockResolvedValueOnce([row({ id: 9, reason: 'WASTE: Deterioro', totalCost: 20 })] as never);
        const aggregate = jest.spyOn(prisma.inventoryMovement, 'aggregate')
            .mockResolvedValueOnce({ _sum: { totalCost: 800 } } as never)
            .mockResolvedValueOnce({ _sum: { totalCost: 500 } } as never);

        const result = await WasteReportService.getWasteAnalytics(1, {
            categoryId: 3,
            startDate: new Date('2026-07-01T06:00:00.000Z'),
            endDate: new Date('2026-07-31T05:59:59.999Z')
        }, 'America/Managua');

        expect(findMany).toHaveBeenCalledWith(expect.objectContaining({ where: expect.objectContaining({ product: { categoryId: 3 } }) }));
        expect(aggregate).toHaveBeenCalledWith(expect.objectContaining({ where: expect.objectContaining({ type: 'OUT', reversalOfId: null }) }));
        expect(result.analytics.outboundCost).toBe(800);
        expect(result.analytics.wastePct).toBe(5);
        expect(result.analytics.previous).toEqual({ totalCost: 20, outboundCost: 500, wastePct: 4 });
        expect(result.analytics.changePct).toBe(100);
        expect(result.analytics.topReason).toEqual(expect.objectContaining({ reason: 'Deterioro', cost: 40, sharePct: 100 }));
        expect(result.analytics.trend).toEqual([{ date: '2026-07-10', cost: 40, entries: 1 }]);
    });

    it('el denominador es consumo de insumos comprados: sin la propia merma, sin intermedios ni fabricados', async () => {
        jest.spyOn(prisma.inventoryMovement, 'findMany').mockResolvedValue([] as never);
        const aggregate = jest.spyOn(prisma.inventoryMovement, 'aggregate').mockResolvedValue({ _sum: { totalCost: 100 } } as never);

        await WasteReportService.getOutboundCost(1, { categoryId: 3 });

        const where = (aggregate.mock.calls[0][0] as { where: Record<string, unknown> }).where;
        expect(where.type).toBe('OUT');
        expect(where.product).toEqual({ categoryId: 3, type: { not: 'INTERMEDIATE' }, productionRecipes: { none: { status: 'ACTIVE' } } });
        expect(where.AND).toEqual([
            { OR: [{ origin: null }, { origin: { notIn: ['TRANSFER', 'WASTE'] } }] },
            { OR: [{ reason: null }, { NOT: { reason: { startsWith: 'WASTE:' } } }] }
        ]);
    });

    it('con sucursal, el % usa solo bodegas de la sucursal (sin la central) en numerador y denominador', async () => {
        jest.spyOn(prisma.inventoryMovement, 'findMany').mockResolvedValue([
            row({ id: 1, reason: 'WASTE: Deterioro', totalCost: 30, warehouse: { name: 'Sucursal', branchId: 2 } }),
            row({ id: 2, reason: 'WASTE: Deterioro', totalCost: 70, warehouse: { name: 'Central', branchId: null } })
        ] as never);
        const aggregate = jest.spyOn(prisma.inventoryMovement, 'aggregate').mockResolvedValue({ _sum: { totalCost: 600 } } as never);

        const result = await WasteReportService.getWasteAnalytics(1, { branchId: 2 }, 'America/Managua');

        const where = (aggregate.mock.calls[0][0] as { where: Record<string, unknown> }).where;
        expect(where.warehouse).toEqual({ branchId: 2 });
        // El reporte conserva la central (100), el % solo la sucursal: 30 / 600.
        expect(result.summary.totalCost).toBe(100);
        expect(result.analytics.wastePct).toBe(5);
    });

    it('genera un libro Excel con el detalle', async () => {
        jest.spyOn(prisma.inventoryMovement, 'findMany').mockResolvedValue([row({ id: 1, reason: 'WASTE: Deterioro' })] as never);
        const report = await WasteReportService.getWasteReport(1, {});
        const buffer = await WasteReportService.buildWasteWorkbook(report, { filters: { Desde: '2026-07-01' } });
        expect(Buffer.isBuffer(buffer)).toBe(true);
        expect(buffer.length).toBeGreaterThan(1000);
    });
});
