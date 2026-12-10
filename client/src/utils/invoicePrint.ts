import { formatNumber } from '../ui/format/number';
import { escapeHtml } from './escapeHtml';
import type { InvoiceDisplayMode } from '../types';

export type { InvoiceDisplayMode };

export interface PrintableInvoicePayment {
    methodName: string;
    methodType: string;
    amount: number;
    payerName?: string;
}

export interface PrintableInvoiceSnapshot {
    orderId: number;
    customerName?: string;
    customerRuc?: string;
    customerTaxIdType?: string;
    customerFiscalAddress?: string;
    customerEmail?: string;
    customerPhone?: string;
    items: Array<{
        orderItemId?: number;
        name: string;
        quantity: number;
        price: number;
        subtotal: number;
    }>;
    grossSubtotal: number;
    discount: number;
    subtotal: number;
    tax: number;
    tipAmount: number;
    tipRatePercent: number;
    total: number;
    branchName: string;
    branchAddress?: string;
    branchPhone?: string;
    companyName: string;
    companyRuc?: string;
    date: string;
    invoiceNumber: string;
    taxRatePercent: number;
    currencySymbol: string;
    /** Ausente = DETAILED. SUMMARY colapsa el detalle impreso a una línea por el subtotal bruto. */
    displayMode?: InvoiceDisplayMode;
    summaryLabel?: string;
    /** Pagos activos; en efectivo es el monto aplicado, no el recibido. */
    payments?: PrintableInvoicePayment[];
    splitInvoiceId?: number;
    payerName?: string;
    splitIndex?: number;
    splitCount?: number;
}

export const DEFAULT_SUMMARY_LABEL = 'Consumo de restaurante';

const INTEGRITY_ERROR = 'La respuesta fiscal emitida no contiene un documento imprimible íntegro.';

function money(value: number): string {
    return formatNumber(value);
}

function isAbsent(value: unknown): boolean {
    return value === undefined || value === null;
}

/** Campos opcionales nuevos: ausentes son válidos (snapshots viejos); presentes deben ser coherentes. */
function hasInvalidOptionalFields(snapshot: Partial<PrintableInvoiceSnapshot>): boolean {
    if (!isAbsent(snapshot.displayMode) && snapshot.displayMode !== 'DETAILED' && snapshot.displayMode !== 'SUMMARY') return true;
    if (!isAbsent(snapshot.summaryLabel) && typeof snapshot.summaryLabel !== 'string') return true;
    if (!isAbsent(snapshot.payerName) && typeof snapshot.payerName !== 'string') return true;
    if (!isAbsent(snapshot.payments)) {
        if (!Array.isArray(snapshot.payments)) return true;
        const invalidPayment = snapshot.payments.some((payment) => !payment
            || typeof payment.methodName !== 'string'
            || !Number.isFinite(payment.amount)
            || payment.amount < 0);
        if (invalidPayment) return true;
    }
    if (!isAbsent(snapshot.splitCount)) {
        const count = Number(snapshot.splitCount);
        if (!Number.isInteger(count) || count < 1) return true;
    }
    return false;
}

function assertPrintableSnapshot(value: unknown): asserts value is PrintableInvoiceSnapshot {
    const snapshot = value as Partial<PrintableInvoiceSnapshot> | null;
    const amountFields = snapshot
        ? [
            snapshot.grossSubtotal,
            snapshot.discount,
            snapshot.subtotal,
            snapshot.tax,
            snapshot.tipAmount,
            snapshot.tipRatePercent,
            snapshot.total,
            snapshot.taxRatePercent,
        ]
        : [];
    const hasInvalidItem = !snapshot?.items?.every((item) =>
        Boolean(item)
        && typeof item.name === 'string'
        && Boolean(item.name.trim())
        && Number.isFinite(item.quantity)
        && item.quantity > 0
        && Number.isFinite(item.price)
        && item.price >= 0
        && Number.isFinite(item.subtotal)
        && item.subtotal >= 0
    );
    if (
        !snapshot
        || !Number.isInteger(snapshot.orderId)
        || Number(snapshot.orderId) <= 0
        || typeof snapshot.invoiceNumber !== 'string'
        || !snapshot.invoiceNumber.trim()
        || typeof snapshot.companyName !== 'string'
        || !snapshot.companyName.trim()
        || typeof snapshot.branchName !== 'string'
        || !snapshot.branchName.trim()
        || typeof snapshot.currencySymbol !== 'string'
        || !Array.isArray(snapshot.items)
        || snapshot.items.length === 0
        || hasInvalidItem
        || amountFields.some((amount) => !Number.isFinite(amount))
        || Number(snapshot.grossSubtotal) < 0
        || Number(snapshot.discount) < 0
        || Number(snapshot.subtotal) < 0
        || Number(snapshot.tax) < 0
        || Number(snapshot.tipAmount) < 0
        || Number(snapshot.total) < 0
        || Number.isNaN(new Date(String(snapshot.date)).getTime())
        || hasInvalidOptionalFields(snapshot)
    ) {
        throw new Error(INTEGRITY_ERROR);
    }
}

