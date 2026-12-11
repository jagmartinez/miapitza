import type { CountLine, ShiftReport, ShiftSummary } from '../../data/cashTypes';

export type SalesByMethod = NonNullable<ShiftSummary['summary']['salesByMethod']>;

export interface ReportView {
    register: string;
    shiftNo: number | null;
    cashier: string;
    start: string | null;
    end: string | null;
    startAmount: number;
    cashSales: number;
    moneyIn: number;
    moneyOut: number;
    refunds: number;
    expected: number | null;
    counted: number | null;
    difference: number | null;
    status: 'CUADRADO' | 'SOBRANTE' | 'FALTANTE' | null;
    rate: number | null;
    bills: CountLine[];
    coins: CountLine[];
    usdBills: CountLine[];
    /** The close saved a denomination count. Without one (force close, close with only the total) nothing can be split into córdobas and dólares. */
    hasBreakdown: boolean;
    /** Opening float count (NIO), denominations high to low with their subtotals; null when the shift was opened without one. */
    opening: { rows: { denomination: number; count: number; kind: 'bill' | 'coin' }[]; total: number } | null;
    nioCounted: number;
    usd: number;
    usdInNio: number;
    notes: string;
    sales: SalesByMethod | null;
    discounts: number | null;
    tips: number | null;
    salesTotal: number | null;
    /** Sales summary; null when the API predates it (the ticket then skips the section). */
    totals: { ordersPaid: number; invoices: number; averageTicket: number; voidCount: number; voidAmount: number } | null;
    waiters: { name: string; cash: number; card: number; transfer: number; total: number }[] | null;
    cashOther: number;
    categories: { name: string; quantity: number; amount: number }[] | null;
    products: { name: string; quantity: number; amount: number }[] | null;
}

const n = (v: unknown): number => (typeof v === 'number' && Number.isFinite(v) ? v : Number(v) || 0);
const cents = (v: number) => Math.round(v * 100);
const sumLines = (rows: CountLine[]) => rows.reduce((t, r) => t + n(r.denomination) * n(r.count), 0);
const byDenom = (rows: CountLine[] | undefined) =>
    (rows ?? []).filter((r) => n(r.count) > 0).map((r) => ({ denomination: n(r.denomination), count: n(r.count) })).sort((a, b) => b.denomination - a.denomination);

/** One reading of the server report, shared by the screen and the ticket so both always agree. Amounts are the server's; nothing is recomputed except the denomination subtotals. */
export function reportView(report: ShiftReport): ReportView {
    const sales = report.salesByMethod ?? null;
    const a = report.amounts ?? {};
    const bills = byDenom(report.counts?.bills);
    const coins = byDenom(report.counts?.coins);
    const usdBills = byDenom(report.counts?.usdBills);
    const ob = byDenom(report.openingCount?.bills);
    const oc = byDenom(report.openingCount?.coins);
    const opening = report.openingCount && ob.length + oc.length > 0 ? { rows: [...ob.map((r) => ({ ...r, kind: 'bill' as const })), ...oc.map((r) => ({ ...r, kind: 'coin' as const }))], total: cents(sumLines(ob) + sumLines(oc)) / 100 } : null;
    const rate = typeof report.shift.closingExchangeRate === 'number' ? report.shift.closingExchangeRate : null;
    const counted = a.actualEndAmount == null ? null : n(a.actualEndAmount);
    const expected = a.expectedEndAmount == null ? null : n(a.expectedEndAmount);
    const difference = a.difference == null ? null : n(a.difference);
    const nioCents = cents(sumLines(bills) + sumLines(coins));
    const usd = sumLines(usdBills);
    // Like the count screen: the part of the counted total that is not córdobas is the dollars at the day's rate.
    const usdInNio = counted == null || usdBills.length === 0 ? 0 : (cents(counted) - nioCents) / 100;
    return {
        register: report.shift.cashRegister ?? 'Caja',
        shiftNo: typeof report.shift.id === 'number' ? report.shift.id : null,
        cashier: report.shift.user ?? '',
        start: report.shift.startDate ?? null,
        end: report.shift.endDate ?? null,
        startAmount: n(a.startAmount),
        cashSales: n(a.totalSalesCash),
        moneyIn: n(a.otherIncome),
        moneyOut: n(a.otherOutflows),
        refunds: n(a.cashRefunds),
        expected,
        counted,
        difference,
        status: difference == null ? null : difference > 0 ? 'SOBRANTE' : difference < 0 ? 'FALTANTE' : 'CUADRADO',
        rate,
        bills,
        coins,
        usdBills,
        opening,
        hasBreakdown: bills.length + coins.length + usdBills.length > 0,
        nioCounted: nioCents / 100,
        usd,
        usdInNio,
        notes: typeof report.shift.notes === 'string' ? report.shift.notes.trim() : '',
        sales,
        discounts: typeof report.discounts === 'number' ? report.discounts : null,
        tips: typeof report.tips === 'number' ? report.tips : null,
        totals: report.totals
            ? { ordersPaid: n(report.totals.ordersPaid), invoices: n(report.totals.invoices), averageTicket: n(report.totals.averageTicket), voidCount: n(report.totals.voids?.count), voidAmount: n(report.totals.voids?.amount) }
            : null,
        waiters: Array.isArray(report.byWaiter)
            ? report.byWaiter.map((w) => ({ name: String(w.name ?? ''), cash: n(w.cash), card: n(w.card), transfer: n(w.transfer), total: n(w.total) }))
            : null,
        cashOther: n(report.cashOther),
        categories: Array.isArray(report.byCategory) ? report.byCategory.map((r) => ({ name: String(r.name ?? ''), quantity: n(r.quantity), amount: n(r.amount) })) : null,
        products: Array.isArray(report.byProduct) ? report.byProduct.map((r) => ({ name: String(r.name ?? ''), quantity: n(r.quantity), amount: n(r.amount) })) : null,
        salesTotal: sales ? (cents(sales.cash) + cents(sales.card) + cents(sales.transfer)) / 100 : null,
    };
}
