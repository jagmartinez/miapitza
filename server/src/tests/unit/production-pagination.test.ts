import { afterEach, describe, expect, it, jest } from '@jest/globals';
import type { NextFunction, Request, Response } from 'express';

import prisma from '../../utils/prisma';
import { ProductionOrderController } from '../../controllers/production-order.controller';
import { ProductionRecipeController } from '../../controllers/production-recipe.controller';
import { ProductionReportController } from '../../controllers/production-report.controller';
import { ProductionOrderService } from '../../services/production-order.service';
import { ProductionRecipeService } from '../../services/production-recipe.service';
import { ProductionReportService } from '../../services/production-report.service';
import { WasteReportService } from '../../services/waste-report.service';
import { SettingService } from '../../services/setting.service';

afterEach(() => {
    jest.restoreAllMocks();
});

function makeReq(query: Record<string, unknown>): Request {
    return { query, params: {}, user: { companyId: 1, userId: 1, role: 'ADMIN', roles: ['ADMIN'], timezone: 'UTC' } } as unknown as Request;
}

function makeRes() {
    const res = { json: jest.fn() } as unknown as Response & { json: jest.Mock };
    return res;
}

const flush = () => new Promise((resolve) => setImmediate(resolve));

describe('GET /production-orders (paginación opt-in)', () => {
    it('sin page/limit responde la forma de siempre con list()', async () => {
        const list = jest.spyOn(ProductionOrderService, 'list').mockResolvedValue([{ id: 1 }] as never);
        const paged = jest.spyOn(ProductionOrderService, 'listPaged');
        const res = makeRes();
        await ProductionOrderController.getAll(makeReq({ status: 'DRAFT' }), res, jest.fn() as unknown as NextFunction);
        expect(list).toHaveBeenCalled();
        expect(paged).not.toHaveBeenCalled();
        expect(res.json).toHaveBeenCalledWith({ success: true, data: [{ id: 1 }] });
    });

    it('con page/limit pagina, acepta q y devuelve counts como hermano', async () => {
        const paged = jest.spyOn(ProductionOrderService, 'listPaged').mockResolvedValue({
            items: [{ id: 2 }], total: 41, counts: { all: 41, DRAFT: 3, PENDING: 0, IN_PROGRESS: 1, FINISHED: 37, CANCELLED: 0 }
        } as never);
        const res = makeRes();
        await ProductionOrderController.getAll(makeReq({ page: '2', limit: '20', q: 'PRD', status: 'FINISHED', dateFrom: '2026-11-01' }), res, jest.fn() as unknown as NextFunction);
        const [, filters, page] = paged.mock.calls[0];
        expect(filters).toEqual(expect.objectContaining({ search: 'PRD', status: 'FINISHED' }));
        expect((filters as { dateFrom?: Date }).dateFrom).toBeInstanceOf(Date);
        expect(page).toEqual({ page: 2, limit: 20, skip: 20, take: 20 });
        expect(res.json).toHaveBeenCalledWith({
            success: true,
            data: [{ id: 2 }],
            pagination: { page: 2, limit: 20, pageSize: 20, total: 41, totalPages: 3 },
            counts: expect.objectContaining({ all: 41, FINISHED: 37 })
        });
    });

    it('rechaza un estado inválido en modo paginado con 400', async () => {
        const next = jest.fn();
        await ProductionOrderController.getAll(makeReq({ page: '1', status: 'NOPE' }), makeRes(), next as unknown as NextFunction);
        expect(next).toHaveBeenCalledWith(expect.objectContaining({ statusCode: 400 }));
    });

    it('listPaged ordena por fecha e id desc y cuenta por estado sin el filtro de estado', async () => {
        const findMany = jest.spyOn(prisma.productionOrder, 'findMany').mockResolvedValue([] as never);
        jest.spyOn(prisma.productionOrder, 'count').mockResolvedValue(5 as never);
        const groupBy = jest.spyOn(prisma.productionOrder, 'groupBy').mockResolvedValue([
            { status: 'DRAFT', _count: { _all: 2 } },
            { status: 'FINISHED', _count: { _all: 3 } }
        ] as never);
        const out = await ProductionOrderService.listPaged(1, { status: 'DRAFT', search: ' Salsa ' }, { skip: 0, take: 25 });
        const args = findMany.mock.calls[0][0] as { orderBy: unknown; where: Record<string, unknown> };
        expect(args.orderBy).toEqual([{ date: 'desc' }, { id: 'desc' }]);
        expect(args.where.status).toBe('DRAFT');
        expect((groupBy.mock.calls[0][0] as { where: Record<string, unknown> }).where.status).toBeUndefined();
        expect(out.counts).toEqual({ all: 5, DRAFT: 2, PENDING: 0, IN_PROGRESS: 0, FINISHED: 3, CANCELLED: 0 });
    });
});

