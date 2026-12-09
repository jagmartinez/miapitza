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
        for (const v of ['100.00', '1234.50', '20.00', '35.25', '1319.25', '1300.00', '19.25']) expect(all).toContain(v);
        expect(all).toContain('Turno #77');
        expect(all).toContain('Caja 1');
        expect(all).toContain('Marta P');
    });

    it('lleva el billetaje con conteos y subtotales', () => {
        expect(all).toMatch(/Billete C\$ 100\s+12\s+C\$ 1200\.00/);
        expect(all).toMatch(/Billete C\$ 20\s+5\s+C\$ 100\.00/);
        expect(all).toMatch(/Moneda C\$ 0\.50\s+4\s+C\$ 2\.00/);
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
});
