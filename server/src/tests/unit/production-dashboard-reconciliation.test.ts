import { afterEach, describe, expect, it, jest } from '@jest/globals';

import prisma from '../../utils/prisma';
import { ProductionReportService } from '../../services/production-report.service';

afterEach(() => { jest.restoreAllMocks(); });

describe('ProductionReportService.getDashboard reconciliation', () => {
    it('separates planned orders from finished-period realized metrics and preserves units', async () => {
        jest.spyOn(prisma.setting, 'findUnique').mockResolvedValue({ value: 'America/Managua' } as never);
        const finishedAt = new Date('2026-07-10T18:00:00.000Z');
        const common = {
            companyId: 1,
            branchId: 2,
            productId: 10,
            product: { id: 10, name: 'Salsa', sku: 'SAL', type: 'INTERMEDIATE', unit: 'kg', baseUnit: { abbreviation: 'kg' } },
            warehouse: { id: 1, name: 'Central' },
            branch: { id: 2, name: 'Bamboo' },
            userId: 3,
            user: { id: 3, name: 'Operario' },
            items: [],
            plannedQuantity: 10,
            producedQuantity: 9,
            estimatedCost: 35,
            realCost: 40,
            date: new Date('2026-07-09T18:00:00.000Z'),
            finishedAt
        };
        const plannedOrders = [
            { ...common, id: 1, code: 'PRD-1', status: 'FINISHED' },
            { ...common, id: 2, code: 'PRD-2', status: 'CANCELLED', producedQuantity: 50, realCost: 999, finishedAt: null },
            // Borrador viejo olvidado: no es un compromiso, no entra al plan.
            { ...common, id: 3, code: 'PRD-3', status: 'DRAFT', producedQuantity: 0, realCost: 0, finishedAt: null, date: new Date('2026-06-01T18:00:00.000Z') }
        ];
        const realizedOrders = [{ ...common, id: 1, code: 'PRD-1', status: 'FINISHED' }];

        const findMany = jest.spyOn(prisma.productionOrder, 'findMany')
            .mockResolvedValueOnce(plannedOrders as never)
            .mockResolvedValueOnce(realizedOrders as never)
            .mockResolvedValueOnce([
                { id: 5, code: 'PRD-5', status: 'PENDING', date: new Date('2020-01-01T12:00:00.000Z'), estimatedCost: 20, product: { name: 'Masa' } },
                { id: 6, code: 'PRD-6', status: 'IN_PROGRESS', date: new Date('2999-01-01T12:00:00.000Z'), estimatedCost: 10, product: { name: 'Pesto' } }
            ] as never);
        const orderCount = jest.spyOn(prisma.productionOrder, 'count').mockImplementation(((args: { where: { status: unknown } }) => {
            const st = args.where.status;
            if (st === 'DRAFT') return Promise.resolve(4);
            if (st === 'IN_PROGRESS') return Promise.resolve(1);
            return Promise.resolve(1);
        }) as never);
        jest.spyOn(prisma.productionRecipe, 'count').mockResolvedValue(1);
        jest.spyOn(prisma.product, 'count').mockResolvedValue(1);

        const result = await ProductionReportService.getDashboard(1, {});

        expect(result.kpis.total).toBe(3);
        expect(result.kpis.draft).toBe(1);
        expect(result.kpis.cancelled).toBe(1);
        expect(result.kpis.realizedOrders).toBe(1);
        expect(result.kpis.totalRealCost).toBe(40);
        expect(result.kpis.avgRealOrderCost).toBe(40);
        expect(result.topProduced[0]).toEqual(expect.objectContaining({ produced: 9, unit: 'kg' }));
        expect(findMany).toHaveBeenCalledWith(expect.objectContaining({
            where: expect.objectContaining({ status: 'FINISHED' }),
            orderBy: { finishedAt: 'desc' }
        }));

        // Plan: una orden programada no anulada (10 planificado, 9 producido a 3.5 estándar).
        expect(result.kpis.scheduledOrders).toBe(1);
        expect(result.kpis.planCompliancePct).toBe(90);
        // Rendimiento ponderado y pérdida valorada a costo estándar: 1 x 3.5.
        expect(result.kpis.yieldPct).toBe(90);
        expect(result.kpis.yieldLossValue).toBe(3.5);
        expect(result.kpis.overrunCost).toBe(5);
        // Abiertas: una atrasada (fecha pasada) y una en proceso; los borradores van aparte.
        expect(result.kpis.overdueOrders).toBe(1);
        expect(result.kpis.inProgressOpen).toBe(1);
        expect(result.kpis.staleDrafts).toBe(4);
        // La consulta de abiertas excluye DRAFT y tiene tope; el atraso se cuenta con count().
        const openCall = findMany.mock.calls[2][0] as { where: { OR: Array<{ status: string }> }; take: number };
        expect(openCall.where.OR.map((c) => c.status)).toEqual(['IN_PROGRESS', 'PENDING']);
        expect(openCall.take).toBe(15);
        expect(orderCount).toHaveBeenCalledWith({ where: expect.objectContaining({ status: { in: ['PENDING', 'IN_PROGRESS'] } }) });
        expect(result.attentionOrders.map((o) => o.issue)).toEqual(['OVERDUE', 'IN_PROGRESS', 'YIELD']);
        expect(result.recipes[0]).toEqual(expect.objectContaining({ name: 'Salsa', costVariance: 5, costVariancePct: 14.29, yieldPct: 90 }));
    });

    it('reports component over-consumption against the recipe requirement', async () => {
        jest.spyOn(prisma.setting, 'findUnique').mockResolvedValue({ value: 'America/Managua' } as never);
        const order = {
            id: 1, code: 'PRD-1', status: 'FINISHED', companyId: 1, branchId: 2, productId: 10, userId: 3,
            product: { id: 10, name: 'Salsa', sku: null, type: 'INTERMEDIATE', unit: 'kg', baseUnit: null },
            branch: { id: 2, name: 'Bamboo' }, user: { id: 3, name: 'Op' }, warehouse: { id: 1, name: 'C' },
            plannedQuantity: 10, producedQuantity: 10, estimatedCost: 20, estimatedUnitCost: 2, realCost: 24,
            date: new Date('2026-07-09T18:00:00.000Z'), finishedAt: new Date('2026-07-10T18:00:00.000Z'),
            items: [
                { id: 1, componentProductId: 50, componentProduct: { name: 'Tomate', unit: 'kg', baseUnit: null }, unit: 'kg', unitOfMeasure: null, requiredQuantity: 4, consumedQuantity: 5, unitCost: 4, totalCost: 20 },
                { id: 2, componentProductId: 51, componentProduct: { name: 'Sal', unit: 'kg', baseUnit: null }, unit: 'kg', unitOfMeasure: null, requiredQuantity: 1, consumedQuantity: 1, unitCost: 4, totalCost: 4 }
            ]
        };
        jest.spyOn(prisma.productionOrder, 'findMany')
            .mockResolvedValueOnce([order] as never)
            .mockResolvedValueOnce([order] as never)
            .mockResolvedValueOnce([] as never);
        jest.spyOn(prisma.productionOrder, 'count').mockResolvedValue(0 as never);
        jest.spyOn(prisma.productionRecipe, 'count').mockResolvedValue(1);
        jest.spyOn(prisma.product, 'count').mockResolvedValue(1);

        const result = await ProductionReportService.getDashboard(1, {});

        expect(result.componentDeviations).toEqual([
            expect.objectContaining({ name: 'Tomate', required: 4, consumed: 5, varianceCost: 4, variancePct: 25 })
        ]);
        expect(result.kpis.planCompliancePct).toBe(100);
        expect(result.attentionOrders).toEqual([expect.objectContaining({ code: 'PRD-1', issue: 'COST', costVariancePct: 20 })]);
    });

    it('keeps deviations visible when many orders are open (each group capped separately)', async () => {
        jest.spyOn(prisma.setting, 'findUnique').mockResolvedValue({ value: 'America/Managua' } as never);
        const finished = Array.from({ length: 20 }, (_, i) => ({
            id: 100 + i, code: `PRD-${100 + i}`, status: 'FINISHED', companyId: 1, branchId: 2, productId: 10, userId: null,
            product: { id: 10, name: 'Salsa', sku: null, type: 'INTERMEDIATE', unit: 'kg', baseUnit: null },
            branch: { id: 2, name: 'Bamboo' }, user: null, warehouse: { id: 1, name: 'C' }, items: [],
            plannedQuantity: 10, producedQuantity: 8, estimatedCost: 20, estimatedUnitCost: 2, realCost: 20 + i,
            date: new Date('2026-07-09T18:00:00.000Z'), finishedAt: new Date('2026-07-10T18:00:00.000Z')
        }));
        const open = Array.from({ length: 15 }, (_, i) => ({
            id: i + 1, code: `PRD-O${i}`, status: 'PENDING', date: new Date(Date.UTC(2020, 0, 1 + i, 12)), estimatedCost: 5, product: { name: 'Masa' }
        }));
        jest.spyOn(prisma.productionOrder, 'findMany')
            .mockResolvedValueOnce(finished as never)
            .mockResolvedValueOnce(finished as never)
            .mockResolvedValueOnce(open as never);
        jest.spyOn(prisma.productionOrder, 'count').mockResolvedValue(40 as never);
        jest.spyOn(prisma.productionRecipe, 'count').mockResolvedValue(1);
        jest.spyOn(prisma.product, 'count').mockResolvedValue(1);

        const result = await ProductionReportService.getDashboard(1, {});

        expect(result.kpis.overdueOrders).toBe(40);
        const issues = result.attentionOrders.map((o) => o.issue);
        expect(issues.filter((i) => i === 'OVERDUE')).toHaveLength(15);
        expect(issues.filter((i) => i === 'YIELD')).toHaveLength(15);
        // Desviaciones ordenadas por impacto (mayor sobrecosto primero).
        expect(result.attentionOrders[15]).toEqual(expect.objectContaining({ code: 'PRD-119' }));
        // Abiertas: más días de atraso primero.
        expect(result.attentionOrders[0]).toEqual(expect.objectContaining({ code: 'PRD-O0' }));
    });
});
