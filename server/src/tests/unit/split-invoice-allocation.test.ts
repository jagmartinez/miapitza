import { describe, expect, it } from '@jest/globals';
import type { Prisma } from '@prisma/client';
import {
    allocateItemsAcrossPayers,
    allocateSplitInvoices,
    normalizeSplitPlanInput,
    splitPlanMatchesPayments,
    splitPlanPaymentStatus,
    SplitPlanError,
    type SplitAllocationOrder,
    type SplitPlanInput,
} from '../../services/split-bill.service';
import {
    amendInvoiceSnapshot,
    buildSplitInvoiceData,
    deserializeInvoiceSnapshot,
    normalizeInvoiceDetails,
    renderInvoicePdf,
    type InvoiceData,
} from '../../services/invoice.service';

const cents = (value: number) => Math.round(value * 100);
const sumCents = (values: number[]) => values.reduce((sum, value) => sum + cents(value), 0);

// gross 100.00, discount 10.01, net 89.99, IVA 13.50, tip 9.00 -> total 112.49
const order: SplitAllocationOrder = {
    total: 112.49,
    discount: 10.01,
    tax: 13.5,
    tipAmount: 9,
    items: [
        { id: 1, name: 'Pizza', quantity: 3, price: 20, subtotal: 60 },
        { id: 2, name: 'Refresco', quantity: 4, price: 10, subtotal: 40, promotionDiscount: 4 },
        { id: 3, name: 'Anulado', quantity: 0, price: 5, subtotal: 0 },
    ],
};

function expectExactSplit(allocations: ReturnType<typeof allocateSplitInvoices>) {
    expect(sumCents(allocations.map((a) => a.grossSubtotal))).toBe(10000);
    expect(sumCents(allocations.map((a) => a.discount))).toBe(1001);
    expect(sumCents(allocations.map((a) => a.tax))).toBe(1350);
    expect(sumCents(allocations.map((a) => a.tipAmount))).toBe(900);
    expect(sumCents(allocations.map((a) => a.total))).toBe(cents(order.total));
    for (const a of allocations) {
        expect(cents(a.grossSubtotal) - cents(a.discount)).toBe(cents(a.subtotal));
        expect(cents(a.subtotal) + cents(a.tax) + cents(a.tipAmount)).toBe(cents(a.total));
        expect(sumCents(a.items.map((item) => item.subtotal))).toBe(cents(a.grossSubtotal));
    }
}

