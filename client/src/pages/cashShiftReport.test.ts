import { describe, expect, it } from 'vitest';
import type { CashMovement } from '../types';
import { buildCashShiftReportHtml } from './cashShiftReport';

const baseShift = {
    id: 7,
    cashRegister: 'Caja 1',
    user: 'Ana',
    startDate: '2026-11-20T14:00:00.000Z',
    endDate: '2026-11-20T22:00:00.000Z',
    status: 'CERRADO',
    closedBy: { id: 2, name: 'Luis' },
    forceClosed: false,
    closingExchangeRate: 36.5,
    notes: 'Faltante <script>alert(1)</script> autorizado',
};

const baseAmounts = {
    startAmount: 1000,
    totalSalesCash: 3500,
    otherIncome: 200,
    otherOutflows: 150,
    expectedEndAmount: 4550,
    actualEndAmount: 4200,
    difference: -350,
};

const movement = (over: Partial<CashMovement>): CashMovement => ({
    id: 1, shiftId: 7, type: 'IN', amount: 100, description: 'Venta', createdAt: '2026-11-20T15:00:00.000Z', ...over,
} as CashMovement);

function build(over: { shift?: object; amounts?: object; counts?: object } = {}) {
    return buildCashShiftReportHtml({
        shift: { ...baseShift, ...over.shift },
        amounts: { ...baseAmounts, ...over.amounts },
        movements: {
            in: [movement({ id: 1, description: 'Cobro mesa 4', reference: 'PAY-1', category: 'POS_SALE' })],
            out: [movement({ id: 2, type: 'OUT', amount: 150, description: 'Compra de hielo', supplier: { id: 1, name: 'Hielos SA' } as CashMovement['supplier'] })],
        },
        counts: {
            bills: [{ denomination: 1000, count: 4 }, { denomination: 500, count: 0 }],
            coins: [{ denomination: 5, count: 0 }],
            usdBills: [{ denomination: 20, count: 1 }],
            ...over.counts,
        },
        symbol: 'C$',
        salesCash: 3500,
        header: { companyName: 'Mia Pitza', ruc: 'J0310000000001', branchName: 'Centro', branchPhone: '2222-0000' },
        salesByMethod: { cash: 3500, card: 1200.5, transfer: 300, paymentCount: 9 },
        discounts: 50,
        tips: 0,
    });
}

describe('buildCashShiftReportHtml', () => {
    it('encabezado con empresa, sucursal, caja, cajero, apertura/cierre y líneas de firma', () => {
        const html = build();
        expect(html).toContain('Mia Pitza');
        expect(html).toContain('RUC J0310000000001');
        expect(html).toContain('Centro');
        expect(html).toContain('Caja 1');
        expect(html).toContain('Ana');
        expect(html).toContain('Apertura');
        expect(html).toContain('Cierre');
        expect(html).toContain('Firma del cajero');
        expect(html).toContain('Firma del supervisor');
        expect(html).toContain('@page { size: A4');
        expect(html).toContain('Imprimir 80 mm');
    });

    it('el modo 80 mm escribe un @page size válido (ancho y alto en longitudes, sin «auto»)', () => {
        const html = build();
        const onclick = html.match(/onclick="([^"]*)"[^>]*>Imprimir 80 mm</)?.[1] ?? '';
        const size = onclick.match(/@page \{ size: ([^;]+);/)?.[1] ?? '';
        // Una sola longitud haría la página cuadrada (80x80 mm); «auto» no se combina con longitudes.
        expect(size).toMatch(/^80mm \d+(\.\d+)?mm$/);
        expect(onclick).toContain("classList.add('ticket')");
    });

    it('destaca el faltante y el sobrante', () => {
        expect(build()).toMatch(/Diferencia · Faltante<\/span><strong>-C\$ 350\.00/);
        expect(build({ amounts: { difference: 25, actualEndAmount: 4575 } })).toContain('Diferencia · Sobrante');
        expect(build({ amounts: { difference: 0, actualEndAmount: 4550 } })).toContain('Diferencia · Cuadrado');
    });

    it('omite denominaciones con cantidad 0 e incluye dólares con el tipo de cambio', () => {
        const html = build();
        expect(html).toContain('Billete C$ 1,000');
        expect(html).not.toContain('Billete C$ 500');
        expect(html).not.toContain('Moneda C$ 5');
        expect(html).toContain('Billete US$ 20');
        expect(html).toContain('× 36.50');
    });

    it('incluye ventas por medio de pago, órdenes cobradas, ingresos y egresos', () => {
        const html = build();
        expect(html).toContain('Ventas por medio de pago');
        expect(html).toContain('C$ 1,200.50');
        expect(html).toMatch(/Órdenes cobradas<\/span><span>9/);
        expect(html).toContain('Descuentos aplicados');
        expect(html).not.toContain('Propinas');
        expect(html).toContain('Cobro mesa 4');
        expect(html).toContain('Hielos SA');
        expect(html).toMatch(/Ingresos <span class="count">\(1\)/);
        expect(html).toMatch(/Egresos <span class="count">\(1\)/);
    });

    it('escapa las notas', () => {
        const html = build();
        expect(html).not.toContain('<script>alert(1)</script>');
        expect(html).toContain('&lt;script&gt;');
    });

    it('turno abierto: contado y resultado pendientes, sin diferencia en cero', () => {
        const html = build({
            shift: { endDate: null, status: 'ABIERTO', closedBy: null },
            amounts: { actualEndAmount: null, difference: null },
            counts: { bills: [], coins: [], usdBills: [] },
        });
        expect(html).toContain('Pendiente');
        expect(html).not.toContain('Diferencia ·');
        expect(html).toContain('C$ 4,550.00');
    });

    it('cajero ciego con turno abierto: no imprime esperado ni diferencia', () => {
        const html = build({
            shift: { endDate: null, status: 'ABIERTO', closedBy: null },
            amounts: { expectedEndAmount: undefined, difference: undefined, actualEndAmount: null },
        });
        expect(html).toContain('Oculto (arqueo ciego)');
        expect(html).not.toContain('4,550.00');
        expect(html).not.toContain('Diferencia ·');
    });

    it('muestra el billetaje de apertura solo cuando el turno lo registró', () => {
        const withOpening = buildCashShiftReportHtml({
            shift: baseShift, amounts: baseAmounts, movements: { in: [], out: [] },
            counts: { bills: [], coins: [] }, symbol: 'C$', salesCash: 0,
            openingCount: { bills: [{ denomination: 500, count: 1 }, { denomination: 100, count: 5 }], coins: [{ denomination: 0.5, count: 2 }, { denomination: 5, count: 0 }] },
        });
        expect(withOpening).toContain('Fondo inicial · billetaje');
        expect(withOpening).toContain('Billete C$ 500');
        expect(withOpening).toContain('Moneda C$ 0.50');
        expect(withOpening).toContain('Total fondo inicial');
        expect(withOpening).toContain('C$ 1,001.00');
        const without = buildCashShiftReportHtml({
            shift: baseShift, amounts: baseAmounts, movements: { in: [], out: [] },
            counts: { bills: [], coins: [] }, symbol: 'C$', salesCash: 0, openingCount: null,
        });
        expect(without).not.toContain('Fondo inicial · billetaje');
        expect(without).not.toContain('Total fondo inicial');
    });
});