const TICKET_STYLES = `
        @page { size: 80mm auto; margin: 0; }
        * { box-sizing: border-box; }
        html, body { margin: 0; padding: 0; background: #fff; }
        body { color: #000; font-family: 'Segoe UI', Roboto, Arial, sans-serif; font-size: 12px; line-height: 1.35; }
        .ticket { width: 80mm; margin: 0 auto; padding: 5mm 4mm 7mm; }
        .ticket + .ticket { page-break-before: always; break-before: page; }
        p { margin: 0; }
        .center { text-align: center; }
        .brand { font-size: 17px; font-weight: 800; letter-spacing: .01em; }
        .small { font-size: 11px; }
        .sep { border: 0; border-top: 1px dashed #000; margin: 8px 0; }
        .doc { margin: 2px 0; font-size: 14px; font-weight: 800; letter-spacing: .04em; }
        .payer { margin-top: 2px; font-size: 12px; font-weight: 700; overflow-wrap: anywhere; }
        .badge { display: inline-block; margin-top: 3px; padding: 1px 8px; border: 1px solid #000; border-radius: 3px; font-size: 10px; font-weight: 700; letter-spacing: .06em; }
        .row { display: flex; justify-content: space-between; gap: 8px; }
        .row > span:last-child { text-align: right; white-space: nowrap; }
        .label { color: #000; opacity: .75; }
        .items-head { display: flex; justify-content: space-between; font-size: 10px; font-weight: 700; letter-spacing: .06em; text-transform: uppercase; padding-bottom: 3px; border-bottom: 1px solid #000; margin-bottom: 4px; }
        .item { padding: 3px 0; }
        .item + .item { border-top: 1px dotted #999; }
        .item-name { font-weight: 600; overflow-wrap: anywhere; }
        .item-calc { display: flex; justify-content: space-between; font-size: 11px; font-variant-numeric: tabular-nums; }
        .item-calc span:last-child { font-weight: 700; font-size: 12px; }
        .totals .row { padding: 1px 0; font-variant-numeric: tabular-nums; }
        .grand { margin-top: 5px; padding: 6px 0; border-top: 2px solid #000; border-bottom: 2px solid #000; font-size: 16px; font-weight: 900; }
        .payments { margin-top: 6px; }
        .payments .row { padding: 1px 0; font-variant-numeric: tabular-nums; }
        .section-title { font-size: 10px; font-weight: 700; letter-spacing: .06em; text-transform: uppercase; padding-bottom: 2px; border-bottom: 1px solid #000; margin-bottom: 3px; }
        .thanks { margin-top: 10px; font-weight: 700; }
        @media screen { .ticket { margin: 16px auto; box-shadow: 0 0 0 1px #ddd, 0 6px 24px rgba(0,0,0,.12); } }
`;

/** "Comensal 2 de 3 — Ana" (splitIndex 1-based); null si no es factura de comensal. */
export function splitHeading(invoice: PrintableInvoiceSnapshot): string | null {
    if (isAbsent(invoice.splitCount)) return null;
    const count = Number(invoice.splitCount);
    const index = Number(invoice.splitIndex);
    const name = typeof invoice.payerName === 'string' ? invoice.payerName.trim() : '';
    const position = Number.isInteger(index) && index >= 1 && index <= count
        ? `Comensal ${index} de ${count}`
        : `Comensal (${count} en total)`;
    // El nombre por defecto ("Comensal 2") no aporta nada junto a "Comensal 2 de 3".
    const isDefaultName = /^comensal\s*\d*$/i.test(name);
    return name && !isDefaultName ? `${position} — ${name}` : position;
}

