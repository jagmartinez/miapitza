import { afterEach, beforeEach, describe, expect, it, jest } from '@jest/globals';

import prisma from '../../utils/prisma';
import { CashShiftService } from '../../services/cash-shift.service';
import { OrderService } from '../../services/order.service';
import { PaymentService } from '../../services/payment.service';
import { SettingService } from '../../services/setting.service';
import { KitchenPrintService } from '../../services/kitchen-print.service';

afterEach(() => {
    jest.restoreAllMocks();
});

const NO_BOX = 'No hay caja abierta en esta sucursal: pide al cajero que abra turno.';
const daysAgo = (n: number) => new Date(Date.now() - n * 24 * 60 * 60 * 1000);

// Shift rows as resolveShiftFor reads them (select with the opener's name).
const anaShift = () => ({ id: 8, userId: 3, startDate: new Date(Date.now() - 60_000), endDate: null, cashRegisterId: 1, user: { name: 'Ana' } });
const luisShift = () => ({ id: 9, userId: 4, startDate: new Date(Date.now() - 30_000), endDate: null, cashRegisterId: 2, user: { name: 'Luis' } });

type ShiftRow = { id: number; userId: number; startDate: Date; endDate: Date | null; cashRegisterId: number; branchId: number; user: { name: string } };
/**
 * In-memory CashShift table behind cashShift.findFirst: applies the where filters resolveShiftFor and the locked re-read
 * use, and the orderBy only when given (rows are listed newest first, so a missing orderBy picks the wrong one).
 */
function shiftTable(rows: ShiftRow[]) {
    return jest.fn(async (args: any) => {
        const w = args?.where ?? {};
        const match = rows.filter((r) =>
            (w.id === undefined || r.id === w.id)
            && (w.userId === undefined || r.userId === w.userId)
            && (w.cashRegister?.branchId === undefined || r.branchId === w.cashRegister.branchId)
            && (w.endDate !== null || r.endDate === null)
            && (!w.startDate?.lte || r.startDate <= w.startDate.lte)
            && (!w.startDate?.gte || r.startDate >= w.startDate.gte)
            && (!w.OR || w.OR.some((c: any) => (c.endDate === null ? r.endDate === null : r.endDate !== null && r.endDate > c.endDate.gt))));
        const ordered = args?.orderBy
            ? [...match].sort((a, b) => a.startDate.getTime() - b.startDate.getTime() || a.id - b.id)
            : match;
        return ordered[0] ?? null;
    });
}
const row = (id: number, userId: number, name: string, startDate: Date, branchId = 2): ShiftRow =>
    ({ id, userId, startDate, endDate: null, cashRegisterId: id * 10, branchId, user: { name } });

/**
 * cashShift.findFirst for the three lookups: own shift (where.userId, no id), branch-oldest shift (no userId, no id) and
 * the locked re-read (where.id).
 */
function shiftLookup(opts: { own?: unknown; central?: unknown }) {
    return jest.fn(async (args: any) => {
        const where = args?.where ?? {};
        if (where.id !== undefined) {
            const all = [opts.own, opts.central].filter(Boolean) as Array<{ id: number; cashRegisterId: number; startDate: Date }>;
            return all.find((s) => s.id === where.id) ?? null;
        }
        if (where.userId !== undefined) return opts.own ?? null;
        return opts.central ?? null;
    });
}

