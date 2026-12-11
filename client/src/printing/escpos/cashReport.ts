import { buildCashShiftReportHtml, getMovementAuditLabel, getMovementPaymentOrigin } from '../../pages/cashShiftReport';
import type { CashMovement } from '../../types';
import { EscPosBuilder, type EscPosConfig } from './builder';
import { CASH_DENOMINATIONS } from '../../utils/cashDenominations';
import { formatAmount, labelValue, ticketText, wrap } from './text';

interface SalesLine { name: string; quantity: number; amount: number }
interface WaiterLine { userId?: number | null; name: string; cash: number; card: number; transfer: number; total: number }
/** Sales summary of the closing report (server `generateShiftReport`); absent on an old API. */
interface CashShiftReportSummary {
    totals?: { ordersPaid: number; invoices: number; averageTicket: number; voids: { count: number; amount: number } } | null;
    byWaiter?: WaiterLine[] | null;
    cashOther?: number | null;
    byCategory?: SalesLine[] | null;
    byProduct?: SalesLine[] | null;
}

export type CashShiftReportInput = Parameters<typeof buildCashShiftReportHtml>[0] & CashShiftReportSummary;

const money = (v: unknown) => formatAmount(v || 0);

function stamp(value: string | Date | null | undefined): string {
    if (!value) return '';
    const d = new Date(value);
    if (Number.isNaN(d.getTime())) return '';
    const p = (n: number) => String(n).padStart(2, '0');
    return `${p(d.getDate())}/${p(d.getMonth() + 1)}/${d.getFullYear()} ${p(d.getHours())}:${p(d.getMinutes())}`;
}
const hhmm = (value: string) => {
    const s = stamp(value);
    return s ? s.slice(11) : '--:--';
};