/** Líneas impresas: en SUMMARY una sola línea por el subtotal bruto; `items` conserva siempre el detalle real. */
export function visibleLines(invoice: PrintableInvoiceSnapshot): PrintableInvoiceSnapshot['items'] {
    if (invoice.displayMode !== 'SUMMARY') return invoice.items;
    const label = invoice.summaryLabel?.trim() || DEFAULT_SUMMARY_LABEL;
    return [{ name: label, quantity: 1, price: invoice.grossSubtotal, subtotal: invoice.grossSubtotal }];
}

/**
 * Renders only the immutable snapshot returned by fiscal issuance. It never
 * reads the mutable order/table state to reconstruct an already-issued invoice.
 * Formato ticket térmico (80 mm): texto negro, separadores punteados y totales destacados.
 */
function renderTicket(
    value: unknown,
    documentType: 'INVOICE' | 'PRE_INVOICE',
): { title: string; body: string } {
    assertPrintableSnapshot(value);
    const invoice = value;
    const e = escapeHtml;
    const cur = e(invoice.currencySymbol);
    const amount = (n: number) => `${cur} ${e(money(n))}`;
    const issuedAt = new Date(invoice.date).toLocaleString('es-NI', { dateStyle: 'short', timeStyle: 'short' });
    const isPreInvoice = documentType === 'PRE_INVOICE';
    const isSummary = invoice.displayMode === 'SUMMARY';
    // IVA off or 0%: no IVA line; the subtotals only when a discount needs them to add up.
    const taxed = Number(invoice.tax) > 0;
    const title = isPreInvoice
        ? `Prefactura de orden #${invoice.orderId}`
        : `Factura ${invoice.invoiceNumber}`;
    const itemCount = invoice.items.reduce((sum, item) => sum + item.quantity, 0);
    const heading = splitHeading(invoice);
    const payments = Array.isArray(invoice.payments) ? invoice.payments : [];

    const body = `<main class="ticket">
    <div class="center">
        <p class="brand">${e(invoice.companyName)}</p>
        <p class="small">RUC: ${e(invoice.companyRuc || 'N/A')}</p>
        <p class="small">${e(invoice.branchName)}</p>
        ${invoice.branchAddress ? `<p class="small">${e(invoice.branchAddress)}</p>` : ''}
        ${invoice.branchPhone ? `<p class="small">Tel: ${e(invoice.branchPhone)}</p>` : ''}
    </div>
    <hr class="sep">
    <div class="center">
        ${isPreInvoice
        ? `<p class="doc">PREFACTURA</p><p class="small">Referencia ${e(invoice.invoiceNumber)}</p><span class="badge">NO ES FACTURA FISCAL</span>`
        : `<p class="doc">FACTURA ${e(invoice.invoiceNumber)}</p>`}
        ${heading ? `<p class="payer">${e(heading)}</p>` : ''}
    </div>
    <hr class="sep">
    <div class="row"><span class="label">Fecha</span><span>${e(issuedAt)}</span></div>
    <div class="row"><span class="label">Orden</span><span>#${e(invoice.orderId)}</span></div>
    <div class="row"><span class="label">Cliente</span><span>${e(invoice.customerName || 'Cliente general')}</span></div>
    <div class="row"><span class="label">${e(invoice.customerTaxIdType || 'Identificación')}</span><span>${e(invoice.customerRuc || 'N/A')}</span></div>
    ${invoice.customerFiscalAddress ? `<p class="small">Dirección fiscal: ${e(invoice.customerFiscalAddress)}</p>` : ''}
    ${invoice.customerEmail ? `<p class="small">Correo: ${e(invoice.customerEmail)}</p>` : ''}
    ${invoice.customerPhone ? `<p class="small">Tel: ${e(invoice.customerPhone)}</p>` : ''}
    <hr class="sep">
    <div class="items-head"><span>Descripción</span><span>Importe</span></div>
    ${visibleLines(invoice).map((item) => `<div class="item">
        <p class="item-name">${e(item.name)}</p>
        <div class="item-calc"><span>${e(item.quantity)} x ${amount(item.price)}</span><span>${amount(item.subtotal)}</span></div>
    </div>`).join('')}
    <hr class="sep">
    <div class="totals">
        ${isSummary ? '' : `<div class="row small"><span class="label">Artículos</span><span>${e(itemCount)}</span></div>`}
        ${taxed || invoice.discount > 0 ? `<div class="row"><span>Subtotal bruto</span><span>${amount(invoice.grossSubtotal)}</span></div>` : ''}
        ${invoice.discount > 0 ? `<div class="row"><span>Descuento</span><span>-${amount(invoice.discount)}</span></div>` : ''}
        ${taxed ? `<div class="row"><span>Subtotal neto</span><span>${amount(invoice.subtotal)}</span></div>
        <div class="row"><span>IVA (${e(invoice.taxRatePercent)}%)</span><span>${amount(invoice.tax)}</span></div>` : ''}
        ${invoice.tipAmount > 0 ? `<div class="row"><span>Propina (${e(invoice.tipRatePercent)}%)</span><span>${amount(invoice.tipAmount)}</span></div>` : ''}
        <div class="row grand"><span>TOTAL</span><span>${amount(invoice.total)}</span></div>
    </div>
    ${payments.length > 0 ? `<div class="payments">
        <p class="section-title">Método de pago</p>
        ${payments.map((payment) => `<div class="row"><span>${e(payment.methodName.trim() || payment.methodType || 'Pago')}</span><span>${amount(payment.amount)}</span></div>`).join('')}
    </div>` : ''}
    <div class="center">
        <p class="thanks">${isPreInvoice
        ? 'Documento previo al pago. No es una factura fiscal.'
        : '¡Gracias por su compra!'}</p>
        <p class="small">Impreso el ${e(new Date().toLocaleString('es-NI', { dateStyle: 'short', timeStyle: 'short' }))}</p>
    </div>
</main>`;
    return { title, body };
}

