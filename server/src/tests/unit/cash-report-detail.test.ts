import { afterEach, describe, expect, it, jest } from '@jest/globals';

import prisma from '../../utils/prisma';
import { CashArqueoService } from '../../services/cash-arqueo.service';
import { SettingService } from '../../services/setting.service';

describe('CashArqueoService.generateShiftReport detail: totals, by waiter, by category and by product', () => {
    afterEach(() => {
        jest.restoreAllMocks();
    });

    const start = new Date('2026-11-20T14:00:00Z');
    const end = new Date('2026-11-20T22:00:00Z');
    const at = (hhmm: string) => new Date(`2026-11-20T${hhmm}:00Z`);

    type Pay = { id: number; orderId: number; methodType: string; amount: number; createdAt: Date; registeredById: number | null; registeredBy: { name: string } | null };
    const pay = (id: number, orderId: number, methodType: string, amount: number, userId: number | null, name: string | null, hhmm = '20:00'): Pay => ({
        id, orderId, methodType, amount, createdAt: at(hhmm), registeredById: userId, registeredBy: name ? { name } : null
    });

    const item = (menuItemId: number, name: string, category: string | null, quantity: number, price: number, voidedQuantity = 0) => ({
        quantity, price, voidedQuantity,
        menuItem: { id: menuItemId, name, category: category ? { id: category.length, name: category } : null }
    });

    /**
     * Shift 9 of Ana (user 3), branch 5, 14:00-22:00. `cashSales` is the drawer's net cash (from movements).
     * `payments` are the ACTIVE payments of the window; `later` adds payments outside it (last payment lookup only).
     */
    function arrange(opts: { cashSales: number; payments: Pay[]; later?: Pay[]; orders?: unknown[] }) {
        jest.spyOn(CashArqueoService, 'getShiftDetails').mockResolvedValue({
            shift: { id: 9, cashRegister: 'Caja 1', user: 'Ana', startDate: start, endDate: end, status: 'CERRADO', notes: null },
            amounts: { startAmount: 50, expectedEndAmount: 50 + opts.cashSales, actualEndAmount: 50 + opts.cashSales, difference: 0, totalSalesCash: opts.cashSales, totalIn: opts.cashSales, totalOut: 0 },
            movements: { in: [], out: [] },
            counts: { bills: [], coins: [], usdBills: [] },
            reconciliation: { isBalanced: true, surplus: 0, deficit: 0 }
        } as never);
        jest.spyOn(SettingService, 'getCurrencySymbol').mockResolvedValue('C$' as never);
        jest.spyOn(SettingService, 'getTimezone').mockResolvedValue('America/Managua' as never);
        jest.spyOn(prisma.cashShift, 'findMany').mockResolvedValue([{ id: 9, userId: 3, startDate: start, endDate: end }] as never);
        jest.spyOn(prisma.cashShift, 'findFirst').mockResolvedValue({
            id: 9, userId: 3, startDate: start, endDate: end,
            cashRegister: { branchId: 5, branch: { name: 'Centro', address: null, phone: null, company: { name: 'Mia Pitza', ruc: 'J1' } } }
        } as never);
        const all = [...opts.payments, ...(opts.later ?? [])];
        const payments = jest.spyOn(prisma.payment, 'findMany').mockImplementation((async (args: any) =>
            args?.where?.orderId
                ? all.filter((p) => args.where.orderId.in.includes(p.orderId))
                    .sort((a, b) => b.createdAt.getTime() - a.createdAt.getTime() || b.id - a.id)
                    .map((p) => ({ orderId: p.orderId, createdAt: p.createdAt, registeredById: p.registeredById }))
                : opts.payments.map((p) => ({ ...p, order: { discount: 0, tipAmount: 0 } }))) as never);
        const orders = jest.spyOn(prisma.order, 'findMany').mockImplementation((async (args: any) =>
            (opts.orders ?? []).filter((o: any) => args.where.id.in.includes(o.id))) as never);
        return { payments, orders };
    }

    it('byWaiter rows reconcile with sales by method; cash the drawer got without a payment row goes to cashOther', async () => {
        arrange({
            // 80 charged in cash, but a 10 cash refund left the drawer: net cash sales 70
            cashSales: 70,
            payments: [
                pay(1, 1, 'CASH', 80, 3, 'Ana'),
                pay(2, 2, 'CARD', 30.25, 7, 'Pedro'),
                pay(3, 2, 'CARD', 30.25, 7, 'Pedro'),
                pay(4, 3, 'BANK_TRANSFER', 20, 7, 'Pedro'),
                pay(5, 4, 'OTHER', 5.1, 3, 'Ana'),
                pay(6, 5, 'CASH', 12.3, null, null)
            ]
        });
        const report = await CashArqueoService.generateShiftReport(9, 2);

        expect(report.byWaiter).toEqual([
            { userId: 3, name: 'Ana', cash: 80, card: 0, transfer: 5.1, total: 85.1 },
            { userId: 7, name: 'Pedro', cash: 0, card: 60.5, transfer: 20, total: 80.5 },
            { userId: null, name: 'Sin usuario', cash: 12.3, card: 0, transfer: 0, total: 12.3 }
        ]);
        const sum = (k: 'cash' | 'card' | 'transfer') => Math.round(report.byWaiter.reduce((n, w) => n + w[k] * 100, 0)) / 100;
        expect(report.cashOther).toBe(-22.3);
        expect(Math.round((sum('cash') + report.cashOther) * 100) / 100).toBe(report.salesByMethod.cash);
        expect(sum('card')).toBe(report.salesByMethod.card);
        expect(sum('transfer')).toBe(report.salesByMethod.transfer);
        // old fields untouched
        expect(report.salesByMethod).toEqual({ cash: 70, card: 60.5, transfer: 25.1, paymentCount: 5 });
    });

    it('a bill split in two payments counts once in product and category; orders whose last payment is elsewhere do not count', async () => {
        const { orders } = arrange({
            cashSales: 100,
            payments: [
                pay(1, 1, 'CASH', 100, 3, 'Ana', '19:00'),
                pay(2, 1, 'CARD', 130, 7, 'Pedro', '19:30'),
                pay(3, 2, 'CARD', 40, 3, 'Ana', '20:00')
            ],
            // order 2's last leg is charged after this shift closed
            later: [pay(4, 2, 'CARD', 40, 3, 'Ana', '22:30')],
            orders: [
                {
                    id: 1, invoiceNumber: 'A-0001', invoiceFiscalStatus: 'ISSUED', _count: { splitInvoices: 0 },
                    items: [item(10, 'Pizza Margarita', 'Pizzas', 2, 100), item(20, 'Coca Cola', 'Bebidas', 1, 30)]
                },
                {
                    id: 2, invoiceNumber: null, invoiceFiscalStatus: 'NOT_ISSUED', _count: { splitInvoices: 0 },
                    items: [item(10, 'Pizza Margarita', 'Pizzas', 1, 100)]
                }
            ]
        });
        const report = await CashArqueoService.generateShiftReport(9, 2);

        expect(orders).toHaveBeenCalledTimes(1);
        expect((orders.mock.calls[0][0] as any).where).toMatchObject({ id: { in: [1] }, companyId: 2 });
        expect(report.byProduct).toEqual([
            { name: 'Pizza Margarita', quantity: 2, amount: 200 },
            { name: 'Coca Cola', quantity: 1, amount: 30 }
        ]);
        expect(report.byCategory).toEqual([
            { name: 'Pizzas', quantity: 2, amount: 200 },
            { name: 'Bebidas', quantity: 1, amount: 30 }
        ]);
        // total sold 100 + 130 + 40 over one paid order
        expect(report.totals).toEqual({ ordersPaid: 1, invoices: 1, averageTicket: 270, voids: { count: 0, amount: 0 } });
    });

    it('excludes voided units from products and reports them as voids; counts split invoices', async () => {
        arrange({
            cashSales: 345,
            payments: [pay(1, 1, 'CASH', 230, 3, 'Ana'), pay(2, 2, 'CASH', 115, 3, 'Ana')],
            orders: [
                {
                    id: 1, invoiceNumber: null, invoiceFiscalStatus: 'SPLIT', _count: { splitInvoices: 2 },
                    items: [
                        // 3 pizzas ordered, 1 voided: the void lives in its own row with quantity 0
                        item(10, 'Pizza Margarita', 'Pizzas', 2, 100),
                        item(10, 'Pizza Margarita', 'Pizzas', 0, 100, 1),
                        item(30, 'Pan de ajo', null, 1, 30)
                    ]
                },
                {
                    id: 2, invoiceNumber: 'A-0002', invoiceFiscalStatus: 'ISSUED', _count: { splitInvoices: 0 },
                    items: [item(20, 'Coca Cola', 'Bebidas', 0, 30, 2), item(10, 'Pizza Margarita', 'Pizzas', 1, 100)]
                }
            ]
        });
        const report = await CashArqueoService.generateShiftReport(9, 2);

        expect(report.byProduct).toEqual([
            { name: 'Pizza Margarita', quantity: 3, amount: 300 },
            { name: 'Pan de ajo', quantity: 1, amount: 30 }
        ]);
        expect(report.byCategory).toEqual([
            { name: 'Pizzas', quantity: 3, amount: 300 },
            { name: 'Sin categoría', quantity: 1, amount: 30 }
        ]);
        expect(report.totals).toEqual({ ordersPaid: 2, invoices: 3, averageTicket: 172.5, voids: { count: 3, amount: 160 } });
        expect(report.cashOther).toBe(0);
    });

    it('a shift without sales has empty lists and zero totals', async () => {
        const { orders } = arrange({ cashSales: 0, payments: [] });
        const report = await CashArqueoService.generateShiftReport(9, 2);

        expect(report.byWaiter).toEqual([]);
        expect(report.byCategory).toEqual([]);
        expect(report.byProduct).toEqual([]);
        expect(report.totals).toEqual({ ordersPaid: 0, invoices: 0, averageTicket: 0, voids: { count: 0, amount: 0 } });
        expect(report.cashOther).toBe(0);
        expect(orders).not.toHaveBeenCalled();
    });
});
