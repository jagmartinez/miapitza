import { reportOf } from '../print/reportFixture';
import { reportView } from './reportModel';

describe('reportView sales summary', () => {
    it('maps totals, waiters, categories, products and cashOther when present', () => {
        const v = reportView({
            ...reportOf(),
            totals: { ordersPaid: 9, invoices: 4, averageTicket: 10.5, voids: { count: 2, amount: 30 } },
            byWaiter: [{ userId: 1, name: 'Ana', cash: 1, card: 2, transfer: 3, total: 6 }],
            cashOther: -5,
            byCategory: [{ name: 'Pizzas', quantity: 3, amount: 90 }],
            byProduct: [{ name: 'Margarita', quantity: 2, amount: 60 }],
        });
        expect(v.totals).toEqual({ ordersPaid: 9, invoices: 4, averageTicket: 10.5, voidCount: 2, voidAmount: 30 });
        expect(v.waiters).toEqual([{ name: 'Ana', cash: 1, card: 2, transfer: 3, total: 6 }]);
        expect(v.cashOther).toBe(-5);
        expect(v.categories).toEqual([{ name: 'Pizzas', quantity: 3, amount: 90 }]);
        expect(v.products).toEqual([{ name: 'Margarita', quantity: 2, amount: 60 }]);
    });

    it('leaves them null (cashOther 0) when the API predates them', () => {
        const v = reportView(reportOf());
        expect(v.totals).toBeNull();
        expect(v.waiters).toBeNull();
        expect(v.categories).toBeNull();
        expect(v.products).toBeNull();
        expect(v.cashOther).toBe(0);
    });
});
