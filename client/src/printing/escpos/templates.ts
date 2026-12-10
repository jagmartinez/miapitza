import { splitHeading, visibleLines, type PrintableInvoiceSnapshot } from '../../utils/invoicePrint';
import { seatLabel } from '../../utils/seatLabel';
import { EscPosBuilder, type EscPosConfig } from './builder';
import { DOUBLE_WIDTH, TICKET_WIDTH, padLine, ticketText, wrap } from './text';
import type { KitchenNotice, KitchenNoticeKind, KitchenPrintPayload, KitchenTicket } from './types';

export interface TemplateOpts {
    reprint?: boolean;
    /** IANA time zone for printed dates; undefined = the device's. */
    timeZone?: string;
}

const NOTICE_TITLE: Record<KitchenNoticeKind, string> = {
    ANULACION: '*** ANULACIÓN ***',
    CANCELACION: '*** PEDIDO CANCELADO ***',
    CAMBIO_MESA: '*** CAMBIO DE MESA ***',
};

function dateParts(iso: string, timeZone?: string) {
    const d = new Date(iso);
    if (Number.isNaN(d.getTime())) return null;
    const f = new Intl.DateTimeFormat('es', { timeZone, year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hourCycle: 'h23' });
    const p: Record<string, string> = {};
    for (const part of f.formatToParts(d)) p[part.type] = part.value;
    return p;
}
const hhmm = (iso: string, tz?: string) => {
    const p = dateParts(iso, tz);
    return p ? `${p.hour}:${p.minute}` : '--:--';
};
const full = (iso: string, tz?: string) => {
    const p = dateParts(iso, tz);
    return p ? `${p.day}/${p.month}/${p.year} ${p.hour}:${p.minute}` : '';
};

/** Wraps `prefix + text`; continuation lines are indented under the text. */
function bullet(prefix: string, text: string, width = TICKET_WIDTH): string[] {
    const body = wrap(text, width - prefix.length);
    const pad = ' '.repeat(prefix.length);
    return body.map((l, i) => (i === 0 ? prefix : pad) + l);
}

/** Printer-safe text helper bound to a page. */
function writer(cfg: EscPosConfig) {
    const b = new EscPosBuilder(cfg);
    const t = (s: string) => ticketText(s, cfg.codePage);
    return {
        b,
        t,
        lines(ls: string[]) {
            for (const l of ls) b.text(l);
        },
        wrapped(s: string, width = TICKET_WIDTH) {
            for (const l of wrap(t(s), width)) b.text(l);
        },
        big(s: string, width = DOUBLE_WIDTH) {
            b.size('double');
            for (const l of wrap(t(s), width)) b.text(l);
            b.size('normal');
        },
    };
}

function lineDetails(w: ReturnType<typeof writer>, modifiers: string[], notes: string | null) {
    for (const m of modifiers) w.lines(bullet('  + ', w.t(m)));
    if (notes) w.lines(bullet('  * ', w.t(notes)));
}

export function comanda(t: KitchenTicket, cfg: EscPosConfig, opts: TemplateOpts = {}): Uint8Array {
    const w = writer(cfg);
    const { b } = w;
    b.init().align('center');
    if (opts.reprint) b.invert(true).bold(true).size('double').text('REIMPRESIÓN').size('normal').bold(false).invert(false);
    b.bold(true);
    w.big(`MESA ${t.table}`.toUpperCase());
    b.bold(false);
    w.wrapped(`#${t.orderNumber}`);
    if (t.batchSequence > 1) w.big(`ENVÍO ${t.batchSequence}`);
    b.align('left').rule('-');
    b.line(w.t(`Mesero: ${t.waiter}`), hhmm(t.time, opts.timeZone));
    b.text(full(t.time, opts.timeZone));
    b.rule('-');
    for (const it of t.items) {
        b.bold(true);
        w.big(`${it.quantity} x ${w.t(it.name).toUpperCase()}`);
        b.bold(false);
        // Silla como en la comanda HTML y el KDS de producción ("Silla 2" o "M2 · Silla 2").
        const seat = seatLabel(it.seat ?? null, it.originTableNumber);
        if (seat) {
            b.bold(true);
            w.lines(bullet('  ', w.t(seat)));
            b.bold(false);
        } else if (it.originTableNumber) b.text(`  De mesa ${w.t(it.originTableNumber)}`);
        lineDetails(w, it.modifiers, it.notes);
        b.text('');
    }
    if (t.notes) {
        b.rule('-');
        w.lines(bullet('NOTA: ', w.t(t.notes)));
    }
    return b.rule('-').feed(4).cut().bytes();
}

