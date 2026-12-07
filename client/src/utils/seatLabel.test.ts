import { describe, expect, it } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import { seatLabel } from './seatLabel';

const read = (rel: string) => fs.readFileSync(path.resolve(__dirname, rel), 'utf8').replace(/\r\n/g, '\n');

describe('seatLabel', () => {
    it('sin silla no muestra nada (la línea es de la mesa)', () => {
        expect(seatLabel(null)).toBeNull();
        expect(seatLabel(undefined)).toBeNull();
    });

    it('muestra la silla y, si viene de otra mesa, su mesa de origen', () => {
        expect(seatLabel(2)).toBe('Silla 2');
        expect(seatLabel(2, null)).toBe('Silla 2');
        expect(seatLabel(2, 'M2')).toBe('M2 · Silla 2');
    });
});

describe('Silla en cocina', () => {
    it('el KDS antepone la silla al detalle de cada línea', () => {
        const kitchen = read('../pages/Kitchen.tsx');
        expect(kitchen).toContain("[seatLabel(item.seat), modifiers, item.notes].filter(Boolean).join(' · ')");
        expect(kitchen).toContain('seatLabel(item.seat)');
    });

    it('la comanda impresa muestra la silla de la línea', () => {
        const modal = read('../components/TicketPrintModal.tsx');
        expect(modal).toContain('seat?: number | null;');
        expect(modal).toContain('seatLabel(item.seat)');
    });
});

describe('Cambiar silla de productos enviados', () => {
    it('el panel de mesa ofrece "Cambiar silla" solo con cuentas por silla', () => {
        const panel = read('../components/TableDetailPanel.tsx');
        expect(panel).toContain('seatMode && onChangeLineSeat && !voided && Number(item.quantity) > 0');
        expect(panel).toContain("const seatLocked = Boolean(order.invoiceNumber) || order.financialStatus !== 'UNPAID';");
        expect(panel).toContain('disabled={item.seat === seat}');
        expect(panel).toContain('aria-label={`Cambiar silla de ${item.menuItem?.name');
        const tables = read('../pages/Tables.tsx');
        expect(tables).toContain('ordersAPI.setItemsSeat(order.id, itemIds, seat)');
        expect(tables).toContain('tableNumberById={tableNumberById}');
        expect(read('../services/api.ts')).toContain("api.patch(`/orders/${orderId}/items/seat`, { itemIds, seat })");
    });
});
