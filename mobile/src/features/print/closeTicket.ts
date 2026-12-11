import type { ShiftReport } from '../../data/cashTypes';
import { reportView } from '../cash/reportModel';

import { formatAmount, labelValue, TICKET_WIDTH, ticketText } from '@web/printing/escpos';
import { CASH_DENOMINATIONS } from '@web/utils/cashDenominations';

// Kept here so existing importers of closeTicket don't break.
export { TICKET_WIDTH, ticketText };

/** Thousands separator and two decimals, shared with the web ticket (a malformed amount prints 0.00). */
const num = formatAmount;
/** Exchange rate: at least 2 decimals, up to the 4 the keypad allows (so US$ x TC multiplies out on paper). */
const rate4 = (v: number) => {
    if (!Number.isFinite(v)) return '0.00';
    const t = v.toFixed(4).replace(/0{1,2}$/, '');
    return t.length - t.indexOf('.') - 1 < 2 ? v.toFixed(2) : t;
};
const nio = (v: number) => `C$ ${num(v)}`;
const usd = (v: number) => `US$ ${num(v)}`;
const whole = (v: number) => (Number.isInteger(v) ? String(v) : Number.isFinite(v) ? String(v) : '0');
/** Denomination as the web ticket prints it: 1000, 0.50. */
const den = (v: number) => (Number.isInteger(v) ? String(v) : num(v));

const pad2 = (n: number) => String(n).padStart(2, '0');
const stamp = (value: Date | string | null | undefined): string => {
    const d = value instanceof Date ? value : value ? new Date(value) : null;
    if (!d || Number.isNaN(d.getTime())) return '-';
    return `${pad2(d.getDate())}/${pad2(d.getMonth() + 1)}/${d.getFullYear()} ${pad2(d.getHours())}:${pad2(d.getMinutes())}`;
};

const clip = (text: string, width: number) => ticketText(text).slice(0, Math.max(0, width));
const center = (text: string) => {
    const t = clip(text, TICKET_WIDTH);
    return ' '.repeat(Math.floor((TICKET_WIDTH - t.length) / 2)) + t;
};
/** Label on the left, value on the right; a long label is cut (never the value) so the row stays within 48. */
const row = (label: string, value = '') => {
    const v = clip(value, TICKET_WIDTH);
    const l = clip(label, TICKET_WIDTH - v.length - (v ? 1 : 0));
    return l + ' '.repeat(l ? Math.max(1, TICKET_WIDTH - l.length - v.length) : Math.max(0, TICKET_WIDTH - v.length)) + v;
};
/** Word wrap to the width; a word longer than a line is cut into pieces. */
function wrap(text: string, indent = '', width = TICKET_WIDTH): string[] {
    const room = width - indent.length;
    const lines: string[] = [];
    let line = '';
    for (const raw of ticketText(text).split(' ').filter(Boolean)) {
        let word = raw;
        while (word.length > room) {
            if (line) {
                lines.push(line);
                line = '';
            }
            lines.push(word.slice(0, room));
            word = word.slice(room);
        }
        if (line && line.length + 1 + word.length > room) {
            lines.push(line);
            line = word;
        } else line = line ? `${line} ${word}` : word;
    }
    if (line) lines.push(line);
    return lines.map((l) => indent + l);
}

const RULE = '-'.repeat(TICKET_WIDTH);

export interface TicketOptions {
    /** When it is printed (footer). Defaults to now. */
    printedAt?: Date;
    /** Who prints it (footer). */
    printedBy?: string;
}