export function aviso(n: KitchenNotice, cfg: EscPosConfig, opts: TemplateOpts = {}): Uint8Array {
    const w = writer(cfg);
    const { b } = w;
    b.init().align('center');
    if (opts.reprint) b.invert(true).bold(true).size('double').text('REIMPRESIÓN').size('normal').bold(false).invert(false);
    b.invert(true).bold(true).size('double');
    for (const l of wrap(NOTICE_TITLE[n.kind], DOUBLE_WIDTH)) b.text(l);
    b.size('normal').bold(false).invert(false);
    b.bold(true);
    if (n.kind === 'CAMBIO_MESA') w.big(`Mesa ${n.fromTable ?? '?'} -> Mesa ${n.toTable ?? n.table}`);
    else w.big(`MESA ${n.table}`.toUpperCase());
    b.bold(false);
    w.wrapped(`#${n.orderNumber}`);
    b.align('left').rule('-');
    b.line(w.t(n.actor), hhmm(n.at, opts.timeZone));
    b.text(full(n.at, opts.timeZone));
    if (n.reason) w.lines(bullet('Motivo: ', w.t(n.reason)));
    b.rule('-');
    for (const l of n.lines) {
        b.bold(true);
        if (n.kind === 'ANULACION') w.big(w.t(l.name).toUpperCase());
        else w.big(`${l.voidedQuantity} x ${w.t(l.name).toUpperCase()}`);
        b.bold(false);
        const seat = seatLabel(l.seat ?? null, l.originTableNumber ?? null);
        if (seat) {
            b.bold(true);
            w.lines(bullet('  ', w.t(seat)));
            b.bold(false);
        }
        lineDetails(w, l.modifiers, l.notes);
        if (n.kind === 'ANULACION') b.text(`Anulado: ${l.voidedQuantity}  Queda: ${l.remainingQuantity}`);
        b.text('');
    }
    return b.rule('-').feed(4).cut().bytes();
}

export function kitchenPayload(p: KitchenPrintPayload, cfg: EscPosConfig, opts: TemplateOpts = {}): Uint8Array {
    return p.kind === 'COMANDA' ? comanda(p.ticket, cfg, opts) : aviso(p.notice, cfg, opts);
}

const money = (v: number) => Number(v).toFixed(2);

