import { splitHeading, visibleLines, type PrintableInvoiceSnapshot } from '../../utils/invoicePrint';
import { seatLabel } from '../../utils/seatLabel';
import { EscPosBuilder, type EscPosConfig } from './builder';
import { TICKET_WIDTH, formatAmount, padLine, ticketText, wrap } from './text';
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

/**
 * Product name on the left, quantity flush right, joined by a dotted leader so the cook's eye follows the row
 * to its quantity. A long name wraps; the quantity goes on the first line, continuation lines carry only the name.
 */
export function qtyRow(name: string, quantity: number | string, width = TICKET_WIDTH): string[] {
    const qty = String(quantity);
    const body = wrap(name, Math.max(1, width - qty.length - 3));
    const first = body[0] ?? '';
    return [`${first} ${'.'.repeat(Math.max(1, width - first.length - qty.length - 2))} ${qty}`, ...body.slice(1)];
}

/** Printer-safe text helper bound to a page. */
function writer(cfg: EscPosConfig) {
    const b = new EscPosBuilder(cfg);
    const t = (s: string) => ticketText(s, cfg.codePage);
    const width = b.width;
    const double = Math.floor(width / 2);
    return {
        b,
        t,
        width,
        double,
        lines(ls: string[]) {
            for (const l of ls) b.text(l);
        },
        bullet(prefix: string, text: string) {
            return bullet(prefix, text, width);
        },
        wrapped(s: string, w = width) {
            for (const l of wrap(t(s), w)) b.text(l);
        },
        tall(s: string) {
            b.size('tall');
            for (const l of wrap(t(s), width)) b.text(l);
            b.size('normal');
        },
        big(s: string, w = double) {
            b.size('double');
            for (const l of wrap(t(s), w)) b.text(l);
            b.size('normal');
        },
    };
}

function lineDetails(w: ReturnType<typeof writer>, modifiers: string[], notes: string | null) {
    // Indented under the product: extras first, then the product's note in bold so the cook reads it as its comment.
    for (const m of modifiers) w.lines(w.bullet('    + ', w.t(m)));
    if (notes) {
        w.b.bold(true);
        w.lines(w.bullet('    Nota: ', w.t(notes)));
        w.b.bold(false);
    }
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
        b.size('double');
        w.lines(qtyRow(w.t(it.name).toUpperCase(), it.quantity, w.double));
        b.size('normal');
        b.bold(false);
        // Silla como en la comanda HTML y el KDS de producción ("Silla 2" o "M2 · Silla 2").
        const seat = seatLabel(it.seat ?? null, it.originTableNumber);
        if (seat) {
            b.bold(true);
            w.lines(w.bullet('  ', w.t(seat)));
            b.bold(false);
        } else if (it.originTableNumber) b.text(`  De mesa ${w.t(it.originTableNumber)}`);
        lineDetails(w, it.modifiers, it.notes);
        b.text('');
    }
    if (t.notes) {
        b.rule('-');
        w.lines(w.bullet('NOTA: ', w.t(t.notes)));
    }
    return b.rule('-').feed(4).cut().bytes();
}

