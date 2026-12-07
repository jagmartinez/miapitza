import { describe, expect, it } from 'vitest';
import { buildSeatSplitPlan, cartMergeKey, groupBySeat, seatCountFor, seatKey } from './seatAccounts';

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
