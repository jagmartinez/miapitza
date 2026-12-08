import { afterEach, describe, expect, it, jest } from '@jest/globals';
import type { NextFunction, Request, Response } from 'express';

import prisma from '../../utils/prisma';
import { CashShiftController } from '../../controllers/cash-shift.controller';
import { CashShiftService } from '../../services/cash-shift.service';
import { ReservationController } from '../../controllers/reservation.controller';
import { ReservationService } from '../../services/reservation.service';
import { CateringController } from '../../controllers/catering.controller';
import { CateringService } from '../../services/catering.service';
import { InvoiceController } from '../../controllers/invoice.controller';
import { CreditNoteService } from '../../services/credit-note.service';
import { InvoiceCancellationService } from '../../services/invoice-cancellation.service';
import { OrderController } from '../../controllers/order.controller';
import { OrderService } from '../../services/order.service';
import { SettingService } from '../../services/setting.service';

afterEach(() => {
    jest.restoreAllMocks();
});

function makeReq(query: Record<string, unknown>): Request {
    return {
        query,
        params: {},
        user: { companyId: 1, userId: 1, branchId: null, role: 'SUPERADMIN', roles: ['SUPERADMIN'], timezone: 'UTC' }
    } as unknown as Request;
}

function makeRes() {
    return { json: jest.fn(), status: jest.fn().mockReturnThis() } as unknown as Response & { json: jest.Mock };
}

const next = () => jest.fn() as unknown as NextFunction;

describe('GET /cash-shifts (paginación opt-in)', () => {
    it('sin page/limit responde la forma de siempre (la app móvil depende de eso)', async () => {
        const getAll = jest.spyOn(CashShiftService, 'getAll').mockResolvedValue([{ id: 1 }] as never);
        const paged = jest.spyOn(CashShiftService, 'getPaged');
        const res = makeRes();
        await CashShiftController.getAll(makeReq({ status: 'OPEN', q: 'Barra' }), res, next());
        expect(getAll).toHaveBeenCalled();
        expect((getAll.mock.calls[0][1] as { q?: string }).q).toBeUndefined();
        expect(paged).not.toHaveBeenCalled();
        expect(res.json).toHaveBeenCalledWith({ success: true, data: [{ id: 1 }] });
    });

    it('con page/limit pagina con q y counts por estado como hermano', async () => {
        const paged = jest.spyOn(CashShiftService, 'getPaged').mockResolvedValue({
            items: [{ id: 2 }], total: 30, counts: { all: 30, OPEN: 1, CLOSED: 29 }
        } as never);
        const res = makeRes();
        await CashShiftController.getAll(makeReq({ page: '2', limit: '10', q: ' Barra ' }), res, next());
        const [, filters, page] = paged.mock.calls[0];
        expect((filters as { q?: string }).q).toBe('Barra');
        expect(page).toEqual({ page: 2, limit: 10, skip: 10, take: 10 });
        expect(res.json).toHaveBeenCalledWith({
            success: true,
            data: [{ id: 2 }],
            pagination: { page: 2, limit: 10, pageSize: 10, total: 30, totalPages: 3 },
            counts: { all: 30, OPEN: 1, CLOSED: 29 }
        });
    });

    it('getPaged ordena por inicio e id desc y cuenta estados sin el filtro de estado', async () => {
        const findMany = jest.spyOn(prisma.cashShift, 'findMany').mockResolvedValue([] as never);
        const count = jest.spyOn(prisma.cashShift, 'count')
            .mockResolvedValueOnce(4 as never)
            .mockResolvedValueOnce(1 as never)
            .mockResolvedValueOnce(9 as never);
        const out = await CashShiftService.getPaged(1, { status: 'CLOSED', q: '#12' }, { skip: 0, take: 25 });
        const args = findMany.mock.calls[0][0] as { orderBy: unknown; where: Record<string, unknown> };
        expect(args.orderBy).toEqual([{ startDate: 'desc' }, { id: 'desc' }]);
        expect(args.where.endDate).toEqual({ not: null });
        expect(JSON.stringify(args.where.AND)).toContain('"id":12');
        expect((count.mock.calls[2][0] as { where: Record<string, unknown> }).where.endDate).toBeUndefined();
        expect(out).toEqual({ items: [], total: 4, counts: { all: 9, OPEN: 1, CLOSED: 8 } });
    });
});