describe('Cash payment lands in the branch central shift', () => {
    beforeEach(() => {
        jest.spyOn(prisma.order, 'findFirst').mockResolvedValue({ tableId: null } as never);
        jest.spyOn(OrderService, 'autoDeliverIfSettled').mockResolvedValue({ delivered: true } as never);
    });

    const paidAt = new Date(Date.now() - 1_000);
    function cashTx(lookup: ReturnType<typeof shiftLookup>) {
        const tx = {
            $queryRaw: jest.fn(async (..._args: unknown[]) => []),
            order: {
                findFirst: jest.fn(async () => ({
                    id: 9, companyId: 1, branchId: 2, tableId: null, total: 100,
                    financialStatus: 'UNPAID', status: 'PREPARING', cashRegisterId: null,
                    discountCode: null, invoiceNumber: 'FAC-2-000009', invoiceFiscalStatus: 'ISSUED', payments: []
                })),
                update: jest.fn(async (_args: unknown) => ({}))
            },
            user: { findFirst: jest.fn(async () => ({ id: 7 })) },
            paymentMethod: { findFirst: jest.fn(async () => ({ id: 1, type: 'CASH' })) },
            payment: { create: jest.fn(async (_args: unknown) => ({ id: 55, orderId: 9, amount: 40, methodType: 'CASH', createdAt: paidAt })) },
            cashShift: { findFirst: lookup },
            cashMovement: { create: jest.fn(async (_args: any) => ({})) },
            setting: { findUnique: jest.fn(async () => null) },
            promotion: { findFirst: jest.fn(), updateMany: jest.fn() }
        };
        jest.spyOn(prisma, '$transaction').mockImplementation((async (cb: (db: typeof tx) => unknown) => cb(tx)) as never);
        return tx;
    }
    const pay = (userId: number) => PaymentService.create(1, { orderId: 9, paymentMethodId: 1, amount: 40 }, userId);

    it('(a) a cashier with an own shift posts cash to it, even when an older box is open', async () => {
        const tx = cashTx(shiftLookup({ own: luisShift(), central: anaShift() }));
        await pay(4);
        expect(tx.cashMovement.create).toHaveBeenCalledWith({
            data: expect.objectContaining({ shiftId: 9, type: 'IN', amount: 40, reference: 'PAY-55' })
        });
        expect(tx.payment.create).toHaveBeenCalledWith(expect.objectContaining({
            data: expect.objectContaining({ registeredById: 4 })
        }));
        // the own lookup is scoped to the order branch and to the cashier
        const ownWhere = (tx.cashShift.findFirst.mock.calls[0][0] as any).where;
        expect(ownWhere).toMatchObject({ userId: 4, companyId: 1, cashRegister: { branchId: 2 } });
        // resolved at the payment's own timestamp (the instant the report attributes it by)
        expect(ownWhere.startDate).toEqual({ lte: paidAt });
        // the chosen shift is locked before posting
        expect(tx.$queryRaw.mock.calls.some((c) => (c[1] as unknown) === 9)).toBe(true);
    });

    it('(b) a waiter without a shift posts cash to the open box of the branch', async () => {
        const tx = cashTx(shiftLookup({ central: anaShift() }));
        await pay(7);
        expect(tx.cashMovement.create).toHaveBeenCalledWith({
            data: expect.objectContaining({ shiftId: 8, type: 'IN', reference: 'PAY-55' })
        });
        // the payment is still registered by the waiter; the order joins the box register
        expect(tx.payment.create).toHaveBeenCalledWith(expect.objectContaining({
            data: expect.objectContaining({ registeredById: 7 })
        }));
        expect(tx.order.update).toHaveBeenCalledWith({ where: { id: 9 }, data: { cashRegisterId: 1 } });
        expect(tx.$queryRaw.mock.calls.some((c) => (c[1] as unknown) === 8)).toBe(true);
    });

    it('(c) with two open boxes the waiter cash goes to the oldest one of the order branch', async () => {
        const tx = cashTx(shiftTable([
            row(9, 4, 'Luis', new Date(Date.now() - 30_000)),
            row(8, 3, 'Ana', new Date(Date.now() - 60_000)),
            row(7, 5, 'Otra sucursal', new Date(Date.now() - 90_000), 3)
        ]) as never);
        await pay(7);
        expect(tx.cashMovement.create).toHaveBeenCalledWith({ data: expect.objectContaining({ shiftId: 8, type: 'IN' }) });
        expect(tx.order.update).toHaveBeenCalledWith({ where: { id: 9 }, data: { cashRegisterId: 80 } });
    });

    it('(c) a box of the same start time goes to the lowest id', async () => {
        const at = new Date(Date.now() - 60_000);
        const tx = cashTx(shiftTable([row(12, 4, 'Luis', at), row(11, 3, 'Ana', at)]) as never);
        await pay(7);
        expect(tx.cashMovement.create).toHaveBeenCalledWith({ data: expect.objectContaining({ shiftId: 11 }) });
    });

    it('a box left open from yesterday does not capture the cash while today\'s box is open', async () => {
        const tx = cashTx(shiftTable([
            row(6, 4, 'Luis', new Date(Date.now() - 60_000)),
            row(5, 3, 'Ana', daysAgo(1))
        ]) as never);
        await pay(7);
        expect(tx.cashMovement.create).toHaveBeenCalledWith({ data: expect.objectContaining({ shiftId: 6, type: 'IN' }) });
    });

    it('with only yesterday\'s box open the other-day error still applies', async () => {
        const tx = cashTx(shiftTable([row(5, 3, 'Ana', daysAgo(1))]) as never);
        await expect(pay(7)).rejects.toThrow('La caja abierta de Ana es de otro día: pídele que la cierre y abra una nueva.');
        expect(tx.cashMovement.create).not.toHaveBeenCalled();
    });

    it('(d) without any open box the cash payment is rejected with the exact text', async () => {
        const tx = cashTx(shiftLookup({}));
        await expect(pay(7)).rejects.toThrow(NO_BOX);
        expect(tx.cashMovement.create).not.toHaveBeenCalled();
    });

    it('(e) a box from another day is rejected naming its cashier', async () => {
        const tx = cashTx(shiftLookup({ central: { ...anaShift(), startDate: daysAgo(2) } }));
        await expect(pay(7)).rejects.toThrow('La caja abierta de Ana es de otro día: pídele que la cierre y abra una nueva.');
        expect(tx.cashMovement.create).not.toHaveBeenCalled();
    });

    it('(e) an own shift from another day keeps the current message', async () => {
        cashTx(shiftLookup({ own: { ...luisShift(), startDate: daysAgo(2) }, central: anaShift() }));
        await expect(pay(4)).rejects.toThrow('Tiene un turno de caja de un día anterior');
    });
});

