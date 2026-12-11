import express from 'express';
import request from 'supertest';
import { afterEach, describe, expect, it, jest } from '@jest/globals';

jest.doMock('../../middlewares/auth', () => ({
    authMiddleware: (req: any, _res: any, next: any) => {
        req.user = JSON.parse(String(req.headers['x-test-user']));
        next();
    },
    requireRole: (...roles: string[]) => (req: any, res: any, next: any) => {
        const userRoles = req.user.roles || [req.user.role];
        return userRoles.some((r: string) => roles.includes(r))
            ? next()
            : res.status(403).json({ success: false, message: 'Insufficient permissions' });
    },
    requirePermission: () => (_req: any, _res: any, next: any) => next(),
}));

/* eslint-disable @typescript-eslint/no-var-requires */
const prisma = require('../../utils/prisma').default;
const { errorHandler } = require('../../middlewares/errorHandler');
const shiftRouter = require('../../routes/cash-shift.routes').default;
const arqueoRouter = require('../../routes/cash-arqueo.routes').default;
const { CashArqueoService, ShiftCloseForbiddenError } = require('../../services/cash-arqueo.service');
const { SettingService } = require('../../services/setting.service');
/* eslint-enable @typescript-eslint/no-var-requires */

const app = express();
app.use(express.json());
app.use('/cash-shifts', shiftRouter);
app.use('/cash-arqueo', arqueoRouter);
app.use(errorHandler);

const cajero = { userId: 7, companyId: 5, role: 'CAJERO', roles: ['CAJERO'], branchId: 1 };
const cajeroOtraSucursal = { ...cajero, branchId: 2 };
const mesero = { userId: 8, companyId: 5, role: 'MESERO', roles: ['MESERO'], branchId: 1 };
const as = (u: object) => JSON.stringify(u);

afterEach(() => {
    jest.restoreAllMocks();
});

function mockOpenTx() {
    const tx = {
        $queryRaw: jest.fn(async () => []),
        user: { findFirst: jest.fn(async () => ({ id: 7 })) },
        cashRegister: { findFirst: jest.fn(async () => ({ id: 1, branchId: 1 })) },
        cashShift: {
            findFirst: jest.fn(async () => null),
            create: jest.fn(async (_args: unknown) => ({ id: 99 })),
        },
        cashCount: { createMany: jest.fn(async (_args: unknown) => ({ count: 0 })) },
    };
    jest.spyOn(prisma.cashRegister, 'findFirst').mockResolvedValue({ id: 1, branchId: 1, name: 'Caja 1' } as never);
    jest.spyOn(prisma, '$transaction').mockImplementation((async (cb: any) => cb(tx)) as never);
    return tx;
}

const open = (body: object) => request(app).post('/cash-shifts/open').set('x-test-user', as(cajero)).send(body);