describe('GET /reservations (paginación opt-in)', () => {
    it('sin page/limit usa getAll y la forma de siempre', async () => {
        const getAll = jest.spyOn(ReservationService, 'getAll').mockResolvedValue([{ id: 1 }] as never);
        const res = makeRes();
        await ReservationController.getAll(makeReq({}), res, next());
        expect(getAll).toHaveBeenCalledWith(1, {});
        expect(res.json).toHaveBeenCalledWith({ success: true, data: [{ id: 1 }] });
    });

    it('la ventana de fechas del calendario filtra sin paginar', async () => {
        const getAll = jest.spyOn(ReservationService, 'getAll').mockResolvedValue([] as never);
        const res = makeRes();
        await ReservationController.getAll(makeReq({ startDate: '2026-11-01T06:00:00.000Z', endDate: 'no-es-fecha' }), res, next());
        const filters = getAll.mock.calls[0][1] as { startDate?: Date; endDate?: Date };
        expect(filters.startDate).toEqual(new Date('2026-11-01T06:00:00.000Z'));
        expect(filters.endDate).toBeUndefined();
        expect(res.json).toHaveBeenCalledWith({ success: true, data: [] });
    });

    it('con page pagina con q, sort=upcoming y counts', async () => {
        const paged = jest.spyOn(ReservationService, 'getPaged').mockResolvedValue({
            items: [], total: 0, counts: { all: 0 }
        } as never);
        const res = makeRes();
        await ReservationController.getAll(makeReq({ page: '1', q: 'Luis', status: 'PENDING', sort: 'upcoming' }), res, next());
        const [, filters, page, sort] = paged.mock.calls[0];
        expect(filters).toEqual(expect.objectContaining({ q: 'Luis', status: 'PENDING' }));
        expect(page).toEqual({ page: 1, limit: 25, skip: 0, take: 25 });
        expect(sort).toBe('upcoming');
        expect(res.json).toHaveBeenCalledWith(expect.objectContaining({ success: true, data: [], counts: { all: 0 } }));
    });

    it('getPaged upcoming: próximas asc primero y completa la página con pasadas desc', async () => {
        jest.spyOn(SettingService, 'getTimezone').mockResolvedValue('UTC' as never);
        jest.spyOn(prisma.reservation, 'count')
            .mockResolvedValueOnce(3 as never) // próximas
            .mockResolvedValueOnce(10 as never); // pasadas
        const findMany = jest.spyOn(prisma.reservation, 'findMany')
            .mockResolvedValueOnce([{ id: 'u3' }] as never)
            .mockResolvedValueOnce([{ id: 'p1' }, { id: 'p2' }] as never);
        jest.spyOn(prisma.reservation, 'groupBy').mockResolvedValue([
            { status: 'PENDING', _count: { _all: 8 } },
            { status: 'COMPLETED', _count: { _all: 5 } }
        ] as never);
        const out = await ReservationService.getPaged(1, { status: 'PENDING' }, { skip: 2, take: 3 }, 'upcoming');
        const up = findMany.mock.calls[0][0] as { orderBy: unknown; skip: number; take: number };
        const past = findMany.mock.calls[1][0] as { orderBy: unknown; skip: number; take: number };
        expect(up).toEqual(expect.objectContaining({ orderBy: [{ date: 'asc' }, { id: 'asc' }], skip: 2, take: 1 }));
        expect(past).toEqual(expect.objectContaining({ orderBy: [{ date: 'desc' }, { id: 'desc' }], skip: 0, take: 2 }));
        expect(out.items.map((r) => (r as unknown as { id: string }).id)).toEqual(['u3', 'p1', 'p2']);
        expect(out.total).toBe(13);
        expect(out.counts).toEqual({ all: 13, PENDING: 8, CONFIRMED: 0, COMPLETED: 5, CANCELLED: 0, NO_SHOW: 0 });
    });
});

describe('GET /catering (paginación opt-in)', () => {
    it('sin page/limit usa getAllEvents y la forma de siempre', async () => {
        const getAll = jest.spyOn(CateringService, 'getAllEvents').mockResolvedValue([{ id: 1 }] as never);
        const paged = jest.spyOn(CateringService, 'getEventsPaged');
        const res = makeRes();
        await CateringController.getAllEvents(makeReq({ startDate: '2026-11-01T00:00:00.000Z' }), res, next());
        expect(getAll).toHaveBeenCalled();
        expect(paged).not.toHaveBeenCalled();
        expect(res.json).toHaveBeenCalledWith({ success: true, data: [{ id: 1 }] });
    });

    it('getEventsPaged: fecha e id desc, búsqueda y counts sin filtro de estado', async () => {
        const findMany = jest.spyOn(prisma.cateringEvent, 'findMany').mockResolvedValue([] as never);
        jest.spyOn(prisma.cateringEvent, 'count').mockResolvedValue(2 as never);
        const groupBy = jest.spyOn(prisma.cateringEvent, 'groupBy').mockResolvedValue([
            { status: 'QUOTED', _count: { _all: 2 } }
        ] as never);
        const out = await CateringService.getEventsPaged(1, { status: 'QUOTED', q: 'Boda' }, { skip: 25, take: 25 });
        const args = findMany.mock.calls[0][0] as { orderBy: unknown; where: Record<string, unknown>; skip: number };
        expect(args.orderBy).toEqual([{ date: 'desc' }, { id: 'desc' }]);
        expect(args.skip).toBe(25);
        expect(args.where.OR).toBeDefined();
        expect((groupBy.mock.calls[0][0] as { where: Record<string, unknown> }).where.status).toBeUndefined();
        expect(out.counts).toEqual({ all: 2, QUOTED: 2, RESERVED: 0, PAID: 0, FINISHED: 0, CANCELLED: 0 });
    });
});