describe('CashShiftService.salesBreakdown attributes each payment to exactly one shift', () => {
    // Ana (user 3, shift 10) 14:00-22:00 and Luis (user 4, shift 11) 15:00-23:00, same branch 5.
    const ana = { id: 10, userId: 3, startDate: new Date('2026-11-20T14:00:00Z'), endDate: new Date('2026-11-20T22:00:00Z'), cashRegister: { branchId: 5 } };
    const luis = { id: 11, userId: 4, startDate: new Date('2026-11-20T15:00:00Z'), endDate: new Date('2026-11-20T23:00:00Z'), cashRegister: { branchId: 5 } };
    const t = (hhmm: string) => new Date(`2026-11-20T${hhmm}:00Z`);
    // waiter 7 has no shift: his card payment at 16:00 is covered by both windows
    const waiterCard = { id: 1, orderId: 100, methodType: 'CARD', amount: 50, createdAt: t('16:00'), registeredById: 7, registeredBy: { name: 'Pedro' }, order: { discount: 5, tipAmount: 2 } };
    const luisCard = { id: 2, orderId: 200, methodType: 'CARD', amount: 30, createdAt: t('17:00'), registeredById: 4, registeredBy: { name: 'Luis' }, order: { discount: 0, tipAmount: 4 } };
    const anaTransfer = { id: 3, orderId: 300, methodType: 'BANK_TRANSFER', amount: 20, createdAt: t('14:30'), registeredById: 3, registeredBy: { name: 'Ana' }, order: { discount: 1, tipAmount: 0 } };
    const all = [waiterCard, luisCard, anaTransfer];

    beforeEach(() => {
        jest.spyOn(SettingService, 'getTimezone').mockResolvedValue('America/Managua' as never);
    });

    function arrange(window: { startDate: Date; endDate: Date }) {
        const inWindow = all.filter((p) => p.createdAt >= window.startDate && p.createdAt < window.endDate);
        const findMany = jest.spyOn(prisma.payment, 'findMany').mockImplementation((async (args: any) =>
            args?.where?.orderId
                ? all.filter((p) => args.where.orderId.in.includes(p.orderId))
                    .map((p) => ({ orderId: p.orderId, createdAt: p.createdAt, registeredById: p.registeredById }))
                : inWindow) as never);
        const shifts = jest.spyOn(prisma.cashShift, 'findMany').mockResolvedValue([
            { id: 10, userId: 3, startDate: ana.startDate, endDate: ana.endDate },
            { id: 11, userId: 4, startDate: luis.startDate, endDate: luis.endDate }
        ] as never);
        return { findMany, shifts };
    }

    it('(f) a waiter card payment counts only in the oldest shift; the cashier B payment only in B', async () => {
        const { findMany } = arrange(ana);
        const a = await CashShiftService.salesBreakdown(ana, 2, 0, { orderTotals: true });
        arrange(luis);
        const l = await CashShiftService.salesBreakdown(luis, 2, 0, { orderTotals: true });

        expect(a.salesByMethod).toEqual({ cash: 0, card: 50, transfer: 20, paymentCount: 2 });
        expect(l.salesByMethod).toEqual({ cash: 0, card: 30, transfer: 0, paymentCount: 1 });
        // discount and tip follow the same attribution: once each
        expect(a.discounts + l.discounts).toBe(6);
        expect(a.tips + l.tips).toBe(6);
        expect([a.discounts, l.discounts]).toEqual([6, 0]);
        expect([a.tips, l.tips]).toEqual([2, 4]);
        // the payment query no longer filters by the cashier
        const where = (findMany.mock.calls[0][0] as { where: Record<string, unknown> }).where;
        expect(where).not.toHaveProperty('registeredById');
        expect(where).toMatchObject({ status: 'ACTIVE', order: { companyId: 2, branchId: 5 } });
    });

    it('attributedPayments returns the payments the rule assigns with their registering user', async () => {
        arrange(ana);
        const rows = await CashShiftService.attributedPayments(ana, 2);
        expect(rows.map((p) => p.orderId).sort()).toEqual([100, 300]);
        expect(rows.find((p) => p.orderId === 100)).toMatchObject({ registeredById: 7, registeredBy: { name: 'Pedro' } });
    });

    it('a box left open from the previous day only keeps payments no same-day box covers', async () => {
        // X opened 2026-11-19 20:00 Managua and was never closed; Y opened 2026-11-20 09:00 Managua (15:00Z)
        const x = { id: 30, userId: 3, startDate: new Date('2026-11-20T02:00:00Z'), endDate: null };
        const y = { id: 31, userId: 4, startDate: new Date('2026-11-20T15:00:00Z'), endDate: null };
        const early = { ...waiterCard, id: 5, orderId: 501, createdAt: new Date('2026-11-20T14:00:00Z') }; // 08:00, before Y
        const late = { ...waiterCard, id: 6, orderId: 502, createdAt: new Date('2026-11-20T18:00:00Z') }; // 12:00, Y is open
        jest.spyOn(prisma.cashShift, 'findMany').mockResolvedValue([x, y] as never);
        jest.spyOn(prisma.payment, 'findMany').mockImplementation((async (args: any) =>
            [early, late].filter((p) => p.createdAt >= args.where.createdAt.gte)) as never);
        const ofX = await CashShiftService.attributedPayments({ ...x, cashRegister: { branchId: 5 } }, 2);
        const ofY = await CashShiftService.attributedPayments({ ...y, cashRegister: { branchId: 5 } }, 2);
        expect(ofX.map((p) => p.orderId)).toEqual([501]);
        expect(ofY.map((p) => p.orderId)).toEqual([502]);
    });

    it('a tie on start time goes to the lowest id', async () => {
        const same = new Date('2026-11-20T14:00:00Z');
        jest.spyOn(prisma.payment, 'findMany').mockResolvedValue([waiterCard] as never);
        jest.spyOn(prisma.cashShift, 'findMany').mockResolvedValue([
            { id: 21, userId: 4, startDate: same, endDate: null },
            { id: 20, userId: 3, startDate: same, endDate: null }
        ] as never);
        const twenty = await CashShiftService.attributedPayments({ id: 20, startDate: same, endDate: null, cashRegister: { branchId: 5 } }, 2);
        const twentyOne = await CashShiftService.attributedPayments({ id: 21, startDate: same, endDate: null, cashRegister: { branchId: 5 } }, 2);
        expect(twenty).toHaveLength(1);
        expect(twentyOne).toHaveLength(0);
    });
});

