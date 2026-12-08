import { describe, expect, it } from 'vitest';
import { buildSeatSplitPlan, cartMergeKey, groupBySeat, seatCountFor, seatKey, toAddItemPayload, toOrderItemPayload, cartSeatFor } from './seatAccounts';

describe('seatCountFor', () => {
    it('usa la capacidad de la mesa', () => {
        expect(seatCountFor({ id: 1, capacity: 4 })).toBe(4);
        expect(seatCountFor({ id: 1, capacity: 1 })).toBe(1);
    });

    it('en mesas unidas suma las capacidades de los miembros', () => {
        const tables = [{ id: 1, capacity: 4 }, { id: 2, capacity: 3 }];
        expect(seatCountFor({ id: 1, capacity: 4 }, { memberTableIds: [1, 2] }, tables)).toBe(7);
    });

    it('nunca devuelve menos de 1 ni más de 50', () => {
        expect(seatCountFor({ id: 1, capacity: 0 })).toBe(1);
        expect(seatCountFor({ id: 1, capacity: 80 })).toBe(50);
    });
});

describe('cartMergeKey y groupBySeat', () => {
    it('el mismo producto en otra silla no se junta', () => {
        expect(cartMergeKey(5, null)).not.toBe(cartMergeKey(5, 2));
        expect(cartMergeKey(5, 2)).toBe(cartMergeKey(5, 2));
    });

    it('agrupa con la mesa primero y luego las sillas en orden', () => {
        const groups = groupBySeat([{ id: 'a', seat: 3 }, { id: 'b', seat: null }, { id: 'c', seat: 1 }, { id: 'd' }]);
        expect(groups.map((group) => group.seat)).toEqual([null, 1, 3]);
        expect(groups[0].lines.map((line) => line.id)).toEqual(['b', 'd']);
    });
});

describe('seatKey', () => {
    it('distingue la silla por mesa de origen', () => {
        expect(seatKey({ id: 1, quantity: 1, seat: null }, 4)).toBeNull();
        expect(seatKey({ id: 1, quantity: 1, seat: 2 }, 4)).toBe('4:2');
        expect(seatKey({ id: 1, quantity: 1, seat: 2, originTableId: 9 }, 4)).toBe('9:2');
        expect(seatKey({ id: 1, quantity: 1, seat: 2, originTableId: 4 }, 4)).toBe('4:2');
    });
});

describe('buildSeatSplitPlan', () => {
    const numbers = new Map([[4, 'S3'], [9, 'M2']]);

    it('un comensal por silla con productos; lo de la mesa queda sin asignar', () => {
        const plan = buildSeatSplitPlan([
            { id: 10, quantity: 2, seat: 2 },
            { id: 11, quantity: 1, seat: 1 },
            { id: 12, quantity: 1, seat: null },
        ], 4, numbers);
        expect(plan).not.toBeNull();
        expect(plan!.payers.map((payer) => payer.payerName)).toEqual(['Silla 1', 'Silla 2']);
        expect(plan!.owners).toEqual({ 10: [1, 1], 11: [0], 12: [null] });
        expect(plan!.sharedLineIds).toEqual([12]);
    });

    it('la Silla 2 de otra mesa es otro comensal', () => {
        const plan = buildSeatSplitPlan([
            { id: 10, quantity: 1, seat: 2 },
            { id: 11, quantity: 1, seat: 2, originTableId: 9 },
        ], 4, numbers);
        expect(plan!.payers.map((payer) => payer.payerName)).toEqual(['Silla 2', 'M2 · Silla 2']);
        expect(plan!.owners).toEqual({ 10: [0], 11: [1] });
    });

    it('con menos de dos sillas con productos no hay plan', () => {
        expect(buildSeatSplitPlan([{ id: 10, quantity: 2, seat: 1 }, { id: 12, quantity: 1, seat: null }], 4, numbers)).toBeNull();
    });

    it('ignora las líneas anuladas (cantidad 0)', () => {
        const plan = buildSeatSplitPlan([
            { id: 10, quantity: 1, seat: 1 },
            { id: 11, quantity: 1, seat: 2 },
            { id: 13, quantity: 0, seat: 3 },
        ], 4, numbers);
        expect(plan!.payers).toHaveLength(2);
        expect(plan!.owners[13]).toBeUndefined();
    });
});

describe('payload de líneas con silla', () => {
    const line = { menuItemId: 7, quantity: 2, price: 120, notes: '', modifiers: [{ id: 3 }] };

    it('al crear la orden envía la silla (también en la cola sin conexión, que reenvía el mismo cuerpo)', () => {
        expect(toOrderItemPayload({ ...line, seat: 2 })).toEqual({ menuItemId: 7, quantity: 2, price: 120, notes: '', modifierIds: [3], seat: 2 });
    });

    it('sin silla no agrega el campo', () => {
        expect(toOrderItemPayload({ ...line, seat: null })).not.toHaveProperty('seat');
    });

    it('al agregar a una orden abierta envía la silla sin precio', () => {
        expect(toAddItemPayload({ ...line, seat: 3 })).toEqual({ menuItemId: 7, quantity: 2, notes: '', modifierIds: [3], seat: 3 });
        expect(toAddItemPayload({ ...line })).not.toHaveProperty('seat');
    });
});

describe('Carrito por silla', () => {
    it('OrderCart agrupa por Mesa y Silla N y ofrece cambiar la silla', async () => {
        const fs = await import('node:fs');
        const path = await import('node:path');
        const source = fs.readFileSync(path.resolve(__dirname, '../components/OrderCart.tsx'), 'utf8');
        expect(source).toContain('groupBySeat(cart)');
        expect(source).toContain("seatLabel(group.seat) ?? 'Mesa'");
        expect(source).toContain('Cambiar silla de ');
        const pos = fs.readFileSync(path.resolve(__dirname, '../pages/POS.tsx'), 'utf8');
        expect(pos).toContain('cartMergeKey(');
        expect(pos).toContain('toOrderItemPayload(');
        expect(pos).toContain('toAddItemPayload(');
        expect(pos).toContain('<SeatSelector');
        // La tarjeta de producto está memoizada sin comparar onClick: la silla debe leerse de un ref.
        expect(pos).toContain('const seat = activeSeatRef.current;');
    });
});

describe('cartSeatFor', () => {
    it('solo conserva la silla con cuentas por silla activas y dentro de las sillas de la mesa', () => {
        expect(cartSeatFor(2, true, 4)).toBe(2);
        expect(cartSeatFor(2, false, 4)).toBeNull();
        expect(cartSeatFor(6, true, 4)).toBeNull();
        expect(cartSeatFor(null, true, 4)).toBeNull();
    });
});

describe('buildSeatSplitPlan nombres únicos', () => {
    it('si dos mesas de origen tienen el mismo número, los comensales no chocan', () => {
        const plan = buildSeatSplitPlan([
            { id: 1, quantity: 1, seat: 2, originTableId: 9 },
            { id: 2, quantity: 1, seat: 2, originTableId: 10 },
        ], 4, new Map([[9, 'M2'], [10, 'm2']]));
        const names = plan!.payers.map((payer) => payer.payerName.toLowerCase());
        expect(new Set(names).size).toBe(2);
    });
});