/** Reporte de cierre de turno para la impresora térmica: los mismos datos que `buildCashShiftReportHtml`. */
export function cashReportTicket(data: CashShiftReportInput, cfg: EscPosConfig): Uint8Array {
    const { shift, amounts, movements, counts, symbol, header, salesByMethod, discounts, tips, totals, byWaiter, cashOther, byCategory, byProduct, openingCount } = data;
    const b = new EscPosBuilder(cfg);
    const W = b.width;
    const t = (s: unknown) => ticketText(String(s ?? ''), cfg.codePage);
    const cur = t(symbol);
    const m = (v: unknown) => `${cur} ${money(v)}`;
    const wrapped = (s: string, prefix = '') => {
        const pad = ' '.repeat(prefix.length);
        wrap(t(s), W - prefix.length).forEach((l, i) => b.text((i === 0 ? prefix : pad) + l));
    };

    b.init().align('center');
    // Encabezado de la empresa y sucursal, como el reporte HTML.
    if (header?.companyName) {
        b.bold(true);
        wrapped(header.companyName);
        b.bold(false);
    }
    if (header?.ruc) wrapped(`RUC ${header.ruc}`);
    const branchLine = [header?.branchName, header?.branchAddress, header?.branchPhone ? `Tel. ${header.branchPhone}` : ''].filter(Boolean).join(' - ');
    if (branchLine) wrapped(branchLine);
    b.bold(true).size('double');
    for (const l of wrap('CIERRE DE CAJA', Math.floor(W / 2))) b.text(l);
    b.size('normal').bold(false);
    wrapped(`Turno #${shift.id}`);
    b.align('left').rule('=');
    wrapped(`Caja: ${shift.cashRegister}`);
    wrapped(`Cajero: ${shift.user}`);
    b.text(`Apertura: ${stamp(shift.startDate)}`);
    b.text(`Cierre: ${shift.endDate ? stamp(shift.endDate) : 'Pendiente'}`);
    b.rule('-');

    b.bold(true).text('RESUMEN DE TOTALES').bold(false);
    b.line('Monto inicial', m(amounts.startAmount));
    b.line('Ventas netas efectivo', `+ ${m(amounts.totalSalesCash ?? data.salesCash ?? 0)}`);
    b.line('Otros ingresos de caja', `+ ${m(amounts.otherIncome)}`);
    b.line('Gastos / retiros', `- ${m(amounts.otherOutflows)}`);
    b.rule('-').bold(true);
    b.line('Monto esperado', amounts.expectedEndAmount === undefined ? 'Oculto hasta cerrar' : m(amounts.expectedEndAmount));
    b.bold(false);
    b.text('');
    b.bold(true).text('RESULTADOS DEL ARQUEO').bold(false);
    b.line('Monto contado', m(amounts.actualEndAmount));
    if (amounts.expectedEndAmount !== undefined) b.bold(true).line('Diferencia', m(amounts.difference)).bold(false);
    b.rule('-');

    if (salesByMethod) {
        const finite = (v: unknown): v is number => typeof v === 'number' && Number.isFinite(v);
        const rows = [
            { label: 'Efectivo', value: Number(salesByMethod.cash) },
            { label: 'Tarjeta', value: Number(salesByMethod.card) },
            { label: 'Transferencia / otros', value: Number(salesByMethod.transfer) },
        ].filter((row) => Number.isFinite(row.value));
        b.bold(true).text('VENTAS POR MEDIO DE PAGO').bold(false);
        for (const row of rows) b.line(row.label, m(row.value));
        b.bold(true).line('Total vendido', m(rows.reduce((sum, row) => sum + row.value, 0))).bold(false);
        if (!totals) b.line(t('Órdenes cobradas'), String(Number(salesByMethod.paymentCount) || 0));
        if (finite(discounts) && discounts > 0) b.line('Descuentos aplicados', m(discounts));
        if (finite(tips) && tips > 0) b.line('Propinas', m(tips));
        b.rule('-');
    }

    // Sales summary: each section prints only when the server sent it.
    const num = (v: unknown) => (Number.isFinite(Number(v)) ? Number(v) : 0);
    if (totals) {
        b.bold(true).text('TOTALES').bold(false);
        b.line(t('Órdenes cobradas'), String(num(totals.ordersPaid)));
        b.line('Facturas', String(num(totals.invoices)));
        b.line('Ticket promedio', m(totals.averageTicket));
        labelValue('Anulaciones', `${num(totals.voids?.count)} (${m(totals.voids?.amount)})`, W).forEach((l) => b.text(l));
        b.rule('-');
    }
    if (Array.isArray(byWaiter) && byWaiter.length > 0) {
        b.bold(true).text('POR MESERO').bold(false);
        for (const w of byWaiter) {
            const total = m(w.total);
            b.bold(true);
            labelValue(t(w.name || 'Sin usuario'), total, W).forEach((l) => b.text(l));
            b.bold(false);
            b.line('  Efectivo', m(w.cash));
            b.line('  Tarjeta', m(w.card));
            b.line('  Transferencia', m(w.transfer));
        }
        if (num(cashOther) !== 0) labelValue('Otros movimientos de efectivo', m(cashOther), W).forEach((l) => b.text(l));
        b.rule('-');
    }
    // Name on the left (wraps); quantity and amount flush right.
    const salesRows = (title: string, rows: SalesLine[]) => {
        b.bold(true).text(t(title)).bold(false);
        for (const r of rows) {
            labelValue(t(r.name), `${num(r.quantity)}  ${m(r.amount)}`, W).forEach((l) => b.text(l));
        }
    };
    const cats = Array.isArray(byCategory) ? byCategory : [];
    const prods = Array.isArray(byProduct) ? byProduct : [];
    if (cats.length) salesRows('POR CATEGORÍA', cats);
    if (prods.length) salesRows('POR PRODUCTO', prods);
    if (cats.length || prods.length) {
        wrapped('Montos antes de descuento e IVA');
        b.rule('-');
    }

    // Opening cash count: only when the shift recorded one; only denominations counted.
    const openRows = (rows: { denomination: number; count: number }[] | undefined) =>
        (rows ?? []).filter((r) => Number(r.count) > 0).sort((x, y) => y.denomination - x.denomination);
    const openBills = openRows(openingCount?.bills);
    const openCoins = openRows(openingCount?.coins);
    if (openBills.length || openCoins.length) {
        const den = (v: number) => (Number.isInteger(v) ? String(v) : money(v));
        b.bold(true).text(t('FONDO INICIAL - BILLETAJE')).bold(false);
        let openTotal = 0;
        for (const [title, rows] of [['Billetes', openBills], ['Monedas', openCoins]] as const) {
            if (!rows.length) continue;
            b.text(title);
            for (const r of rows) {
                const sub = r.denomination * r.count;
                openTotal += sub;
                b.line(`${r.count} x ${cur} ${den(r.denomination)}`, `${cur} ${money(sub)}`);
            }
        }
        b.rule('-').bold(true).line('TOTAL FONDO INICIAL', m(openTotal)).bold(false);
        b.rule('-');
    }

    b.bold(true).text('BILLETAJE (EFECTIVO)').bold(false);
    // With a breakdown every denomination prints, zeros included; without one only the total below.
    const countOf = (rows: { denomination: number; count: number }[] | undefined, den: number) =>
        (rows ?? []).filter((r) => Number(r.denomination) === den).reduce((n, r) => n + (Number(r.count) || 0), 0);
    const hasBreakdown = [counts.bills, counts.coins, counts.usdBills ?? []].some((rows) => rows.some((r) => Number(r.count) > 0));
    if (hasBreakdown) {
        const den = (v: number) => (Number.isInteger(v) ? String(v) : money(v));
        const section = (title: string, dens: readonly number[], rows: { denomination: number; count: number }[] | undefined, prefix: string) => {
            b.text(title);
            for (const d of dens) {
                const n = countOf(rows, d);
                b.line(`${n} x ${prefix}${den(d)}`, `${prefix}${money(d * n)}`);
            }
        };
        section('Billetes', CASH_DENOMINATIONS.bills, counts.bills, `${cur} `);
        section('Monedas', CASH_DENOMINATIONS.coins, counts.coins, `${cur} `);
        section('Dólares', CASH_DENOMINATIONS.usdBills, counts.usdBills, 'US$ ');
    }
    b.rule('-').bold(true).line('TOTAL EFECTIVO', m(amounts.actualEndAmount)).bold(false);
    b.rule('-');

    b.bold(true).text('MOVIMIENTOS').bold(false);
    const all = [...movements.in, ...movements.out].sort((x: CashMovement, y: CashMovement) => new Date(x.createdAt).getTime() - new Date(y.createdAt).getTime());
    if (all.length === 0) wrapped('No se registraron movimientos adicionales');
    for (const mv of all) {
        const inc = mv.type === 'IN';
        b.line(`${hhmm(mv.createdAt)} ${inc ? 'INGRESO' : 'EGRESO'} ${t(mv.documentNumber || mv.reference || '-')}`, `${inc ? '+' : '-'}${m(mv.amount)}`);
        wrapped(`${getMovementPaymentOrigin(mv)} - ${getMovementAuditLabel(mv)}`, '  ');
        wrapped(`${mv.description ?? ''}${mv.supplier ? ` (${mv.supplier.name})` : ''}`, '  ');
    }
    b.rule('-').text('').text('').text('_'.repeat(Math.floor(W / 2) - 2) + '  ' + '_'.repeat(Math.floor(W / 2) - 2));
    b.line('Firma del Cajero'.padEnd(Math.floor(W / 2)), 'Firma del Supervisor');
    b.text('').align('center');
    wrapped('Comprobante oficial de arqueo de caja.');
    wrapped(`Generado ${stamp(new Date())}`);
    return b.feed(4).cut().bytes();
}