describe('GET /production-recipes (paginación opt-in)', () => {
    it('sin page/limit usa list() y la forma de siempre', async () => {
        jest.spyOn(ProductionRecipeService, 'list').mockResolvedValue([] as never);
        const paged = jest.spyOn(ProductionRecipeService, 'listPaged');
        const res = makeRes();
        await ProductionRecipeController.getAll(makeReq({}), res, jest.fn() as unknown as NextFunction);
        expect(paged).not.toHaveBeenCalled();
        expect(res.json).toHaveBeenCalledWith({ success: true, data: [] });
    });

    it('listPaged adjunta la versión anterior con su costo y cuenta por estado', async () => {
        jest.spyOn(prisma.productionRecipe, 'findMany')
            .mockResolvedValueOnce([{
                id: 2, productId: 100, version: 2, status: 'ACTIVE',
                product: { id: 100, name: 'Masa', unit: 'kg', baseUnit: { abbreviation: 'kg' } }, yieldUnit: null, components: []
            }] as never)
            .mockResolvedValueOnce([
                { id: 1, productId: 100, version: 1, status: 'INACTIVE' },
                { id: 2, productId: 100, version: 2, status: 'ACTIVE' }
            ] as never);
        jest.spyOn(prisma.productionRecipe, 'count').mockResolvedValue(1 as never);
        jest.spyOn(prisma.productionRecipe, 'groupBy').mockResolvedValue([{ status: 'ACTIVE', _count: { _all: 1 } }] as never);
        jest.spyOn(ProductionRecipeService, 'computeRecipeCost').mockImplementation(async (id: number) => ({
            batchCost: id * 10, yieldBaseQuantity: 1, yieldBaseUnit: 'kg', unitCost: id * 10, lines: []
        }));
        const out = await ProductionRecipeService.listPaged(1, { statuses: ['ACTIVE'] }, { skip: 0, take: 25 });
        expect(out.total).toBe(1);
        expect(out.counts).toEqual({ all: 1, ACTIVE: 1, DRAFT: 0, INACTIVE: 0 });
        expect(out.items[0].cost?.unitCost).toBe(20);
        expect(out.items[0].previousVersion).toEqual(expect.objectContaining({ id: 1, version: 1, cost: expect.objectContaining({ unitCost: 10 }) }));
    });

    it('costAlerts marca al alza (>=5 %) y sin costo calculable', async () => {
        jest.spyOn(prisma.productionRecipe, 'findMany').mockResolvedValue([
            { id: 1, productId: 100, version: 1, status: 'INACTIVE' },
            { id: 2, productId: 100, version: 2, status: 'ACTIVE' },
            { id: 3, productId: 300, version: 1, status: 'DRAFT' }
        ] as never);
        jest.spyOn(ProductionRecipeService, 'computeRecipeCost').mockImplementation(async (id: number) => {
            if (id === 3) throw new Error('Unidad sin conversión');
            return { batchCost: 0, yieldBaseQuantity: 1, yieldBaseUnit: 'kg', unitCost: id === 1 ? 8 : 11, lines: [] };
        });
        expect(await ProductionRecipeService.costAlerts(1)).toEqual({ rising: [2], noCost: [3] });
    });
});

describe('GET /reports/production/* (filas con paginación opt-in)', () => {
    const report = {
        summary: { count: 3, totalCostVariance: 9 },
        items: [{ id: 1 }, { id: 2 }, { id: 3 }]
    };

    it('sin page/limit conserva { data: { summary, items } }', async () => {
        jest.spyOn(ProductionReportService, 'getPlanVsReal').mockResolvedValue(report as never);
        const res = makeRes();
        ProductionReportController.getPlanVsReal(makeReq({}), res, jest.fn() as unknown as NextFunction);
        await flush();
        expect(res.json).toHaveBeenCalledWith({ success: true, data: report });
    });

    it('paginado: data = filas de la página y summary del rango completo como hermano', async () => {
        jest.spyOn(ProductionReportService, 'getPlanVsReal').mockResolvedValue(report as never);
        const res = makeRes();
        ProductionReportController.getPlanVsReal(makeReq({ page: '2', limit: '2' }), res, jest.fn() as unknown as NextFunction);
        await flush();
        expect(res.json).toHaveBeenCalledWith({
            success: true,
            data: [{ id: 3 }],
            pagination: { page: 2, limit: 2, pageSize: 2, total: 3, totalPages: 2 },
            summary: report.summary
        });
    });
});