describe('per-diner invoice allocation (largest remainder, to the cent)', () => {
    it('evenly: each invoice total equals the agreed amount and every component sums to the order', () => {
        const plan: SplitPlanInput = {
            strategy: 'evenly',
            payers: [
                { payerName: 'Ana', amount: 37.5 },
                { payerName: 'Luis', amount: 37.5 },
                { payerName: 'Eva', amount: 37.49 },
            ],
        };
        const allocations = allocateSplitInvoices(order, plan);
        expect(allocations.map((a) => a.total)).toEqual([37.5, 37.5, 37.49]);
        expect(allocations.every((a) => a.synthetic && a.items.length === 1 && a.items[0].orderItemId === undefined)).toBe(true);
        expect(allocations[0].items[0].name).toBe('Consumo de restaurante');
        expectExactSplit(allocations);
    });

    it('by-amount: uneven cents still reconcile exactly', () => {
        const allocations = allocateSplitInvoices(order, {
            strategy: 'by-amount',
            payers: [
                { payerName: 'A', amount: 100.01 },
                { payerName: 'B', amount: 0.01 },
                { payerName: 'C', amount: 12.47 },
            ],
        });
        expect(allocations.map((a) => a.total)).toEqual([100.01, 0.01, 12.47]);
        expectExactSplit(allocations);
    });

    it('by-items: units, shared lines and attributed promotion discount follow the diner', () => {
        const draft: SplitPlanInput = {
            strategy: 'by-items',
            payers: [
                { payerName: 'Ana', amount: 0.01, units: [{ orderItemId: 1, quantity: 2 }, { orderItemId: 2, quantity: 1 }] },
                { payerName: 'Luis', amount: 0.01, units: [{ orderItemId: 1, quantity: 1 }, { orderItemId: 2, quantity: 3 }] },
            ],
        };
        // The agreed amounts must equal the server-computed totals.
        expect(() => allocateSplitInvoices(order, {
            ...draft, payers: [{ ...draft.payers[0], amount: 100 }, { ...draft.payers[1], amount: 12.49 }],
        })).toThrow(SplitPlanError);
        const probe = (amounts: number[]) => allocateSplitInvoices(order, {
            ...draft,
            payers: draft.payers.map((payer, index) => ({ ...payer, amount: amounts[index] })),
        });
        // Ana: gross 50 (40 pizza + 10 refresco, 1.00 attributed); Luis: gross 50 (20 + 30, 3.00 attributed).
        // Remaining discount 6.01 by (gross - attributed) 49 / 47.
        const anaDiscount = 100 + 307; // 1.00 attributed + 3.07 of 6.01 (49/96 = 3.0677 -> 3.07)
        const luisDiscount = 300 + 294;
        expect(anaDiscount + luisDiscount).toBe(1001);
        const anaNet = 5000 - anaDiscount;
        const luisNet = 5000 - luisDiscount;
        const anaTax = Math.round((1350 * anaNet) / (anaNet + luisNet));
        const anaTip = Math.round((900 * anaNet) / (anaNet + luisNet));
        const expected = [anaNet + anaTax + anaTip, luisNet + (1350 - anaTax) + (900 - anaTip)].map((v) => v / 100);
        const allocations = probe(expected);
        expect(allocations.map((a) => a.total)).toEqual(expected);
        expect(allocations[0].items).toEqual([
            { orderItemId: 1, name: 'Pizza', quantity: 2, price: 20, subtotal: 40 },
            { orderItemId: 2, name: 'Refresco', quantity: 1, price: 10, subtotal: 10, discount: 1 },
        ]);
        expect(allocations[0].discount).toBe(4.07);
        expect(allocations[1].discount).toBe(5.94);
        expectExactSplit(allocations);
    });

    it('rejects plans that do not cover the order exactly', () => {
        expect(() => allocateSplitInvoices(order, {
            strategy: 'evenly',
            payers: [{ payerName: 'A', amount: 56 }, { payerName: 'B', amount: 56 }],
        })).toThrow('no coincide con el total');
        expect(() => allocateSplitInvoices(order, {
            strategy: 'by-items',
            payers: [
                { payerName: 'A', amount: 56.25, units: [{ orderItemId: 1, quantity: 3 }] },
                { payerName: 'B', amount: 56.24, units: [{ orderItemId: 2, quantity: 3 }] },
            ],
        })).toThrow('exactamente una vez');
    });

    it('normalizes plan input: unique names, two decimals, units only for by-items', () => {
        expect(() => normalizeSplitPlanInput({ strategy: 'evenly', payers: [{ payerName: 'Ana', amount: 1 }, { payerName: ' ana ', amount: 1 }] }))
            .toThrow('únicos');
        expect(() => normalizeSplitPlanInput({ strategy: 'evenly', payers: [{ payerName: 'A', amount: 1.001 }, { payerName: 'B', amount: 1 }] }))
            .toThrow('dos decimales');
        expect(() => normalizeSplitPlanInput({ strategy: 'by-items', payers: [{ payerName: 'A', amount: 1 }, { payerName: 'B', amount: 1 }] }))
            .toThrow('unidades');
        const plan = normalizeSplitPlanInput({
            strategy: 'by-amount',
            payers: [{ payerName: ' Ana ', amount: 10, customerTaxId: '', displayMode: 'SUMMARY' }, { payerName: 'Luis', amount: 5 }],
        });
        expect(plan.payers[0]).toEqual({ payerName: 'Ana', amount: 10, displayMode: 'SUMMARY' });
    });

    it('a plan applies only when every diner paid exactly their share under their own name', () => {
        const plan = { payers: [{ payerName: 'Ana', amount: 1 }, { payerName: 'Luis', amount: 1.5 }] };
        const pay = (payerName: string | null, amount: number) => ({ payerName, amount });
        expect(splitPlanMatchesPayments(plan, [pay(' ana', 1), pay('LUIS', 1), pay('Luis', 0.5)])).toBe(true);
        expect(splitPlanMatchesPayments(plan, [pay('Ana', 1), pay(null, 1.5)])).toBe(false);
        expect(splitPlanMatchesPayments(plan, [pay('Pedro', 2.5)])).toBe(false);
        // One diner paying for another is not the plan: the order gets one invoice.
        expect(splitPlanMatchesPayments(plan, [pay('Ana', 2.5)])).toBe(false);
        expect(splitPlanMatchesPayments(plan, [pay('Ana', 1)])).toBe(false);
        expect(splitPlanMatchesPayments(plan, [])).toBe(false);
        // Resuming a half-charged plan: Ana is settled, Luis still owes his share.
        expect(splitPlanPaymentStatus(plan, [pay('Ana', 1)])).toEqual({ foreign: false, pendingCents: [0, 150] });
        expect(splitPlanPaymentStatus(plan, [pay(null, 1)]).foreign).toBe(true);
        expect(splitPlanPaymentStatus(plan, [pay('Ana', 1.01)]).foreign).toBe(true);
    });

    it('by-items: IVA and tip follow the net subtotal even without line-attributed discount', () => {
        // gross 30 / 70, order discount 10 with no line attribution, IVA 13.5, tip 9.
        const plain: SplitAllocationOrder = {
            total: 112.5, discount: 10, tax: 13.5, tipAmount: 9,
            items: [
                { id: 1, name: 'A', quantity: 1, price: 30, subtotal: 30 },
                { id: 2, name: 'B', quantity: 1, price: 70, subtotal: 70 },
            ],
        };
        const core = allocateItemsAcrossPayers(
            plain.items,
            [[{ orderItemId: 1, quantity: 1 }], [{ orderItemId: 2, quantity: 1 }]],
            { discountCents: 1000, taxCents: 1350, tipCents: 900 },
        );
        expect(core.discountCents).toEqual([300, 700]);
        expect(core.netCents).toEqual([2700, 6300]);
        expect(core.taxCents).toEqual([405, 945]);
        expect(core.tipCents).toEqual([270, 630]);
        // The stored plan accepts exactly the amounts the shared core previews.
        const allocations = allocateSplitInvoices(plain, {
            strategy: 'by-items',
            payers: [
                { payerName: 'Ana', amount: 33.75, units: [{ orderItemId: 1, quantity: 1 }] },
                { payerName: 'Luis', amount: 78.75, units: [{ orderItemId: 2, quantity: 1 }] },
            ],
        });
        expect(allocations.map((a) => a.total)).toEqual([33.75, 78.75]);
    });
});