describe('CashShiftService.getActiveShiftStatus exposes the branch central shift', () => {
    beforeEach(() => {
        jest.spyOn(SettingService, 'getTimezone').mockResolvedValue('America/Managua' as never);
        jest.spyOn(prisma.setting, 'findUnique').mockResolvedValue(null as never);
    });

    it('(g) without an own shift and with branchId: hasActiveShift false and centralShift filled', async () => {
        jest.spyOn(prisma.cashShift, 'findFirst').mockImplementation((async (args: any) =>
            args?.where?.userId !== undefined ? null : anaShift()) as never);
        const status = await CashShiftService.getActiveShiftStatus(7, 1, 2);
        expect(status).toMatchObject({
            hasActiveShift: false,
            shift: null,
            requiresClose: false,
            centralShift: { id: 8, userName: 'Ana', branchId: 2, requiresClose: false }
        });
    });

    it('(g) a central shift from another day is flagged', async () => {
        jest.spyOn(prisma.cashShift, 'findFirst').mockImplementation((async (args: any) =>
            args?.where?.userId !== undefined ? null : { ...anaShift(), startDate: daysAgo(2) }) as never);
        const status = await CashShiftService.getActiveShiftStatus(7, 1, 2);
        expect((status as any).centralShift).toEqual({ id: 8, userName: 'Ana', branchId: 2, requiresClose: true });
    });

    it('(g) without an own shift and no open box: centralShift null', async () => {
        jest.spyOn(prisma.cashShift, 'findFirst').mockResolvedValue(null as never);
        const status = await CashShiftService.getActiveShiftStatus(7, 1, 2);
        expect(status).toMatchObject({ hasActiveShift: false, centralShift: null });
    });

    it('(g) with an own shift the response is unchanged and has no centralShift', async () => {
        const own = {
            id: 9, userId: 4, startDate: new Date(), endDate: null,
            cashRegister: { id: 2, name: 'Caja 2', branch: { id: 2, name: 'Centro' } }, user: { id: 4, name: 'Luis' }
        };
        jest.spyOn(prisma.cashShift, 'findFirst').mockResolvedValue(own as never);
        const status = await CashShiftService.getActiveShiftStatus(4, 1, 2);
        expect(status).toEqual({ hasActiveShift: true, shift: own, requiresClose: false, message: null });
        expect(status).not.toHaveProperty('centralShift');
    });
});

