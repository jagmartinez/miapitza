import { describe, expect, it } from 'vitest';
import { buildCashShiftReportHtml } from '../../pages/cashShiftReport';
import { cashReportTicket, type CashShiftReportInput } from './cashReport';
import type { EscPosConfig } from './index';

const cfg: EscPosConfig = { codePage: 'CP850', codePageIndex: 2 };

function text(bytes: Uint8Array): { lines: string[]; all: string } {
    const lines: string[] = [];
    let cur = '';
    for (let i = 0; i < bytes.length; i++) {
        const b = bytes[i];
        if (b === 0x1b) i += bytes[i + 1] === 0x40 ? 1 : 2;
        else if (b === 0x1d) i += bytes[i + 1] === 0x56 ? 3 : 2;
        else if (b === 0x0a) { lines.push(cur); cur = ''; } else cur += b < 0x80 ? String.fromCharCode(b) : '?';
    }
    return { lines, all: lines.join('\n') };
}

const input: CashShiftReportInput = {
    shift: { id: 77, cashRegister: 'Caja 1', user: 'Marta Pérez', startDate: '2026-12-08T14:00:00Z', endDate: '2026-12-08T22:30:00Z' },
    amounts: { startAmount: 100, totalSalesCash: 1234.5, otherIncome: 20, otherOutflows: 35.25, expectedEndAmount: 1319.25, actualEndAmount: 1300, difference: -19.25 },
    movements: {
        in: [{ id: 1, type: 'IN', amount: 20, description: 'Fondo extra', createdAt: '2026-12-08T15:00:00Z', category: 'MANUAL_INCOME', reference: 'R-9' }],
        out: [{ id: 2, type: 'OUT', amount: 35.25, description: 'Hielo', createdAt: '2026-12-08T16:00:00Z', category: 'MANUAL_OUTFLOW', supplier: { name: 'Hielera SA' }, documentNumber: 'F-12' }],
    },
    counts: { bills: [{ denomination: 100, count: 12 }, { denomination: 20, count: 5 }], coins: [{ denomination: 0.5, count: 4 }] },
    symbol: 'C$',
    salesCash: 0,
} as unknown as CashShiftReportInput;

describe('cashReportTicket', () => {
    const { all, lines } = text(cashReportTicket(input, cfg));

    it('lleva los totales del HTML', () => {
        const html = buildCashShiftReportHtml(input);
        expect(html).toContain('Turno #77');
        for (const v of ['100.00', '1,234.50', '20.00', '35.25', '1,319.25', '1,300.00', '19.25']) expect(all).toContain(v);
        expect(all).toContain('Turno #77');
        expect(all).toContain('Caja 1');
        expect(all).toContain('Marta P');
    });

    it('lleva el billetaje con conteos y subtotales', () => {
        expect(all).toMatch(/12 x C\$ 100\s+C\$ 1,200\.00/);
        expect(all).toMatch(/5 x C\$ 20\s+C\$ 100\.00/);
        expect(all).toMatch(/4 x C\$ 0\.50\s+C\$ 2\.00/);
        expect(all).toContain('TOTAL EFECTIVO');
    });

    it('lleva los movimientos y las firmas', () => {
        expect(all).toContain('INGRESO');
        expect(all).toContain('EGRESO');
        expect(all).toContain('Fondo extra');
        expect(all).toContain('Hielera SA');
        expect(all).toContain('F-12');
        expect(all).toContain('Firma del Cajero');
        expect(all).toContain('Firma del Supervisor');
    });

    it('ninguna línea pasa de 48 columnas y termina con corte', () => {
        expect(lines.every((l) => l.length <= 48)).toBe(true);
        const b = cashReportTicket(input, cfg);
        expect([...b.slice(-4)]).toEqual([0x1d, 0x56, 0x42, 0x00]);
    });

    it('oculta esperado y diferencia si el servidor no los envía', () => {
        const hidden = { ...input, amounts: { ...input.amounts, expectedEndAmount: undefined } } as unknown as CashShiftReportInput;
        const t = text(cashReportTicket(hidden, cfg)).all;
        expect(t).toContain('Oculto hasta cerrar');
        expect(t).not.toContain('Diferencia');
    });

    it('sin movimientos lo dice', () => {
        const empty = { ...input, movements: { in: [], out: [] } } as unknown as CashShiftReportInput;
        expect(text(cashReportTicket(empty, cfg)).all).toContain('No se registraron movimientos adicionales');
    });
    it('lleva el encabezado, las ventas por medio de pago y los dólares del reporte de producción', () => {
        const full = {
            ...input,
            header: { companyName: 'Mia Pitza SA', ruc: 'J0310000000001', branchName: 'Centro', branchAddress: 'Av. Central', branchPhone: '2222-0000' },
            salesByMethod: { cash: 1234.5, card: 300, transfer: 50, paymentCount: 42 },
            discounts: 15,
            tips: 0,
            counts: { ...(input.counts as object), usdBills: [{ denomination: 20, count: 2 }, { denomination: 5, count: 0 }] },
        } as unknown as CashShiftReportInput;
        const { all, lines } = text(cashReportTicket(full, cfg));
        expect(all).toContain('Mia Pitza SA');
        expect(all).toContain('RUC J0310000000001');
        expect(all).toContain('Centro - Av. Central - Tel. 2222-0000');
        expect(all).toContain('VENTAS POR MEDIO DE PAGO');
        expect(all).toMatch(/Tarjeta\s+C\$ 300\.00/);
        expect(all).toMatch(/Total vendido\s+C\$ 1,584\.50/);
        expect(all).toMatch(/.rdenes cobradas\s+42/);
        expect(all).toMatch(/Descuentos aplicados\s+C\$ 15\.00/);
        expect(all).not.toContain('Propinas');
        expect(all).toMatch(/2 x US\$ 20\s+US\$ 40\.00/);
        expect(lines.every((l) => l.length <= 48)).toBe(true);
    });
});

