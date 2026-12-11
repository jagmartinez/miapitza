import type { CashMovement } from '../types';
import { escapeHtml } from '../utils/escapeHtml';

interface DenomCountRow {
    denomination: number;
    count: number;
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type ReportData = any;

export interface CashShiftReportHeader {
    companyName?: string;
    ruc?: string | null;
    branchName?: string;
    branchAddress?: string;
    branchPhone?: string;
}

export interface CashShiftReportSalesByMethod {
    cash: number;
    card: number;
    transfer: number;
    paymentCount: number;
}

const CASH_MOVEMENT_CATEGORY_LABELS: Record<string, string> = {
    POS_SALE: 'Venta POS',
    CATERING_SALE: 'Cobro Catering',
    POS_PAYMENT_REVERSAL: 'Reverso de pago POS',
    CATERING_PAYMENT_REVERSAL: 'Reverso de pago Catering',
    CREDIT_NOTE_REFUND: 'Reembolso por nota de crédito',
    MANUAL_INCOME: 'Entrada manual',
    MANUAL_OUTFLOW: 'Salida manual',
    UNCLASSIFIED_INCOME: 'Entrada no clasificada',
    UNCLASSIFIED_OUTFLOW: 'Salida no clasificada'
};

export const getMovementCategoryLabel = (movement: CashMovement): string =>
    movement.category
        ? (CASH_MOVEMENT_CATEGORY_LABELS[movement.category] || 'Movimiento no clasificado')
        : 'Movimiento no clasificado';

export const getMovementPaymentOrigin = (movement: CashMovement): string =>
    movement.paymentMethod?.name || 'Movimiento no clasificado';

export const getMovementAuditLabel = (movement: CashMovement): string => {
    const typeLabel = movement.paymentMethod?.type
        ? ({
            CASH: 'Efectivo',
            CARD: 'Tarjeta',
            BANK_TRANSFER: 'Transferencia bancaria',
            OTHER: 'Otro método'
        }[movement.paymentMethod.type])
        : null;
    return [getMovementCategoryLabel(movement), typeLabel].filter(Boolean).join(' · ');
};

const formatCurrency = (value: number): string =>
    (Number.isFinite(value) ? value : 0).toLocaleString('es-NI', { minimumFractionDigits: 2, maximumFractionDigits: 2 });

const formatDenomination = (value: number): string =>
    value.toLocaleString('es-NI', { minimumFractionDigits: value % 1 === 0 ? 0 : 2, maximumFractionDigits: 2 });

const formatDateTime = (value: unknown): string => {
    if (!value) return '';
    const date = new Date(value as string);
    return Number.isNaN(date.getTime())
        ? ''
        : date.toLocaleString('es-NI', { day: '2-digit', month: '2-digit', year: 'numeric', hour: '2-digit', minute: '2-digit' });
};

const ORIGIN_HEADER = 'Forma de pago / origen';

const isFiniteNumber = (value: unknown): value is number => typeof value === 'number' && Number.isFinite(value);

/** Documento HTML independiente del reporte de arqueo (se escribe en una ventana de impresión aparte). A4 por defecto, con vista de 80 mm. */
export function buildCashShiftReportHtml({ shift, amounts, movements, counts, symbol, salesCash, header, salesByMethod, discounts, tips, openingCount }: {
    shift: ReportData;
    amounts: ReportData;
    movements: { in: CashMovement[]; out: CashMovement[] };
    counts: { bills: DenomCountRow[]; coins: DenomCountRow[]; usdBills?: DenomCountRow[] };
    symbol: string;
    salesCash: number;
    header?: CashShiftReportHeader | null;
    salesByMethod?: CashShiftReportSalesByMethod | null;
    discounts?: number | null;
    tips?: number | null;
    /** Billetaje con el que abrió el turno; null/ausente en turnos anteriores a esta función. */
    openingCount?: { bills: DenomCountRow[]; coins: DenomCountRow[] } | null;
}): string {
    const sym = escapeHtml(symbol);
    const money = (value: number) => `${sym} ${formatCurrency(value)}`;
    const isClosed = !!shift.endDate;
    const status = String(shift.status || (isClosed ? 'CERRADO' : 'ABIERTO'));

    // --- Encabezado ---
    const companyName = header?.companyName ? escapeHtml(header.companyName) : '';
    const branchLine = [header?.branchName, header?.branchAddress, header?.branchPhone ? `Tel. ${header.branchPhone}` : '']
        .filter(Boolean).map((part) => escapeHtml(String(part))).join(' · ');
    const rucLine = header?.ruc ? `RUC ${escapeHtml(header.ruc)}` : '';

    // --- Resumen esperado vs contado (nunca se deriva el esperado: un cajero ciego no lo recibe) ---
    const expected = isFiniteNumber(amounts.expectedEndAmount) ? amounts.expectedEndAmount : undefined;
    const counted = isFiniteNumber(amounts.actualEndAmount) ? amounts.actualEndAmount : null;
    const difference = isFiniteNumber(amounts.difference) ? amounts.difference : null;
    const netSalesCash = Number(amounts.totalSalesCash ?? salesCash ?? 0);

    let resultBlock: string;
    if (!isClosed || counted === null) {
        resultBlock = `<div class="result" data-tone="neutral"><span class="result-label">Resultado del arqueo</span><strong>Pendiente</strong><span class="result-hint">El turno sigue abierto; el conteo se registra al cerrar.</span></div>`;
    } else if (difference === null) {
        resultBlock = `<div class="result" data-tone="neutral"><span class="result-label">Resultado del arqueo</span><strong>No disponible</strong></div>`;
    } else {
        const cuadrado = Math.abs(difference) < 0.005;
        const tone = cuadrado ? 'ok' : difference > 0 ? 'warn' : 'bad';
        const label = cuadrado ? 'Cuadrado' : difference > 0 ? 'Sobrante' : 'Faltante';
        resultBlock = `<div class="result" data-tone="${tone}"><span class="result-label">Diferencia · ${label}</span><strong>${difference > 0 ? '+' : difference < 0 ? '-' : ''}${money(Math.abs(difference))}</strong></div>`;
    }

    const summaryBlock = `
        <section class="block avoid">
            <h2>Resumen del efectivo</h2>
            <div class="line"><span>Fondo inicial</span><span>${money(Number(amounts.startAmount || 0))}</span></div>
            <div class="line"><span>+ Ventas netas en efectivo (POS + Catering)</span><span>${money(netSalesCash)}</span></div>
            <div class="line"><span>+ Otros ingresos de caja</span><span>${money(Number(amounts.otherIncome || 0))}</span></div>
            <div class="line"><span>− Gastos y retiros</span><span>${money(Number(amounts.otherOutflows || 0))}</span></div>
            <div class="line strong"><span>Esperado en caja</span><span>${expected === undefined ? 'Oculto (arqueo ciego)' : money(expected)}</span></div>
            <div class="line strong"><span>Contado</span><span>${counted === null ? 'Pendiente' : money(counted)}</span></div>
            ${resultBlock}
            <p class="note">Otros ingresos son únicamente entradas manuales o no asociadas a una venta. No incluyen cobros POS/Catering. Las ventas netas descuentan reversos y notas de crédito.</p>
        </section>`;

    // --- Denominaciones (solo cantidades > 0) ---
    const exchangeRate = isFiniteNumber(shift.closingExchangeRate) ? shift.closingExchangeRate : null;
    const denomRows = (rows: DenomCountRow[] | undefined, label: string, prefix: string, fmt: (v: number) => string) =>
        (rows || [])
            .filter((row) => Number(row.count) > 0)
            .sort((a, b) => b.denomination - a.denomination)
            .map((row) => `<tr><td>${label} ${prefix} ${formatDenomination(Number(row.denomination))}</td><td class="r">${Number(row.count)}</td><td class="r">${fmt(Number(row.denomination) * Number(row.count))}</td></tr>`)
            .join('');
    const usdTotal = (counts.usdBills || []).reduce((sum, row) => sum + Number(row.denomination) * Number(row.count || 0), 0);
    const denomBody = [
        denomRows(counts.bills, 'Billete', sym, money),
        denomRows(counts.coins, 'Moneda', sym, money),
        denomRows(counts.usdBills, 'Billete', 'US$', (v) => `US$ ${formatCurrency(v)}`)
    ].join('');
    const usdFoot = usdTotal > 0
        ? `<tr><td colspan="2">Dólares (US$ ${formatCurrency(usdTotal)}${exchangeRate ? ` × ${formatCurrency(exchangeRate)}` : ''})</td><td class="r">${exchangeRate ? money(usdTotal * exchangeRate) : 'T/C no registrado'}</td></tr>`
        : '';
    const denomBlock = `
        <section class="block avoid">
            <h2>Desglose de denominaciones</h2>
            ${denomBody
                ? `<table><thead><tr><th>Denominación</th><th class="r">Cant.</th><th class="r">Subtotal</th></tr></thead>
                   <tbody>${denomBody}</tbody>
                   <tfoot>${usdFoot}<tr class="total"><td colspan="2">Total contado</td><td class="r">${counted === null ? 'Pendiente' : money(counted)}</td></tr></tfoot></table>`
                : `<p class="empty">${isClosed ? 'El cierre no registró conteo por denominación.' : 'Sin conteo registrado: el turno sigue abierto.'}</p>`}
        </section>`;

    // --- Billetaje de apertura (solo si el turno lo registró) ---
    const openingBody = [
        denomRows(openingCount?.bills, 'Billete', sym, money),
        denomRows(openingCount?.coins, 'Moneda', sym, money)
    ].join('');
    const openingTotal = [...(openingCount?.bills || []), ...(openingCount?.coins || [])]
        .reduce((sum, row) => sum + Number(row.denomination) * Number(row.count || 0), 0);
    const openingBlock = openingBody
        ? `
        <section class="block avoid">
            <h2>Fondo inicial · billetaje</h2>
            <table><thead><tr><th>Denominación</th><th class="r">Cant.</th><th class="r">Subtotal</th></tr></thead>
            <tbody>${openingBody}</tbody>
            <tfoot><tr class="total"><td colspan="2">Total fondo inicial</td><td class="r">${money(openingTotal)}</td></tr></tfoot></table>
        </section>`
        : '';

    // --- Ventas por medio de pago ---
    const salesBlock = salesByMethod
        ? (() => {
            const rows = [
                { label: 'Efectivo', value: Number(salesByMethod.cash) },
                { label: 'Tarjeta', value: Number(salesByMethod.card) },
                { label: 'Transferencia / otros', value: Number(salesByMethod.transfer) }
            ].filter((row) => Number.isFinite(row.value));
            const total = rows.reduce((sum, row) => sum + row.value, 0);
            return `
        <section class="block avoid">
            <h2>Ventas por medio de pago</h2>
            ${rows.map((row) => `<div class="line"><span>${row.label}</span><span>${money(row.value)}</span></div>`).join('')}
            <div class="line strong"><span>Total vendido</span><span>${money(total)}</span></div>
            <div class="line"><span>Órdenes cobradas</span><span>${Number(salesByMethod.paymentCount) || 0}</span></div>
            ${isFiniteNumber(discounts) && discounts > 0 ? `<div class="line"><span>Descuentos aplicados</span><span>${money(discounts)}</span></div>` : ''}
            ${isFiniteNumber(tips) && tips > 0 ? `<div class="line"><span>Propinas</span><span>${money(tips)}</span></div>` : ''}
            <p class="note">Tarjeta y transferencia se concilian contra el voucher o estado bancario; no entran al arqueo de efectivo.</p>
        </section>`;
        })()
        : '';

    // --- Ingresos / egresos ---
    const byTime = (a: CashMovement, b: CashMovement) => new Date(a.createdAt).getTime() - new Date(b.createdAt).getTime();
    const movementTable = (title: string, rows: CashMovement[], sign: '+' | '-') => {
        const total = rows.reduce((sum, m) => sum + Number(m.amount || 0), 0);
        return `
        <section class="block">
            <h2>${title} <span class="count">(${rows.length})</span></h2>
            ${rows.length === 0
                ? '<p class="empty">Sin movimientos.</p>'
                : `<table class="moves"><thead><tr><th>Hora</th><th>Documento</th><th>${ORIGIN_HEADER}</th><th>Descripción</th><th class="r">Monto</th></tr></thead>
                   <tbody>${[...rows].sort(byTime).map((m) => `<tr>
                        <td class="nowrap">${escapeHtml(new Date(m.createdAt).toLocaleTimeString('es-NI', { hour: '2-digit', minute: '2-digit' }))}</td>
                        <td>${escapeHtml(m.documentNumber || m.reference || '-')}</td>
                        <td>${escapeHtml(getMovementPaymentOrigin(m))}<br><small>${escapeHtml(getMovementAuditLabel(m))}</small></td>
                        <td>${escapeHtml(m.description || '-')}${m.supplier ? ` <small>(${escapeHtml(m.supplier.name)})</small>` : ''}</td>
                        <td class="r nowrap">${sign}${money(Math.abs(Number(m.amount)))}</td>
                   </tr>`).join('')}</tbody>
                   <tfoot><tr class="total"><td colspan="4">Total ${title.toLowerCase()}</td><td class="r nowrap">${sign}${money(total)}</td></tr></tfoot></table>`}
        </section>`;
    };

    const notes = shift.notes ? String(shift.notes) : '';
    const closedByName = shift.closedBy?.name ? escapeHtml(shift.closedBy.name) : '';

    return `<!doctype html>
<html lang="es">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>Arqueo de caja - Turno #${escapeHtml(shift.id)}</title>
<style id="page-size">@page { size: A4; margin: 12mm; }</style>
<style>
    * { box-sizing: border-box; }
    body { margin: 0; padding: 24px; font-family: 'Inter', system-ui, -apple-system, 'Segoe UI', sans-serif; color: #1a1a1a; font-size: 12px; line-height: 1.45; background: #fff; }
    .sheet { max-width: 186mm; margin: 0 auto; }
    .toolbar { display: flex; gap: 8px; justify-content: flex-end; margin-bottom: 16px; }
    .toolbar button { padding: 8px 14px; border: 1px solid #cbd5e1; border-radius: 6px; background: #fff; cursor: pointer; font: inherit; }
    .toolbar button.primary { background: #2563eb; border-color: #2563eb; color: #fff; }
    header.doc { display: flex; flex-wrap: wrap; justify-content: space-between; gap: 12px; padding-bottom: 12px; border-bottom: 2px solid #111; }
    header.doc h1 { margin: 0; font-size: 18px; letter-spacing: .04em; text-transform: uppercase; }
    header.doc .company { font-weight: 700; font-size: 14px; }
    header.doc .muted, .muted { color: #555; }
    .status { display: inline-block; padding: 2px 8px; border: 1px solid #111; border-radius: 4px; font-size: 10px; font-weight: 700; letter-spacing: .05em; }
    .meta { display: grid; grid-template-columns: repeat(3, minmax(0, 1fr)); gap: 6px 16px; margin: 12px 0 4px; }
    .meta div { display: flex; flex-direction: column; }
    .meta span { color: #555; font-size: 10px; text-transform: uppercase; letter-spacing: .04em; }
    .grid { display: grid; grid-template-columns: repeat(2, minmax(0, 1fr)); gap: 0 24px; }
    .block { margin-top: 16px; }
    .avoid { break-inside: avoid; page-break-inside: avoid; }
    h2 { margin: 0 0 8px; padding-bottom: 4px; border-bottom: 1px solid #ccc; font-size: 12px; text-transform: uppercase; letter-spacing: .04em; color: #333; }
    h2 .count { color: #777; font-weight: 400; }
    .line { display: flex; justify-content: space-between; gap: 12px; padding: 4px 0; border-bottom: 1px dashed #e2e2e2; }
    .line span:last-child { text-align: right; font-variant-numeric: tabular-nums; white-space: nowrap; }
    .line.strong { font-weight: 700; border-bottom-style: solid; }
    .result { display: flex; flex-wrap: wrap; align-items: baseline; justify-content: space-between; gap: 4px 12px; margin-top: 10px; padding: 10px 12px; border: 2px solid #111; border-radius: 6px; }
    .result strong { font-size: 18px; font-variant-numeric: tabular-nums; }
    .result-label { font-weight: 700; text-transform: uppercase; letter-spacing: .04em; }
    .result-hint { flex-basis: 100%; color: #555; font-size: 11px; }
    .result[data-tone="ok"] { border-color: #15803d; color: #15803d; background: #f0fdf4; }
    .result[data-tone="warn"] { border-color: #b45309; color: #b45309; background: #fffbeb; }
    .result[data-tone="bad"] { border-color: #b91c1c; color: #b91c1c; background: #fef2f2; }
    .note { margin: 6px 0 0; color: #666; font-size: 10px; }
    .empty { margin: 0; color: #666; }
    table { width: 100%; border-collapse: collapse; font-size: 11px; }
    th { text-align: left; padding: 5px 6px; border-bottom: 1px solid #999; font-size: 10px; text-transform: uppercase; letter-spacing: .03em; color: #444; }
    td { padding: 4px 6px; border-bottom: 1px solid #eee; vertical-align: top; }
    td small { color: #666; }
    .r { text-align: right; font-variant-numeric: tabular-nums; }
    .nowrap { white-space: nowrap; }
    tr.total td, tfoot td { font-weight: 700; border-top: 1px solid #999; border-bottom: 0; }
    thead { display: table-header-group; }
    tr { break-inside: avoid; page-break-inside: avoid; }
    .notes { margin: 0; padding: 8px 10px; border: 1px solid #ddd; border-radius: 6px; white-space: pre-wrap; overflow-wrap: anywhere; }
    .signatures { display: grid; grid-template-columns: repeat(2, minmax(0, 1fr)); gap: 48px; margin-top: 56px; }
    .signature { border-top: 1px solid #000; padding-top: 6px; text-align: center; }
    .signature span { display: block; color: #555; font-size: 10px; }
    footer.doc { margin-top: 24px; text-align: center; color: #777; font-size: 10px; }

    /* Vista de 80 mm (impresora térmica) */
    body.ticket { padding: 8px; font-size: 11px; }
    body.ticket .sheet { max-width: 72mm; }
    body.ticket header.doc { flex-direction: column; text-align: center; align-items: center; }
    body.ticket .meta, body.ticket .grid, body.ticket .signatures { grid-template-columns: minmax(0, 1fr); }
    body.ticket .signatures { gap: 40px; margin-top: 40px; }
    body.ticket .result strong { font-size: 15px; }
    body.ticket table.moves th:nth-child(2), body.ticket table.moves td:nth-child(2),
    body.ticket table.moves th:nth-child(3), body.ticket table.moves td:nth-child(3) { display: none; }
    body.ticket .result, body.ticket .result[data-tone] { background: none; }

    @media (max-width: 640px) {
        .meta, .grid { grid-template-columns: minmax(0, 1fr); }
    }
    @media print {
        body { padding: 0; }
        .no-print { display: none !important; }
        .result { -webkit-print-color-adjust: exact; print-color-adjust: exact; }
    }
</style>
</head>
<body>
<div class="sheet">
    <div class="toolbar no-print">
        <button type="button" onclick="document.body.classList.remove('ticket');document.getElementById('page-size').textContent='@page { size: A4; margin: 12mm; }';window.print()" class="primary">Imprimir A4</button>
        <button type="button" onclick="document.body.classList.add('ticket');document.getElementById('page-size').textContent='@page { size: 80mm 297mm; margin: 3mm; }';window.print()">Imprimir 80 mm</button>
    </div>

    <header class="doc">
        <div>
            ${companyName ? `<div class="company">${companyName}</div>` : ''}
            ${rucLine ? `<div class="muted">${rucLine}</div>` : ''}
            ${branchLine ? `<div class="muted">${branchLine}</div>` : ''}
        </div>
        <div>
            <h1>Arqueo de caja</h1>
            <div class="muted">Turno #${escapeHtml(shift.id)} · <span class="status">${status === 'CERRADO' ? 'CERRADO' : 'ABIERTO'}</span>${shift.forceClosed ? ' · <span class="status">CIERRE FORZADO</span>' : ''}</div>
        </div>
    </header>

    <div class="meta">
        <div><span>Caja</span>${escapeHtml(shift.cashRegister || '-')}</div>
        <div><span>Cajero</span>${escapeHtml(shift.user || '-')}</div>
        <div><span>Cerrado por</span>${closedByName || (isClosed ? '-' : 'Pendiente')}</div>
        <div><span>Apertura</span>${escapeHtml(formatDateTime(shift.startDate))}</div>
        <div><span>Cierre</span>${isClosed ? escapeHtml(formatDateTime(shift.endDate)) : 'Pendiente'}</div>
        ${exchangeRate ? `<div><span>Tipo de cambio</span>${sym} ${formatCurrency(exchangeRate)} por US$</div>` : ''}
    </div>

    <div class="grid">
        <div>${summaryBlock}${openingBlock}${salesBlock}</div>
        <div>${denomBlock}</div>
    </div>

    ${movementTable('Ingresos', movements.in || [], '+')}
    ${movementTable('Egresos', movements.out || [], '-')}

    <section class="block avoid">
        <h2>Notas</h2>
        ${notes ? `<p class="notes">${escapeHtml(notes)}</p>` : '<p class="empty">Sin observaciones.</p>'}
    </section>

    <div class="signatures avoid">
        <div class="signature">Firma del cajero<span>${escapeHtml(shift.user || '')}</span></div>
        <div class="signature">Firma del supervisor<span>${closedByName && closedByName !== escapeHtml(shift.user || '') ? closedByName : 'Nombre y firma'}</span></div>
    </div>

    <footer class="doc">Generado el ${escapeHtml(formatDateTime(new Date().toISOString()))}</footer>
</div>
</body>
</html>`;
}