describe('GET /invoices/credit-notes y /invoices/cancellations (paginación opt-in)', () => {
    it('notas de crédito: sin page usa list(); con page usa listPaged con q y totalAmount', async () => {
        const list = jest.spyOn(CreditNoteService, 'list').mockResolvedValue([{ id: 1 }] as never);
        const res1 = makeRes();
        await InvoiceController.listCreditNotes(makeReq({}), res1, next());
        expect(list).toHaveBeenCalled();
        expect(res1.json).toHaveBeenCalledWith({ success: true, data: [{ id: 1 }] });

        const paged = jest.spyOn(CreditNoteService, 'listPaged').mockResolvedValue({ items: [{ id: 2 }], total: 1, totalAmount: 50 } as never);
        const res2 = makeRes();
        await InvoiceController.listCreditNotes(makeReq({ page: '1', limit: '10', q: 'NC-0001' }), res2, next());
        expect((paged.mock.calls[0][1] as { q?: string }).q).toBe('NC-0001');
        expect(res2.json).toHaveBeenCalledWith({
            success: true,
            data: [{ id: 2 }],
            pagination: { page: 1, limit: 10, pageSize: 10, total: 1, totalPages: 1 },
            totalAmount: 50
        });
    });

    it('anulaciones: sin page usa list(); con pageSize pagina', async () => {
        jest.spyOn(InvoiceCancellationService, 'list').mockResolvedValue([] as never);
        const res1 = makeRes();
        await InvoiceController.listInvoiceCancellations(makeReq({}), res1, next());
        expect(res1.json).toHaveBeenCalledWith({ success: true, data: [] });

        const findMany = jest.spyOn(prisma.fiscalInvoiceCancellation, 'findMany').mockResolvedValue([] as never);
        jest.spyOn(prisma.fiscalInvoiceCancellation, 'count').mockResolvedValue(0 as never);
        const res2 = makeRes();
        await InvoiceController.listInvoiceCancellations(makeReq({ pageSize: '5', search: 'FAC' }), res2, next());
        const args = findMany.mock.calls[0][0] as { orderBy: unknown; where: Record<string, unknown>; take: number };
        expect(args.orderBy).toEqual([{ cancelledAt: 'desc' }, { id: 'desc' }]);
        expect(args.take).toBe(5);
        expect(args.where.OR).toBeDefined();
        expect(res2.json).toHaveBeenCalledWith(expect.objectContaining({ pagination: { page: 1, limit: 5, pageSize: 5, total: 0, totalPages: 0 } }));
    });
});

describe('GET /orders por mesa (filtros en servidor)', () => {
    it('acepta statuses CSV y openAccount sin cambiar la forma de respuesta', async () => {
        const getAll = jest.spyOn(OrderService, 'getAll').mockResolvedValue({
            data: [], pagination: { page: 1, limit: 200, total: 0, totalPages: 0 }
        } as never);
        const res = makeRes();
        await OrderController.getAll(makeReq({ tableId: '9', statuses: 'OPEN,READY,NOPE', openAccount: 'true', limit: '200' }), res, next());
        expect(getAll.mock.calls[0][1]).toEqual(expect.objectContaining({ tableId: 9, statuses: ['OPEN', 'READY'], openAccount: true, limit: 200 }));
        expect(res.json).toHaveBeenCalledWith({ success: true, data: [], pagination: { page: 1, limit: 200, total: 0, totalPages: 0 } });
    });

    it('OrderService.getAll aplica estados y cuenta abierta en el where', async () => {
        const findMany = jest.spyOn(prisma.order, 'findMany').mockResolvedValue([] as never);
        jest.spyOn(prisma.order, 'count').mockResolvedValue(0 as never);
        await OrderService.getAll(1, { tableId: 9, statuses: ['OPEN'], openAccount: true });
        const where = (findMany.mock.calls[0][0] as { where: { AND?: unknown[]; tableId?: number } }).where;
        expect(where.tableId).toBe(9);
        expect(where.AND).toEqual(expect.arrayContaining([
            { status: { in: ['OPEN'] } },
            expect.objectContaining({ financialStatus: { not: 'PAID' } })
        ]));
    });
});