describe('Cash refund of a waiter without a shift', () => {
    it('(h) posts the reversal OUT to the branch central shift', async () => {
        jest.spyOn(prisma.payment, 'findFirst').mockResolvedValue({ orderId: 7, order: { tableId: null } } as never);
        const lookup = shiftLookup({ central: anaShift() });
        const tx = {
            $queryRaw: jest.fn(async (..._args: unknown[]) => []),
            payment: {
                findFirst: jest.fn(async () => ({
                    id: 11, orderId: 7, amount: 100, methodType: 'CASH', fiscalCreditNoteRefunds: [],
                    order: {
                        id: 7, branchId: 2, invoiceNumber: null, invoiceFiscalStatus: 'NONE', status: 'PREPARING', total: 100, tableId: null,
                        discountCode: null, payments: [{ id: 11, amount: 100 }], items: []
                    }
                })),
                update: jest.fn(async (_args: unknown) => ({}))
            },
            cashMovement: {
                findMany: jest.fn(async () => [{
                    type: 'IN', amount: 100, reference: 'PAY-11',
                    shift: { companyId: 1, cashRegister: { branchId: 2 } }
                }]),
                create: jest.fn(async (_args: unknown) => ({}))
            },
            cashShift: { findFirst: lookup },
            setting: { findUnique: jest.fn(async () => null) },
            user: { findFirst: jest.fn(async () => ({ id: 7 })) },
            order: { update: jest.fn(async (_args: unknown) => ({})), count: jest.fn(async () => 1) },
            promotion: { findFirst: jest.fn(async () => null), update: jest.fn(async (_args: unknown) => ({})) },
            auditLog: { create: jest.fn(async (_args: unknown) => ({})), findFirst: jest.fn(async (_args: unknown) => null) }
        };
        jest.spyOn(prisma, '$transaction').mockImplementation((async (cb: (db: typeof tx) => unknown) => cb(tx)) as never);

        await PaymentService.delete(11, 1, 7, 'Cliente devolvio');

        expect(tx.cashMovement.create).toHaveBeenCalledWith({
            data: expect.objectContaining({ shiftId: 8, type: 'OUT', reference: 'REV-PAY-11' })
        });
        const ownWhere = (lookup.mock.calls[0][0] as any).where;
        expect(ownWhere).toMatchObject({ userId: 7, companyId: 1, cashRegister: { branchId: 2 } });
    });
});