export function invoiceTicket(s: PrintableInvoiceSnapshot, kind: 'cuenta' | 'factura', cfg: EscPosConfig, opts: TemplateOpts = {}): Uint8Array {
    const w = writer(cfg);
    const { b } = w;
    const cur = w.t(s.currencySymbol);
    const m = (v: number) => `${cur} ${money(v)}`;
    const pre = kind === 'cuenta';

    b.init().align('center').bold(true);
    w.big(s.companyName);
    b.bold(false);
    w.wrapped(`RUC: ${s.companyRuc || 'N/A'}`);
    w.wrapped(s.branchName);
    if (s.branchAddress) w.wrapped(s.branchAddress);
    if (s.branchPhone) w.wrapped(`Tel: ${s.branchPhone}`);
    b.rule('=').bold(true);
    w.wrapped(pre ? 'PREFACTURA' : `FACTURA ${s.invoiceNumber}`);
    b.bold(false);
    if (pre) {
        w.wrapped(`Referencia ${s.invoiceNumber}`);
        w.wrapped('NO ES FACTURA FISCAL');
    }
    // Factura por comensal: "Comensal 2 de 3 - Ana", como el HTML de producción.
    const heading = splitHeading(s);
    if (heading) {
        b.bold(true);
        w.wrapped(heading);
        b.bold(false);
    }
    w.wrapped(`Orden #${s.orderId}`);
    b.text(full(s.date, opts.timeZone));
    b.align('left').rule('-');

    w.lines(bullet('', w.t(`Cliente: ${s.customerName || 'Cliente general'}`)));
    w.lines(bullet('', w.t(`${s.customerTaxIdType || 'Identificación'}: ${s.customerRuc || 'N/A'}`)));
    if (s.customerFiscalAddress) w.lines(bullet('', w.t(`Dirección fiscal: ${s.customerFiscalAddress}`)));
    if (s.customerEmail) w.lines(bullet('', w.t(`Correo: ${s.customerEmail}`)));
    if (s.customerPhone) w.lines(bullet('', w.t(`Tel: ${s.customerPhone}`)));
    b.rule('-');

    b.bold(true).line('Descripción', 'Subtotal').bold(false);
    // SUMMARY: una sola línea por el subtotal bruto (mismas líneas que el HTML de producción).
    for (const it of visibleLines(s)) {
        w.wrapped(it.name);
        b.line(`  ${it.quantity} x ${m(it.price)}`, m(it.subtotal));
    }
    b.rule('-');

    if (s.displayMode !== 'SUMMARY') b.line('Artículos', String(s.items.reduce((sum, it) => sum + it.quantity, 0)));
    b.line('Subtotal bruto', m(s.grossSubtotal));
    if (s.discount > 0) b.line('Descuento', `-${m(s.discount)}`);
    b.line('Subtotal neto', m(s.subtotal));
    b.line(`IVA (${s.taxRatePercent}%)`, m(s.tax));
    if (s.tipAmount > 0) b.line(`Propina (${s.tipRatePercent}%)`, m(s.tipAmount));
    b.rule('=').bold(true).size('double').text(padLine('TOTAL', m(s.total), DOUBLE_WIDTH)).size('normal').bold(false);
    const payments = Array.isArray(s.payments) ? s.payments : [];
    if (payments.length > 0) {
        b.rule('-').bold(true).text('Método de pago').bold(false);
        for (const p of payments) b.line(w.t((p.methodName ?? '').trim() || p.methodType || 'Pago'), m(p.amount));
    }
    b.align('center').text('');
    w.wrapped(pre ? 'Documento previo al pago. No es una factura fiscal.' : '¡Gracias por su compra!');
    return b.feed(4).cut().bytes();
}

/** One line of the order as the tablet shows it (only what is saved on the order; local drafts never print). */
export interface OrderTicketLine {
    quantity: number;
    name: string;
    modifiers: string[];
    notes: string | null;
    /** Line total (quantity x price, modifiers included). */
    subtotal: number;
    /** Cuentas por silla: null = the table. */
    seat?: number | null;
    /** Number of the table the line came from (join / partial transfer). */
    originTableNumber?: string | null;
    /** Saved on the order but not sent to the kitchen yet: printed with "(sin enviar)". */
    unsent?: boolean;
}

/** Non-fiscal ticket of the current order ("Imprimir pedido" on the tablet): built client-side, issues nothing. */
export interface OrderTicketData {
    branchName?: string | null;
    /** "Mesa 5". */
    table: string;
    orderNumber?: string | number | null;
    /** ISO date of the print. */
    date: string;
    waiter?: string | null;
    guests?: number | null;
    currencySymbol: string;
    items: OrderTicketLine[];
    subtotal: number;
    discount?: number;
    discountLabel?: string | null;
    tax: number;
    tip?: number;
    total: number;
}

export const ORDER_TICKET_FOOTER = 'PRE-CUENTA - NO ES FACTURA';

/** Seat groups in table order: Mesa first, then Silla 1, 2…; lines from another table after the ones of this table. */
function seatGroups(items: OrderTicketLine[]): { label: string; items: OrderTicketLine[] }[] {
    const groups = new Map<string, { seat: number | null; origin: string | null; items: OrderTicketLine[] }>();
    for (const it of items) {
        const seat = it.seat ?? null;
        const origin = it.originTableNumber?.trim() || null;
        const key = `${origin ?? ''}|${seat ?? ''}`;
        const g = groups.get(key) ?? { seat, origin, items: [] };
        g.items.push(it);
        groups.set(key, g);
    }
    return [...groups.values()]
        .sort((a, b) => (a.seat ?? 0) - (b.seat ?? 0) || (a.origin ?? '').localeCompare(b.origin ?? ''))
        .map((g) => ({ label: seatLabel(g.seat, g.origin) ?? (g.origin ? `De mesa ${g.origin}` : 'Mesa'), items: g.items }));
}