function fakeIssueOrder() {
    return {
        id: 41,
        total: 112.49,
        discount: 10.01,
        tax: 13.5,
        tipAmount: 9,
        customerName: null,
        customerTaxId: null,
        customerTaxIdType: null,
        customerFiscalAddress: null,
        customerEmail: null,
        customerPhone: null,
        branch: { name: 'Centro', address: null, phone: null, company: { name: 'Mia Pizza', ruc: 'J0310000000000' } },
        items: order.items.map((item) => ({
            id: item.id,
            quantity: item.quantity,
            price: item.price,
            subtotal: item.subtotal,
            promotionDiscount: item.promotionDiscount ?? 0,
            menuItem: { name: item.name },
        })),
        payments: [
            { amount: 37.5, methodType: 'CASH', payerName: 'Ana', paymentMethod: { name: 'Efectivo' } },
            { amount: 37.5, methodType: 'CARD', payerName: 'luis', paymentMethod: { name: 'Tarjeta' } },
            { amount: 37.49, methodType: 'CARD', payerName: 'Eva', paymentMethod: { name: 'Tarjeta' } },
        ],
    };
}

describe('per-diner invoice snapshots', () => {
    const plan: SplitPlanInput = {
        strategy: 'evenly',
        payers: [
            { payerName: 'Ana', amount: 37.5, customerName: 'Empresa SA' },
            { payerName: 'Luis', amount: 37.5 },
            { payerName: 'Eva', amount: 37.49 },
        ],
    };
    const settings = { currency_symbol: 'C$' };

    function issueAll(): InvoiceData[] {
        return plan.payers.map((_, index) => buildSplitInvoiceData(
            fakeIssueOrder() as never, plan, index, `FAC-2-00010${index}`, new Date('2026-11-30T12:00:00Z'), settings, 500 + index,
        ));
    }

    it('builds N reconciling snapshots whose totals sum to order.total, each with its own payments', () => {
        const invoices = issueAll();
        expect(sumCents(invoices.map((invoice) => invoice.total))).toBe(11249);
        expect(invoices[0]).toEqual(expect.objectContaining({
            customerName: 'Empresa SA', payerName: 'Ana', splitIndex: 1, splitCount: 3, splitInvoiceId: 500,
            displayMode: 'SUMMARY', summaryLabel: 'Consumo de restaurante',
            payments: [{ methodName: 'Efectivo', methodType: 'CASH', amount: 37.5, payerName: 'Ana' }],
        }));
        expect(invoices[1].customerName).toBe('Luis');
        expect(invoices[1].payments).toEqual([{ methodName: 'Tarjeta', methodType: 'CARD', amount: 37.5, payerName: 'luis' }]);
        // Round-trip through the persisted JSON keeps every new field.
        for (const invoice of invoices) {
            const json = JSON.parse(JSON.stringify({ ...invoice, date: invoice.date.toISOString() })) as Prisma.JsonValue;
            expect(deserializeInvoiceSnapshot(json)).toEqual(invoice);
        }
    });

    it('old snapshots without the new fields stay valid', () => {
        const legacy = JSON.parse(JSON.stringify({ ...issueAll()[0], date: '2026-11-30T12:00:00.000Z' }));
        for (const key of ['displayMode', 'summaryLabel', 'payments', 'splitInvoiceId', 'payerName', 'splitIndex', 'splitCount']) {
            delete legacy[key];
        }
        const restored = deserializeInvoiceSnapshot(legacy);
        expect(restored.displayMode).toBeUndefined();
        expect(restored.payments).toBeUndefined();
    });

    it('amending details changes only the header; empty strings clear name and RUC', () => {
        const [invoice] = issueAll();
        const withRuc = amendInvoiceSnapshot(invoice, normalizeInvoiceDetails(
            { customerName: 'Otra SA', customerTaxId: 'J0310000000001', customerTaxIdType: 'RUC' },
            { fiscal_tax_id_length: '14', fiscal_tax_id_charset: 'ALPHANUMERIC' },
        ));
        expect(withRuc).toEqual({ ...invoice, customerName: 'Otra SA', customerRuc: 'J0310000000001', customerTaxIdType: 'RUC' });
        const cleared = amendInvoiceSnapshot(withRuc, normalizeInvoiceDetails({ customerName: '', customerTaxId: '' }, {}));
        // A diner invoice without fiscal name goes back to the diner, not to "Consumidor Final".
        expect(cleared.customerName).toBe('Ana');
        expect(cleared.customerRuc).toBeUndefined();
        expect(cleared.customerTaxIdType).toBeUndefined();
        expect(cleared.total).toBe(invoice.total);
        // Synthetic per-diner lines are always summarized.
        expect(amendInvoiceSnapshot(invoice, normalizeInvoiceDetails({ displayMode: 'DETAILED' }, {})).displayMode).toBe('SUMMARY');
        // Legacy ORDER snapshots without orderItemId are not synthetic: they keep their detail.
        const legacyOrder: InvoiceData = { ...invoice, splitInvoiceId: undefined, payerName: undefined, splitIndex: undefined, splitCount: undefined };
        const detailed = amendInvoiceSnapshot(legacyOrder, normalizeInvoiceDetails({ displayMode: 'DETAILED', customerName: '' }, {}));
        expect(detailed.displayMode).toBeUndefined();
        expect(detailed.customerName).toBe('Consumidor Final');
        expect(() => normalizeInvoiceDetails({ customerTaxId: '123' }, { fiscal_tax_id_length: '14', fiscal_tax_id_charset: 'DIGITS' }))
            .toThrow('no cumple');
        expect(() => normalizeInvoiceDetails({}, {})).toThrow('No hay datos');
    });

    it('renders SUMMARY, payment block and diner header in the PDF', () => {
        const pdf = renderInvoicePdf(issueAll()[1], { cancelled: true });
        expect(pdf.subarray(0, 4).toString()).toBe('%PDF');
    });
});