describe('GET /reports/production/profitability (paginado en BD)', () => {
    it('sin page/limit usa getProfitability (forma de siempre)', async () => {
        const legacy = { summary: { products: 1 }, items: [{ productId: 1 }] };
        const full = jest.spyOn(ProductionReportService, 'getProfitability').mockResolvedValue(legacy as never);
        const paged = jest.spyOn(ProductionReportService, 'getProfitabilityPaged');
        const res = makeRes();
        ProductionReportController.getProfitability(makeReq({}), res, jest.fn() as unknown as NextFunction);
        await flush();
        expect(full).toHaveBeenCalled();
        expect(paged).not.toHaveBeenCalled();
        expect(res.json).toHaveBeenCalledWith({ success: true, data: legacy });
    });

    it('paginado: summary.products = total y data = página', async () => {
        const paged = jest.spyOn(ProductionReportService, 'getProfitabilityPaged').mockResolvedValue({
            items: [{ productId: 3 }], total: 5, summary: { products: 5 }
        } as never);
        const res = makeRes();
        ProductionReportController.getProfitability(makeReq({ page: '3', limit: '2' }), res, jest.fn() as unknown as NextFunction);
        await flush();
        expect(paged.mock.calls[0][2]).toEqual({ page: 3, limit: 2, skip: 4, take: 2 });
        expect(res.json).toHaveBeenCalledWith({
            success: true,
            data: [{ productId: 3 }],
            pagination: { page: 3, limit: 2, pageSize: 2, total: 5, totalPages: 3 },
            summary: { products: 5 }
        });
    });

    it('getProfitabilityPaged usa skip/take + count con orden name asc, id asc', async () => {
        const findMany = jest.spyOn(prisma.product, 'findMany').mockResolvedValue([] as never);
        const count = jest.spyOn(prisma.product, 'count').mockResolvedValue(7 as never);
        const result = await ProductionReportService.getProfitabilityPaged(1, {} as never, { skip: 4, take: 2 });
        expect(findMany).toHaveBeenCalledWith(expect.objectContaining({
            skip: 4, take: 2, orderBy: [{ name: 'asc' }, { id: 'asc' }]
        }));
        expect(count).toHaveBeenCalled();
        expect(result).toEqual({ items: [], total: 7, summary: { products: 7 } });
    });
});

describe('GET /advanced/waste/report (paginación opt-in)', () => {
    async function callWaste(query: Record<string, unknown>) {
        const { default: router } = await import('../../routes/advanced-features.routes');
        const layer = (router as unknown as { stack: Array<{ route?: { path: string; methods: Record<string, boolean>; stack: Array<{ handle: (...a: unknown[]) => unknown }> } }> })
            .stack.find((l) => l.route?.path === '/waste/report' && l.route.methods.get)!;
        const handlers = layer.route!.stack;
        const res = makeRes();
        await handlers[handlers.length - 1].handle(makeReq(query), res, jest.fn());
        return res;
    }
    const report = { summary: { total: 3 }, byReason: [{ reason: 'X' }], details: [{ id: 3 }, { id: 2 }, { id: 1 }] };

    it('sin page/limit conserva { data: { summary, byReason, details } }', async () => {
        jest.spyOn(WasteReportService, 'getWasteReport').mockResolvedValue(report as never);
        const res = await callWaste({});
        expect(res.json).toHaveBeenCalledWith({ success: true, data: report });
    });

    it('paginado: data = detalle de la página; summary, byReason y analytics como hermanos', async () => {
        const analytics = { wastePct: 5 };
        jest.spyOn(SettingService, 'getTimezone').mockResolvedValue('America/Managua');
        const spy = jest.spyOn(WasteReportService, 'getWasteAnalytics').mockResolvedValue({ ...report, analytics } as never);
        const res = await callWaste({ page: '2', limit: '2', categoryId: '4', reason: 'Deterioro' });
        expect(spy).toHaveBeenCalledWith(1, expect.objectContaining({ categoryId: 4, reason: 'Deterioro' }), 'America/Managua');
        expect(res.json).toHaveBeenCalledWith({
            success: true,
            data: [{ id: 1 }],
            pagination: { page: 2, limit: 2, pageSize: 2, total: 3, totalPages: 2 },
            summary: report.summary,
            byReason: report.byReason,
            analytics
        });
    });
});