describe('Order cancellation cash refund of a waiter without a shift', () => {
    it('posts the reversal OUT to the branch central shift', async () => {
        jest.spyOn(OrderService, 'lockTableThenOrder').mockResolvedValue(undefined as never);
        jest.spyOn(KitchenPrintService, 'recordCancel').mockResolvedValue(undefined as never);
        jest.spyOn(KitchenPrintService, 'actorName').mockResolvedValue('Pedro' as never);
        const stop = new Error('stop after the cash ledger');
        const lookup = shiftTable([row(9, 4, 'Luis', new Date(Date.now() - 30_000)), row(8, 3, 'Ana', new Date(Date.now() - 60_000))]);
        const tx = {
            $queryRaw: jest.fn(async (..._args: unknown[]) => []),
            order: {
                findFirst: jest.fn(async () => ({
                    id: 41, companyId: 1, branchId: 2, userId: 7, status: 'DELIVERED', financialStatus: 'PAID',
                    invoiceNumber: null, splitInvoices: [], fiscalCreditNotes: [], table: null, tableId: null, items: [],
                    payments: [{ id: 11, amount: 100, methodType: 'CASH' }]
                }))
            },
            cashMovement: {
                findMany: jest.fn(async () => [{
                    type: 'IN', amount: 100, reference: 'PAY-11',
                    shift: { companyId: 1, cashRegister: { branchId: 2 } }
                }]),
                create: jest.fn(async (_args: unknown) => ({}))
            },
            cashShift: { findFirst: lookup },
            setting: { findUnique: jest.fn(async () => null) },
            // the rest of the cancellation is out of scope here
            payment: { updateMany: jest.fn(async () => { throw stop; }) }
        };

        await expect(OrderService.cancelWithTransaction(tx as never, 41, 1, 7, 'Cliente se fue', { allowPaidReversal: true }))
            .rejects.toBe(stop);
        expect(tx.cashMovement.create).toHaveBeenCalledWith({
            data: expect.objectContaining({ shiftId: 8, type: 'OUT', reference: 'REV-PAY-11' })
        });
        expect((lookup.mock.calls[0][0] as any).where).toMatchObject({ userId: 7, cashRegister: { branchId: 2 } });
    });
});