export function orderTicket(o: OrderTicketData, cfg: EscPosConfig, opts: TemplateOpts = {}): Uint8Array {
    const w = writer(cfg);
    const { b } = w;
    const cur = w.t(o.currencySymbol);
    const m = (v: number) => `${cur} ${money(v)}`;

    b.init().align('center').bold(true);
    if (o.branchName?.trim()) w.big(o.branchName.trim());
    b.bold(false);
    w.wrapped('PEDIDO');
    b.bold(true);
    w.big(o.table);
    b.bold(false);
    if (o.orderNumber != null && String(o.orderNumber).trim()) w.wrapped(`Orden #${o.orderNumber}`);
    b.text(full(o.date, opts.timeZone));
    b.align('left').rule('-');
    if (o.waiter?.trim()) w.lines(bullet('Mesero: ', w.t(o.waiter.trim())));
    if (o.guests != null && o.guests > 0) b.text(`Personas: ${o.guests}`);
    b.rule('-');

    const printLine = (it: OrderTicketLine) => {
        const amount = m(it.subtotal);
        const [first = '', ...rest] = wrap(w.t(`${it.quantity} x ${it.name}${it.unsent ? ' (sin enviar)' : ''}`), TICKET_WIDTH - amount.length - 1);
        b.text(padLine(first, amount));
        for (const l of rest) b.text(`    ${l}`);
        lineDetails(w, it.modifiers, it.notes?.trim() || null);
    };
    const seated = o.items.some((it) => it.seat != null);
    if (seated) {
        for (const g of seatGroups(o.items)) {
            b.bold(true);
            w.wrapped(`-- ${g.label} --`);
            b.bold(false);
            g.items.forEach(printLine);
        }
    } else {
        for (const it of o.items) {
            printLine(it);
            if (it.originTableNumber?.trim()) b.text(`  De mesa ${w.t(it.originTableNumber.trim())}`);
        }
    }
    b.rule('-');

    b.line('Subtotal', m(o.subtotal));
    if ((o.discount ?? 0) > 0) b.line(w.t(o.discountLabel?.trim() ? `Descuento (${o.discountLabel.trim()})` : 'Descuento'), `-${m(o.discount ?? 0)}`);
    b.line('IVA', m(o.tax));
    if ((o.tip ?? 0) > 0) b.line('Propina', m(o.tip ?? 0));
    b.rule('=').bold(true).size('double').text(padLine('TOTAL', m(o.total), DOUBLE_WIDTH)).size('normal').bold(false);
    b.align('center').text('').bold(true);
    w.wrapped(ORDER_TICKET_FOOTER);
    b.bold(false);
    w.wrapped('Consulta del pedido. No es válido como factura.');
    return b.feed(4).cut().bytes();
}

/** Plain text document (e.g. the cash-close ticket): init, text, cut. */
export function textDocument(text: string, cfg: EscPosConfig): Uint8Array {
    const w = writer(cfg);
    w.b.init().align('left');
    for (const raw of String(text ?? '').split(/\r?\n/)) {
        const line = w.t(raw.replace(/\s+$/, ''));
        // Pre-formatted lines (<= 48 columns) pass through untouched; only longer ones are wrapped.
        if (line.length <= TICKET_WIDTH) w.b.text(line);
        else w.lines(wrap(line));
    }
    return w.b.feed(4).cut().bytes();
}

export function testPage(cfg: EscPosConfig): Uint8Array {
    const b = new EscPosBuilder(cfg);
    return b
        .init()
        .align('center')
        .bold(true)
        .text('PRUEBA DE IMPRESION')
        .bold(false)
        .text(`Pagina de codigos: ${cfg.codePage}`)
        .rule('-')
        .text('á é í ó ú ñ ¿ ¡ €')
        .rule('-')
        .text('1234567890'.repeat(4) + '12345678')
        .feed(4)
        .cut()
        .bytes();
}
