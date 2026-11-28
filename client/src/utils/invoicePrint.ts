import { formatNumber } from '../ui/format/number';
import { escapeHtml } from './escapeHtml';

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
}

function money(value: number): string {
    return formatNumber(value);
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
    ) {
        throw new Error('La respuesta fiscal emitida no contiene un documento imprimible íntegro.');
    }
}

/**
 * Renders only the immutable snapshot returned by fiscal issuance. It never
 * reads the mutable order/table state to reconstruct an already-issued invoice.
 * Formato ticket térmico (80 mm): texto negro, separadores punteados y totales destacados.
 */
function renderSalesDocumentHtml(
    value: unknown,
    documentType: 'INVOICE' | 'PRE_INVOICE',
): string {
    assertPrintableSnapshot(value);
    const invoice = value;
    const e = escapeHtml;
    const cur = e(invoice.currencySymbol);
    const amount = (n: number) => `${cur} ${e(money(n))}`;
    const issuedAt = new Date(invoice.date).toLocaleString('es-NI', { dateStyle: 'short', timeStyle: 'short' });
    const isPreInvoice = documentType === 'PRE_INVOICE';
    const documentTitle = isPreInvoice
        ? `Prefactura de orden #${invoice.orderId}`
        : `Factura ${invoice.invoiceNumber}`;
    const itemCount = invoice.items.reduce((sum, item) => sum + item.quantity, 0);

    return `<!doctype html>
<html lang="es">
<head>
    <meta charset="utf-8">
    <meta name="viewport" content="width=device-width, initial-scale=1">
    <title>${e(documentTitle)}</title>
    <style>
        @page { size: 80mm auto; margin: 0; }
        * { box-sizing: border-box; }
        html, body { margin: 0; padding: 0; background: #fff; }
        body { width: 80mm; margin: 0 auto; padding: 5mm 4mm 7mm; color: #000; font-family: 'Segoe UI', Roboto, Arial, sans-serif; font-size: 12px; line-height: 1.35; }
        p { margin: 0; }
        .center { text-align: center; }
        .brand { font-size: 17px; font-weight: 800; letter-spacing: .01em; }
        .small { font-size: 11px; }
        .sep { border: 0; border-top: 1px dashed #000; margin: 8px 0; }
        .doc { margin: 2px 0; font-size: 14px; font-weight: 800; letter-spacing: .04em; }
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
        .thanks { margin-top: 10px; font-weight: 700; }
        @media screen { body { margin: 16px auto; box-shadow: 0 0 0 1px #ddd, 0 6px 24px rgba(0,0,0,.12); } }
    </style>
</head>
<body>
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
    ${invoice.items.map((item) => `<div class="item">
        <p class="item-name">${e(item.name)}</p>
        <div class="item-calc"><span>${e(item.quantity)} x ${amount(item.price)}</span><span>${amount(item.subtotal)}</span></div>
    </div>`).join('')}
    <hr class="sep">
    <div class="totals">
        <div class="row small"><span class="label">Artículos</span><span>${e(itemCount)}</span></div>
        <div class="row"><span>Subtotal bruto</span><span>${amount(invoice.grossSubtotal)}</span></div>
        ${invoice.discount > 0 ? `<div class="row"><span>Descuento</span><span>-${amount(invoice.discount)}</span></div>` : ''}
        <div class="row"><span>Subtotal neto</span><span>${amount(invoice.subtotal)}</span></div>
        <div class="row"><span>IVA (${e(invoice.taxRatePercent)}%)</span><span>${amount(invoice.tax)}</span></div>
        ${invoice.tipAmount > 0 ? `<div class="row"><span>Propina (${e(invoice.tipRatePercent)}%)</span><span>${amount(invoice.tipAmount)}</span></div>` : ''}
        <div class="row grand"><span>TOTAL</span><span>${amount(invoice.total)}</span></div>
    </div>
    <div class="center">
        <p class="thanks">${isPreInvoice
        ? 'Documento previo al pago. No es una factura fiscal.'
        : '¡Gracias por su compra!'}</p>
        <p class="small">Impreso el ${e(new Date().toLocaleString('es-NI', { dateStyle: 'short', timeStyle: 'short' }))}</p>
    </div>
</body>
</html>`;
}

export function renderInvoiceHtml(value: unknown): string {
    return renderSalesDocumentHtml(value, 'INVOICE');
}

export function renderPreInvoiceHtml(value: unknown): string {
    return renderSalesDocumentHtml(value, 'PRE_INVOICE');
}

export function renderInvoiceLoadingHtml(orderId: number): string {
    return `<!doctype html><html lang="es"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><title>Emitiendo factura</title></head><body style="font-family:Arial,sans-serif;padding:24px"><p>Emitiendo factura fiscal de la orden #${escapeHtml(orderId)}…</p></body></html>`;
}

export function renderPreInvoiceLoadingHtml(orderId: number): string {
    return `<!doctype html><html lang="es"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><title>Preparando prefactura</title></head><body style="font-family:Arial,sans-serif;padding:24px"><p>Preparando la prefactura de la orden #${escapeHtml(orderId)}…</p></body></html>`;
}