describe('apertura con billetaje', () => {
    it('guarda filas OPEN_BILL/OPEN_COIN en la misma transacción, sin cantidades en cero', async () => {
        const tx = mockOpenTx();
        const res = await open({
            cashRegisterId: 1,
            startAmount: 1250.5,
            openingCount: {
                bills: [{ denomination: 1000, count: 1 }, { denomination: 200, count: 1 }, { denomination: 50, count: 0 }],
                coins: [{ denomination: 10, count: 4 }, { denomination: 5, count: 2 }, { denomination: 0.5, count: 1 }],
            },
        });
        expect(res.status).toBe(201);
        expect(((tx.cashShift.create as jest.Mock).mock.calls[0] as any)[0].data).not.toHaveProperty('openingCount');
        expect(tx.cashCount.createMany).toHaveBeenCalledWith({
            data: [
                { shiftId: 99, type: 'OPEN_BILL', denomination: 1000, count: 1 },
                { shiftId: 99, type: 'OPEN_BILL', denomination: 200, count: 1 },
                { shiftId: 99, type: 'OPEN_COIN', denomination: 10, count: 4 },
                { shiftId: 99, type: 'OPEN_COIN', denomination: 5, count: 2 },
                { shiftId: 99, type: 'OPEN_COIN', denomination: 0.5, count: 1 },
            ],
        });
    });

    it('rechaza 400 si el billetaje no suma el fondo inicial', async () => {
        const tx = mockOpenTx();
        const res = await open({ cashRegisterId: 1, startAmount: 500, openingCount: { bills: [{ denomination: 100, count: 4 }], coins: [] } });
        expect(res.status).toBe(400);
        expect(res.body.code).toBe('CASH_COUNT_MISMATCH');
        expect(res.body.message).toMatch(/no coincide con el total del billetaje/);
        expect(tx.cashShift.create).not.toHaveBeenCalled();
    });

    it.each([
        ['denominación inexistente', { bills: [{ denomination: 7, count: 1 }], coins: [] }, 7],
        ['cantidad negativa', { bills: [{ denomination: 100, count: -1 }], coins: [] }, 100],
        ['cantidad fraccionaria', { bills: [{ denomination: 100, count: 1.5 }], coins: [] }, 150],
        ['billetaje vacío', { bills: [], coins: [] }, 0],
    ])('rechaza 400: %s', async (_name, openingCount, startAmount) => {
        const tx = mockOpenTx();
        const res = await open({ cashRegisterId: 1, startAmount, openingCount });
        expect(res.status).toBe(400);
        expect(tx.cashShift.create).not.toHaveBeenCalled();
    });

    it('sin billetaje abre como antes (APK viejo) y no escribe CashCount', async () => {
        const tx = mockOpenTx();
        const res = await open({ cashRegisterId: 1, startAmount: 100 });
        expect(res.status).toBe(201);
        expect(tx.cashCount.createMany).not.toHaveBeenCalled();
    });
});

describe('el cierre no toca el billetaje de apertura', () => {
    it('borra solo los conteos que no son OPEN_*', async () => {
        const del = jest.fn(async (_args: unknown) => ({ count: 0 }));
        const tx = {
            $queryRaw: jest.fn(async () => []),
            cashShift: {
                findFirst: jest.fn(async () => ({ startAmount: 100, endDate: null, movements: [] })),
                update: jest.fn(async () => ({ id: 5, forceClosed: false, difference: 0 })),
            },
            cashCount: { deleteMany: del, createMany: jest.fn(async (_args: unknown) => ({ count: 1 })) },
        };
        jest.spyOn(CashArqueoService, 'previewClose').mockResolvedValue({
            difference: 0, requiresNote: false, exceedsTolerance: false, tolerance: 1,
            countedBreakdown: { usdBills: 0, exchangeRate: 0 },
        } as never);
        jest.spyOn(SettingService, 'getCurrencySymbol').mockResolvedValue('C$' as never);
        jest.spyOn(prisma, '$transaction').mockImplementation((async (cb: any) => cb(tx)) as never);
        await CashArqueoService.closeShiftWithArqueo(5, 5, 100, ['ADMIN'], 1, undefined,
            { bills: [{ denomination: 100, count: 1 }], coins: [] });
        expect(del).toHaveBeenCalledWith({ where: { shiftId: 5, type: { notIn: ['OPEN_BILL', 'OPEN_COIN'] } } });
    });
});

describe('reporte con billetaje de apertura', () => {
    it('getShiftDetails expone openingCount y deja fuera OPEN_* de counts', async () => {
        jest.spyOn(prisma.cashShift, 'findFirst').mockResolvedValue({
            id: 5, startAmount: 150, endAmount: null, endDate: null, movements: [], notes: null, forceClosed: false,
            closingExchangeRate: null, closedBy: null, user: { id: 7, name: 'Ana' },
            cashRegister: { id: 1, name: 'Caja 1', branchId: 1 },
        } as never);
        jest.spyOn(prisma.cashCount, 'findMany').mockResolvedValue([
            { id: 1, type: 'OPEN_BILL', denomination: '100', count: 1 },
            { id: 2, type: 'OPEN_COIN', denomination: '5', count: 10 },
            { id: 3, type: 'BILL', denomination: '50', count: 3 },
        ] as never);
        const d = await CashArqueoService.getShiftDetails(5, 5);
        expect(d.openingCount).toEqual({ bills: [{ denomination: 100, count: 1 }], coins: [{ denomination: 5, count: 10 }] });
        expect(d.counts).toEqual({ bills: [{ denomination: 50, count: 3 }], coins: [], usdBills: [] });
    });

    it('openingCount es null sin filas OPEN_*', async () => {
        jest.spyOn(prisma.cashShift, 'findFirst').mockResolvedValue({
            id: 5, startAmount: 150, movements: [], user: { id: 7, name: 'Ana' }, closedBy: null,
            cashRegister: { id: 1, name: 'Caja 1', branchId: 1 },
        } as never);
        jest.spyOn(prisma.cashCount, 'findMany').mockResolvedValue([] as never);
        expect((await CashArqueoService.getShiftDetails(5, 5)).openingCount).toBeNull();
    });
});

