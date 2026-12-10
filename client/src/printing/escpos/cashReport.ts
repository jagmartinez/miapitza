import { buildCashShiftReportHtml, getMovementAuditLabel, getMovementPaymentOrigin } from '../../pages/cashShiftReport';
import type { CashMovement } from '../../types';
import { EscPosBuilder, type EscPosConfig } from './builder';
import { formatAmount, ticketText, wrap } from './text';

export type CashShiftReportInput = Parameters<typeof buildCashShiftReportHtml>[0];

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
    const { shift, amounts, movements, counts, symbol, header, salesByMethod, discounts, tips } = data;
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
        b.line('Ordenes cobradas', String(Number(salesByMethod.paymentCount) || 0));
        if (finite(discounts) && discounts > 0) b.line('Descuentos aplicados', m(discounts));
        if (finite(tips) && tips > 0) b.line('Propinas', m(tips));
        b.rule('-');
    }

    b.bold(true).text('BILLETAJE (EFECTIVO)').bold(false);
    b.line('Denominación        Cant.', 'Subtotal');
    for (const r of counts.bills) b.line(`Billete ${cur} ${r.denomination}`.padEnd(20) + String(r.count).padStart(5), m(r.denomination * r.count));
    for (const r of counts.coins) b.line(`Moneda ${cur} ${money(r.denomination)}`.padEnd(20) + String(r.count).padStart(5), m(r.denomination * r.count));
    for (const r of counts.usdBills ?? []) {
        if (Number(r.count) > 0) b.line(`Billete US$ ${r.denomination}`.padEnd(20) + String(r.count).padStart(5), `US$ ${money(r.denomination * r.count)}`);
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