/** The closing ticket (spec 7.3.2b) as plain text: pure, every line at most 48 characters. */
export function closeTicket(report: ShiftReport, opts: TicketOptions = {}): string {
    const v = reportView(report);
    const h = report.header;
    const out: string[] = [];
    const add = (...lines: string[]) => out.push(...lines);

    if (h) {
        add(center(h.companyName), center(h.branchName));
        if (h.branchAddress) wrap(h.branchAddress).forEach((l) => add(center(l)));
        if (h.branchPhone) add(center(`Tel: ${h.branchPhone}`));
        if (h.ruc) add(center(`RUC: ${h.ruc}`));
    }
    add(RULE, center('CIERRE DE CAJA'), RULE);
    add(row('Caja:', v.register), row('Turno:', v.shiftNo != null ? `#${v.shiftNo}` : '-'), row('Cajero:', v.cashier), row('Apertura:', stamp(v.start)), row('Cierre:', stamp(v.end)));

    add(RULE, 'VENTAS');
    if (v.sales) {
        add(row('  Efectivo', nio(v.sales.cash)), row('  Tarjeta', nio(v.sales.card)), row('  Transferencia', nio(v.sales.transfer)), row('TOTAL VENTAS', nio(v.salesTotal ?? 0)));
        // With the sales summary the orders count lives under TOTALES.
        if (!v.totals) add(row('  Órdenes cobradas', String(v.sales.paymentCount)));
    } else add(row('  Efectivo', nio(v.cashSales)));
    if (v.discounts != null) add(row('  Descuentos', nio(v.discounts)));
    if (v.tips != null) add(row('  Propinas', nio(v.tips)));

    if (v.totals) {
        add(RULE, 'TOTALES', row('  Órdenes cobradas', String(v.totals.ordersPaid)), row('  Facturas', String(v.totals.invoices)), row('  Ticket promedio', nio(v.totals.averageTicket)), ...labelValue('  Anulaciones', `${v.totals.voidCount} (${nio(v.totals.voidAmount)})`, TICKET_WIDTH));
    }
    if (v.waiters && v.waiters.length > 0) {
        add(RULE, 'POR MESERO');
        for (const w of v.waiters) {
            const total = nio(w.total);
            add(...labelValue(ticketText(w.name || 'Sin usuario'), total, TICKET_WIDTH), row('  Efectivo', nio(w.cash)), row('  Tarjeta', nio(w.card)), row('  Transferencia', nio(w.transfer)));
        }
        if (v.cashOther !== 0) add(...labelValue('Otros movimientos de efectivo', nio(v.cashOther), TICKET_WIDTH));
    }
    // Name on the left (wraps); quantity and amount flush right.
    const salesRows = (title: string, rows: { name: string; quantity: number; amount: number }[]) => {
        add(RULE, title);
        for (const r of rows) {
            add(...labelValue(ticketText(r.name), `${whole(r.quantity)}  ${nio(r.amount)}`, TICKET_WIDTH));
        }
    };
    const cats = v.categories ?? [];
    const prods = v.products ?? [];
    if (cats.length) salesRows('POR CATEGORÍA', cats);
    if (prods.length) salesRows('POR PRODUCTO', prods);
    if (cats.length || prods.length) add('Montos antes de descuento e IVA');

    if (v.opening) {
        add(RULE, 'FONDO INICIAL · BILLETAJE');
        for (const r of v.opening.rows) add(row(`  ${r.count} x ${r.kind === 'bill' ? 'Billete' : 'Moneda'} C$ ${den(r.denomination)}`, nio(r.denomination * r.count)));
        add(row('  Total fondo', nio(v.opening.total)));
    }
    add(RULE, 'EFECTIVO C$', row('  Fondo inicial', nio(v.startAmount)), row('  Ventas en efectivo', nio(v.cashSales)), row('  Entradas', nio(v.moneyIn)), row('  Salidas', `-${nio(v.moneyOut)}`));
    if (v.refunds > 0) add(row('  Devoluciones', `-${nio(v.refunds)}`));
    add(row('DEBE HABER', v.expected != null ? nio(v.expected) : '-'));

    add(RULE, 'ARQUEO');
    if (v.rate != null) add(row('  Tipo de cambio', `C$ ${rate4(v.rate)} x US$`));
    if (v.hasBreakdown) {
        // Every denomination prints, zeros included: count x value, then the subtotal.
        const countOf = (rows: { denomination: number; count: number }[], d: number) => rows.filter((r) => r.denomination === d).reduce((t, r) => t + r.count, 0);
        add('Córdobas');
        for (const [dens, rows] of [[CASH_DENOMINATIONS.bills, v.bills], [CASH_DENOMINATIONS.coins, v.coins]] as const) {
            dens.forEach((d) => add(row(`  ${countOf(rows, d)} x C$ ${den(d)}`, nio(d * countOf(rows, d)))));
        }
        add(row('  Subtotal C$', nio(v.nioCounted)));
        add('Dólares');
        CASH_DENOMINATIONS.usdBills.forEach((d) => add(row(`  ${countOf(v.usdBills, d)} x US$ ${den(d)}`, usd(d * countOf(v.usdBills, d)))));
        add(row('  Total US$', usd(v.usd)), row(`  Equivale en C$${v.rate != null ? ` (TC ${rate4(v.rate)})` : ''}`, nio(v.usdInNio)));
    }
    add(row('CONTADO', v.counted != null ? nio(v.counted) : '-'));
    if (v.difference != null && v.status) {
        const amount = Math.abs(v.difference);
        add(row('DIFERENCIA', v.status === 'CUADRADO' ? 'CUADRADO' : `${v.status} ${nio(amount)}`));
        if (v.status !== 'CUADRADO' && v.rate) add(row('', `(equivale a ${usd(amount / v.rate)})`));
    }
    if (v.notes) wrap(`Nota: ${v.notes}`).forEach((l) => add(l));

    add('', '', '_'.repeat(20) + ' '.repeat(8) + '_'.repeat(20), 'Cajero' + ' '.repeat(22) + 'Supervisor', '');
    // "Impreso <fecha> <hora> · <usuario>": the user is cut, never the date.
    const base = `Impreso ${stamp(opts.printedAt ?? new Date())} · `;
    add(base + clip(opts.printedBy ?? '', TICKET_WIDTH - base.length));
    return out.join('\n');
}