describe('cashReportTicket: resumen de ventas y billetaje completo', () => {
    const LONG = 'Pizza Especial De La Casa Con Extra Queso Y Muchos Ingredientes Importados';
    const withSales = {
        ...input,
        salesByMethod: { cash: 1234.5, card: 300, transfer: 50, paymentCount: 42 },
        totals: { ordersPaid: 40, invoices: 12, averageTicket: 39.61, voids: { count: 3, amount: 450 } },
        byWaiter: [
            { userId: 1, name: 'Maria Fernanda Del Socorro Gutierrez Altamirano', cash: 900000.5, card: 300, transfer: 50, total: 900350.5 },
            { userId: 2, name: 'Juan', cash: 300, card: 0, transfer: 0, total: 300 },
        ],
        cashOther: 34,
        byCategory: [{ name: 'Pizzas', quantity: 30, amount: 123456.78 }],
        byProduct: [{ name: LONG, quantity: 999, amount: 123456.78 }, { name: 'Gaseosa', quantity: 5, amount: 100 }],
    } as unknown as CashShiftReportInput;
    const labels = ['\nTOTALES', 'POR MESERO', 'POR CATEGOR', 'POR PRODUCTO', 'Montos antes de descuento e IVA', 'BILLETAJE'];

    it('imprime las secciones en orden despues de ventas y antes del billetaje', () => {
        const { all } = text(cashReportTicket(withSales, cfg));
        const pos = ['VENTAS POR MEDIO DE PAGO', ...labels].map((l) => all.indexOf(l));
        pos.forEach((p) => expect(p).toBeGreaterThan(-1));
        for (let i = 1; i < pos.length; i++) expect(pos[i]).toBeGreaterThan(pos[i - 1]);
        expect(all).toMatch(/.rdenes cobradas\s+40/);
        expect(all).toMatch(/Facturas\s+12/);
        expect(all).toMatch(/Ticket promedio\s+C\$ 39\.61/);
        expect(all).toMatch(/Anulaciones\s+3 \(C\$ 450\.00\)/);
        expect(all).toMatch(/Otros movimientos de efectivo\s+C\$ 34\.00/);
        expect(all).toContain('Gaseosa');
    });

    it('no imprime Otros movimientos si cashOther es 0 ni Cobros', () => {
        const { all } = text(cashReportTicket({ ...withSales, cashOther: 0 } as unknown as CashShiftReportInput, cfg));
        expect(all).not.toContain('Otros movimientos');
        expect(all).not.toMatch(/Cobros/);
    });

    it('con desglose imprime las 18 denominaciones, incluso en cero', () => {
        const { lines } = text(cashReportTicket(withSales, cfg));
        const rows = lines.filter((l) => /^\d+ x /.test(l));
        expect(rows.length).toBe(18);
        expect(rows.some((l) => /^0 x .*0\.00$/.test(l))).toBe(true);
        expect(lines.some((l) => /12 x C\$ 100\s+C\$ 1,200\.00/.test(l))).toBe(true);
    });

    it('sin desglose no hay filas de denominacion', () => {
        const none = { ...withSales, counts: { bills: [], coins: [], usdBills: [] } } as unknown as CashShiftReportInput;
        const { lines } = text(cashReportTicket(none, cfg));
        expect(lines.filter((l) => /^\d+ x /.test(l)).length).toBe(0);
        expect(lines.join('\n')).toContain('TOTAL EFECTIVO');
    });

    it('todo cabe a 32, 42 y 48 columnas', () => {
        for (const width of [32, 42, 48]) {
            const c = { ...cfg, columns: width } as EscPosConfig;
            const { lines } = text(cashReportTicket(withSales, c));
            expect(Math.max(...lines.map((l) => l.length))).toBeLessThanOrEqual(width);
            expect(lines.join('\n')).toContain('Gaseosa');
        }
    });

    it('con un reporte sin los campos nuevos no salen las secciones', () => {
        const { all } = text(cashReportTicket(input, cfg));
        expect(all).not.toMatch(/^TOTALES$/m);
        for (const l of ['POR MESERO', 'POR PRODUCTO', 'Montos antes']) expect(all).not.toContain(l);
    });

    it('no corta etiquetas largas a 32, 42 ni 48 columnas', () => {
        for (const width of [32, 42, 48]) {
            const c = { ...cfg, columns: width } as EscPosConfig;
            const { lines } = text(cashReportTicket(withSales, c));
            const flat = lines.join('\n').replace(/\s+/g, ' ');
            expect(flat).toContain('Maria Fernanda Del Socorro Gutierrez Altamirano');
            expect(flat).toContain('Otros movimientos de efectivo C$ 34.00');
            expect(flat).toContain(LONG);
            expect(Math.max(...lines.map((l) => l.length))).toBeLessThanOrEqual(width);
        }
    });

    it('no imprime encabezados vacios con arreglos vacios', () => {
        const empty = { ...withSales, byWaiter: [], byCategory: [], byProduct: [], cashOther: 0 } as unknown as CashShiftReportInput;
        const { all } = text(cashReportTicket(empty, cfg));
        for (const l of ['POR MESERO', 'POR PRODUCTO', 'Montos antes']) expect(all).not.toContain(l);
    });

    it('las filas de billetaje llevan C$ y el orden correcto', () => {
        const { all } = text(cashReportTicket(withSales, cfg));
        expect(all.indexOf('x C$ 1000 ')).toBeGreaterThan(-1);
        expect(all.indexOf('x C$ 0.25 ')).toBeGreaterThan(all.indexOf('x C$ 1000 '));
        expect(all.indexOf('x US$ 100 ')).toBeGreaterThan(all.indexOf('x C$ 0.25 '));
    });

    it('imprime el billetaje de apertura solo si el turno lo tiene', () => {
        const withOpening = { ...input, openingCount: { bills: [{ denomination: 500, count: 1 }, { denomination: 100, count: 5 }], coins: [{ denomination: 0.5, count: 2 }] } } as unknown as CashShiftReportInput;
        const t = text(cashReportTicket(withOpening, cfg));
        expect(t.all).toContain('FONDO INICIAL - BILLETAJE');
        expect(t.all).toMatch(/1 x C\$ 500\s+C\$ 500\.00/);
        expect(t.all).toMatch(/5 x C\$ 100\s+C\$ 500\.00/);
        expect(t.all).toMatch(/2 x C\$ 0\.50\s+C\$ 1\.00/);
        expect(t.all).toMatch(/TOTAL FONDO INICIAL\s+C\$ 1,001\.00/);
        expect(t.lines.every((l) => l.length <= 48)).toBe(true);
        expect(text(cashReportTicket(input, cfg)).all).not.toContain('FONDO INICIAL');
        const nul = { ...input, openingCount: null } as unknown as CashShiftReportInput;
        expect(text(cashReportTicket(nul, cfg)).all).not.toContain('FONDO INICIAL');
    });
});