describe('CAJERO cierra turnos de otros de su sucursal', () => {
    const otherOwner = (branchId: number) => jest.spyOn(prisma.cashShift, 'findFirst').mockResolvedValue({ userId: 99, cashRegister: { branchId } } as never);

    it('misma sucursal: pasa la compuerta del dueño', async () => {
        otherOwner(1);
        const preview = jest.spyOn(CashArqueoService, 'previewClose').mockRejectedValue(new Error('stop') as never);
        await expect(CashArqueoService.closeShiftWithArqueo(1, 5, 100, ['CAJERO'], 7, undefined, undefined, { actorBranchId: 1 }))
            .rejects.toThrow('stop');
        expect(preview).toHaveBeenCalled();
    });

    it('otra sucursal: prohibido', async () => {
        otherOwner(2);
        await expect(CashArqueoService.closeShiftWithArqueo(1, 5, 100, ['CAJERO'], 7, undefined, undefined, { actorBranchId: 1 }))
            .rejects.toBeInstanceOf(ShiftCloseForbiddenError);
    });

    it('sin sucursal del actor: prohibido (falla cerrado)', async () => {
        otherOwner(1);
        await expect(CashArqueoService.closeShiftWithArqueo(1, 5, 100, ['CAJERO'], 7))
            .rejects.toBeInstanceOf(ShiftCloseForbiddenError);
    });

    it('MESERO no puede', async () => {
        otherOwner(1);
        await expect(CashArqueoService.closeShiftWithArqueo(1, 5, 100, ['MESERO'], 8, undefined, undefined, { actorBranchId: 1 }))
            .rejects.toBeInstanceOf(ShiftCloseForbiddenError);
    });

    it('CAJERO fuera de tolerancia con forceClose no se honra y la respuesta es ciega', async () => {
        jest.spyOn(prisma.cashShift, 'findFirst').mockImplementation((async (args: any) =>
            args?.select?.cashRegister && !args.select.userId ? { cashRegister: { branchId: 1 } }
                : { userId: 99, endDate: null, closedById: null, cashRegister: { branchId: 1 } }) as never);
        jest.spyOn(CashArqueoService, 'getShiftDetails').mockResolvedValue({ amounts: { expectedEndAmount: 100 } } as never);
        jest.spyOn(CashArqueoService, 'resolveTolerance').mockResolvedValue(1 as never);
        jest.spyOn(SettingService, 'getCurrencySymbol').mockResolvedValue('C$' as never);
        const res = await request(app).post('/cash-arqueo/5/close').set('x-test-user', as(cajero))
            .send({ endAmount: 90, bills: [{ denomination: 10, count: 9 }], coins: [], forceClose: true });
        expect(res.status).toBe(403);
        expect(res.body.code).toBe('CASH_DIFF_EXCEEDS_TOLERANCE');
        expect(res.body.message).not.toMatch(/\d/);
    });

    it('por la ruta: cajero de otra sucursal recibe 403 del alcance de sucursal', async () => {
        jest.spyOn(prisma.cashShift, 'findFirst').mockResolvedValue({ cashRegister: { branchId: 1 } } as never);
        const res = await request(app).post('/cash-arqueo/5/close').set('x-test-user', as(cajeroOtraSucursal))
            .send({ endAmount: 90, bills: [], coins: [] });
        expect(res.status).toBe(403);
    });

    it('por la ruta: MESERO no entra a cash-arqueo', async () => {
        const res = await request(app).post('/cash-arqueo/5/close').set('x-test-user', as(mesero))
            .send({ endAmount: 90, bills: [], coins: [] });
        expect(res.status).toBe(403);
    });
});