function wrapDocument(title: string, bodies: string[]): string {
    return `<!doctype html>
<html lang="es">
<head>
    <meta charset="utf-8">
    <meta name="viewport" content="width=device-width, initial-scale=1">
    <title>${escapeHtml(title)}</title>
    <style>${TICKET_STYLES}</style>
</head>
<body>
${bodies.join('\n')}
</body>
</html>`;
}

export function renderInvoiceHtml(value: unknown): string {
    const { title, body } = renderTicket(value, 'INVOICE');
    return wrapDocument(title, [body]);
}

/** N facturas (p. ej. una por comensal) en UNA ventana; cada una inicia página nueva. */
export function renderInvoicesHtml(values: unknown[]): string {
    if (!Array.isArray(values) || values.length === 0) throw new Error(INTEGRITY_ERROR);
    const tickets = values.map((value) => renderTicket(value, 'INVOICE'));
    const title = tickets.length === 1
        ? tickets[0].title
        : `Facturas ${tickets.map((ticket) => ticket.title.replace(/^Factura /, '')).join(', ')}`;
    return wrapDocument(title, tickets.map((ticket) => ticket.body));
}

export function renderPreInvoiceHtml(value: unknown): string {
    const { title, body } = renderTicket(value, 'PRE_INVOICE');
    return wrapDocument(title, [body]);
}

export function renderInvoiceLoadingHtml(orderId: number): string {
    return `<!doctype html><html lang="es"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><title>Emitiendo factura</title></head><body style="font-family:Arial,sans-serif;padding:24px"><p>Emitiendo factura fiscal de la orden #${escapeHtml(orderId)}…</p></body></html>`;
}

export function renderPreInvoiceLoadingHtml(orderId: number): string {
    return `<!doctype html><html lang="es"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><title>Preparando prefactura</title></head><body style="font-family:Arial,sans-serif;padding:24px"><p>Preparando la prefactura de la orden #${escapeHtml(orderId)}…</p></body></html>`;
}

/**
 * Extrae el snapshot imprimible de una respuesta de factura: algunas rutas
 * devuelven el snapshot directo y otras la fila (p. ej. SplitInvoice) con `snapshot`.
 */
export function snapshotFromResponse(data: unknown): unknown {
    if (data && typeof data === 'object' && 'snapshot' in data) {
        const nested = (data as { snapshot?: unknown }).snapshot;
        if (nested && typeof nested === 'object') return nested;
    }
    return data;
}

/** Abre en una ventana ya abierta (dentro del clic) el documento final y lanza la impresión. */
export function writeAndPrint(target: Window, html: string): void {
    if (target.closed) return;
    target.document.open();
    target.document.write(html);
    target.document.close();
    target.focus();
    window.setTimeout(() => {
        if (!target.closed) target.print();
    }, 250);
}