export function aviso(n: KitchenNotice, cfg: EscPosConfig, opts: TemplateOpts = {}): Uint8Array {
    const w = writer(cfg);
    const { b } = w;
    b.init().align('center');
    if (opts.reprint) b.invert(true).bold(true).size('double').text('REIMPRESIÓN').size('normal').bold(false).invert(false);
    b.invert(true).bold(true).size('double');
    for (const l of wrap(NOTICE_TITLE[n.kind], w.double)) b.text(l);
    b.size('normal').bold(false).invert(false);
    b.bold(true);
    if (n.kind === 'CAMBIO_MESA') w.big(`Mesa ${n.fromTable ?? '?'} -> Mesa ${n.toTable ?? n.table}`);
    else w.big(`MESA ${n.table}`.toUpperCase());
    b.bold(false);
    w.wrapped(`#${n.orderNumber}`);
    b.align('left').rule('-');
    b.line(w.t(n.actor), hhmm(n.at, opts.timeZone));
    b.text(full(n.at, opts.timeZone));
    if (n.reason) w.lines(w.bullet('Motivo: ', w.t(n.reason)));
    b.rule('-');
    for (const l of n.lines) {
        b.bold(true);
        if (n.kind === 'ANULACION') w.big(w.t(l.name).toUpperCase());
        else w.big(`${l.voidedQuantity} x ${w.t(l.name).toUpperCase()}`);
        b.bold(false);
        const seat = seatLabel(l.seat ?? null, l.originTableNumber ?? null);
        if (seat) {
            b.bold(true);
            w.lines(w.bullet('  ', w.t(seat)));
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

const money = (v: number) => formatAmount(v);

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

    w.lines(w.bullet('', w.t(`Cliente: ${s.customerName || 'Cliente general'}`)));
    w.lines(w.bullet('', w.t(`${s.customerTaxIdType || 'Identificación'}: ${s.customerRuc || 'N/A'}`)));
    if (s.customerFiscalAddress) w.lines(w.bullet('', w.t(`Dirección fiscal: ${s.customerFiscalAddress}`)));
    if (s.customerEmail) w.lines(w.bullet('', w.t(`Correo: ${s.customerEmail}`)));
    if (s.customerPhone) w.lines(w.bullet('', w.t(`Tel: ${s.customerPhone}`)));
    b.rule('-');

    b.bold(true).line('Descripción', 'Subtotal').bold(false);
    // SUMMARY: una sola línea por el subtotal bruto (mismas líneas que el HTML de producción).
    for (const it of visibleLines(s)) {
        w.wrapped(it.name);
        b.line(`  ${it.quantity} x ${m(it.price)}`, m(it.subtotal));
    }
    b.rule('-');

    if (s.displayMode !== 'SUMMARY') b.line('Artículos', String(s.items.reduce((sum, it) => sum + it.quantity, 0)));
    // IVA off or 0%: no IVA line; the subtotals only when a discount needs them to add up.
    const taxed = Number(s.tax) > 0;
    if (taxed || s.discount > 0) b.line('Subtotal bruto', m(s.grossSubtotal));
    if (s.discount > 0) b.line('Descuento', `-${m(s.discount)}`);
    if (taxed) {
        b.line('Subtotal neto', m(s.subtotal));
        b.line(`IVA (${s.taxRatePercent}%)`, m(s.tax));
    }
    if (s.tipAmount > 0) b.line(`Propina (${s.tipRatePercent}%)`, m(s.tipAmount));
    // TOTAL in double size, amount flush right; on narrow paper a large amount goes under the label, never cut.
    const total = m(s.total);
    b.rule('=').bold(true);
    if ('TOTAL'.length + 1 + total.length <= w.double) b.size('double').text(padLine('TOTAL', total, w.double)).size('normal');
    else if (total.length <= w.double) b.size('double').text('TOTAL').text(total.padStart(w.double)).size('normal');
    else b.line('TOTAL', total);
    b.bold(false);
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
    /** Cuentas por silla: null = the table. */
    seat?: number | null;
    /** Number of the table the line came from (join / partial transfer). */
    originTableNumber?: string | null;
    /** Saved on the order but not sent to the kitchen yet: printed with "(sin enviar)". */
    unsent?: boolean;
}

/** "Imprimir comanda" on the tablet: the order without any money, built client-side; issues nothing. */
export interface OrderTicketData {
    branchName?: string | null;
    /** "Mesa 5". */
    table: string;
    orderNumber?: string | number | null;
    /** ISO date of the print. */
    date: string;
    waiter?: string | null;
    guests?: number | null;
    /** Print-only comment typed before printing ("cliente alérgico"); blank = none. */
    comment?: string | null;
    items: OrderTicketLine[];
}

export const ORDER_TICKET_FOOTER = 'COMANDA';
export const ORDER_COMMENT_MAX = 200;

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

/** The tablet's "comanda": header, optional comment, lines by seat. No prices, no totals: it is not a bill. */
export function orderTicket(o: OrderTicketData, cfg: EscPosConfig, opts: TemplateOpts = {}): Uint8Array {
    const w = writer(cfg);
    const { b } = w;

    b.init().align('center').bold(true);
    if (o.branchName?.trim()) w.wrapped(o.branchName.trim());
    w.big('COMANDA');
    w.big(o.table);
    b.bold(false);
    if (o.orderNumber != null && String(o.orderNumber).trim()) w.wrapped(`Orden #${o.orderNumber}`);
    b.text(full(o.date, opts.timeZone));
    b.align('left').rule('-');
    if (o.waiter?.trim()) w.lines(w.bullet('Mesero: ', w.t(o.waiter.trim())));
    if (o.guests != null && o.guests > 0) b.text(`Personas: ${o.guests}`);
    const comment = o.comment?.replace(/\s+/g, ' ').trim().slice(0, ORDER_COMMENT_MAX);
    if (comment) {
        b.rule('=').bold(true);
        w.tall(`NOTA: ${comment}`);
        b.bold(false).rule('=');
    } else b.rule('-');

    const printLine = (it: OrderTicketLine) => {
        b.bold(true).size('tall');
        w.lines(qtyRow(w.t(`${it.name}${it.unsent ? ' (sin enviar)' : ''}`), it.quantity, w.width));
        b.size('normal').bold(false);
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
    b.rule('-').align('center').bold(true);
    w.wrapped(ORDER_TICKET_FOOTER);
    b.bold(false);
    return b.feed(4).cut().bytes();
}

/** Plain text document (e.g. the cash-close ticket): init, text, cut. */
export function textDocument(text: string, cfg: EscPosConfig): Uint8Array {
    const w = writer(cfg);
    w.b.init().align('left');
    for (const raw of String(text ?? '').split(/\r?\n/)) {
        const line = w.t(raw.replace(/\s+$/, ''));
        // Pre-formatted lines that fit pass through untouched; only longer ones are wrapped.
        if (line.length <= w.width) w.b.text(line);
        else w.lines(wrap(line, w.width));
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
