import { act, renderHook, waitFor } from '@testing-library/react';
import { MobileDB } from '../../../data/cache';
import { createDrafts } from '../../../data/drafts';
import { lineKey, toOrderLine, useOrderDraft, type DraftApi } from './useOrderDraft';
import { normalizeServerLines, type Product } from './orderModel';
import { clearSeatAccountsCache, parseSeatAccounts, tableSeatCount, useSeatAccounts } from './seats';

let n = 0;
const pizza: Product = { id: 1, name: 'Pizza', price: 100, categoryId: 1, modifierGroups: 0 };

function makeApi() {
    return {
        addItem: vi.fn().mockResolvedValue({ id: 1 }),
        sendToKitchen: vi.fn().mockResolvedValue({ kitchenBatchSent: true }),
        createOrder: vi.fn().mockResolvedValue({ id: 900 }),
    } as unknown as DraftApi & { addItem: ReturnType<typeof vi.fn>; createOrder: ReturnType<typeof vi.fn> };
}

function setup(orderId: number | null = 55, db = new MobileDB(`seat-${++n}-${Date.now()}`)) {
    const drafts = createDrafts(db);
    const api = makeApi();
    const hook = renderHook(() => useOrderDraft({ drafts, api, ownerKey: '1:7', tableId: 3, orderId }));
    return { api, db, ...hook };
}

describe('Silla en el borrador', () => {
    it('el mismo producto en otra silla es otra línea; en la misma silla se suma', async () => {
        const { result } = setup();
        await waitFor(() => expect(result.current.loaded).toBe(true));
        act(() => result.current.add(pizza, { seat: 1 }));
        act(() => result.current.add(pizza, { seat: 1 }));
        act(() => result.current.add(pizza, { seat: 2 }));
        act(() => result.current.add(pizza));
        expect(result.current.lines.map((l) => [l.seat, l.quantity])).toEqual([[1, 2], [2, 1], [null, 1]]);
    });

    it('sin silla la clave no cambia (borradores guardados antes siguen igual)', () => {
        expect(lineKey(1, [], '')).toBe('1||');
        expect(lineKey(1, [], '', null)).toBe('1||');
        expect(lineKey(1, [], '', 2)).not.toBe('1||');
    });

    it('cambiar la silla mueve la línea y la junta con su gemela', async () => {
        const { result } = setup();
        await waitFor(() => expect(result.current.loaded).toBe(true));
        act(() => result.current.add(pizza, { seat: 1 }));
        act(() => result.current.add(pizza, { seat: 2 }));
        const first = result.current.lines[0].key;
        act(() => result.current.setSeat(first, 2));
        expect(result.current.lines.map((l) => [l.seat, l.quantity])).toEqual([[2, 2]]);
        act(() => result.current.setSeat(result.current.lines[0].key, null));
        expect(result.current.lines.map((l) => [l.seat, l.quantity])).toEqual([[null, 2]]);
    });

    it('la silla se guarda en el equipo', async () => {
        const db = new MobileDB(`seat-keep-${++n}-${Date.now()}`);
        const a = setup(55, db);
        await waitFor(() => expect(a.result.current.loaded).toBe(true));
        act(() => a.result.current.add(pizza, { seat: 3 }));
        await new Promise((r) => setTimeout(r, 30));
        a.unmount();
        const b = setup(55, db);
        await waitFor(() => expect(b.result.current.lines).toHaveLength(1));
        expect(b.result.current.lines[0].seat).toBe(3);
    });

    it('envía la silla al agregar a una orden y al crearla; sin silla no manda el campo', async () => {
        expect(toOrderLine({ key: 'k', uid: 'u', menuItemId: 1, name: 'P', unitPrice: 1, quantity: 2, notes: '', modifierIds: [], modifierNames: [], seat: 2 })).toEqual({ menuItemId: 1, quantity: 2, seat: 2 });
        expect(toOrderLine({ key: 'k', uid: 'u', menuItemId: 1, name: 'P', unitPrice: 1, quantity: 2, notes: '', modifierIds: [], modifierNames: [], seat: null })).not.toHaveProperty('seat');

        const open = setup(55);
        await waitFor(() => expect(open.result.current.loaded).toBe(true));
        act(() => open.result.current.add(pizza, { seat: 2 }));
        await act(async () => void (await open.result.current.send()));
        expect(open.api.addItem.mock.calls[0][1]).toEqual({ menuItemId: 1, quantity: 1, seat: 2 });

        const fresh = setup(null);
        await waitFor(() => expect(fresh.result.current.loaded).toBe(true));
        act(() => fresh.result.current.add(pizza, { seat: 4 }));
        await act(async () => void (await fresh.result.current.send()));
        expect(fresh.api.createOrder.mock.calls[0][0].items).toEqual([{ menuItemId: 1, quantity: 1, seat: 4 }]);
    });
});

describe('Silla en las líneas del servidor', () => {
    it('lee la silla y la mesa de origen', () => {
        const lines = normalizeServerLines({ items: [
            { id: 1, menuItemId: 1, quantity: 1, price: '10', seat: 2, originTableId: 9 },
            { id: 2, menuItemId: 1, quantity: 1, price: '10' },
        ] });
        expect(lines.map((l) => [l.seat, l.originTableId])).toEqual([[2, 9], [null, null]]);
    });
});

describe('Ajuste y sillas de la mesa', () => {
    it('lee "Cuentas por silla" del ajuste resuelto; apagado si falta', () => {
        expect(parseSeatAccounts({ values: { 'tables.seatAccounts': { value: 'true' } } })).toBe(true);
        expect(parseSeatAccounts({ values: { 'tables.seatAccounts': { value: 'false' } } })).toBe(false);
        expect(parseSeatAccounts(null)).toBe(false);
    });

    it('cuenta las sillas con la capacidad de la mesa o de las mesas unidas', () => {
        const plan = { tables: [
            { id: 3, capacity: 4, activeTableGroup: null },
            { id: 4, capacity: 2, activeTableGroup: { id: 1, primaryTableId: 4, memberTableIds: [4, 5] } },
            { id: 5, capacity: 3, activeTableGroup: { id: 1, primaryTableId: 4, memberTableIds: [4, 5] } },
        ] };
        expect(tableSeatCount(plan, 3)).toBe(4);
        expect(tableSeatCount(plan, 4)).toBe(5);
        expect(tableSeatCount(plan, 99)).toBe(0);
        expect(tableSeatCount(null, 3)).toBe(0);
    });
});

describe('Ajuste sin conexión', () => {
    it('sin conexión se queda con el último valor leído', async () => {
        clearSeatAccountsCache();
        const now = Date.now();
        const spy = vi.spyOn(Date, 'now').mockReturnValue(now);
        const ok = vi.fn().mockResolvedValue({ values: { 'tables.seatAccounts': { value: 'true' } } });
        const first = renderHook(() => useSeatAccounts(ok, 1));
        await waitFor(() => expect(first.result.current).toBe(true));
        first.unmount();
        spy.mockReturnValue(now + 120_000); // the cached value is stale now
        const down = vi.fn().mockRejectedValue(new Error('Network Error'));
        const second = renderHook(() => useSeatAccounts(down, 1));
        await waitFor(() => expect(down).toHaveBeenCalled());
        await new Promise((r) => setTimeout(r, 10));
        expect(second.result.current).toBe(true);
        const never = renderHook(() => useSeatAccounts(down, 2));
        await new Promise((r) => setTimeout(r, 10));
        expect(never.result.current).toBe(false);
    });
});

describe('Ajuste guardado en el equipo', () => {
    it('tras reiniciar la app sin conexión recuerda el último valor', async () => {
        clearSeatAccountsCache();
        localStorage.clear();
        const ok = vi.fn().mockResolvedValue({ values: { 'tables.seatAccounts': { value: 'true' } } });
        const first = renderHook(() => useSeatAccounts(ok, 3));
        await waitFor(() => expect(first.result.current).toBe(true));
        first.unmount();
        clearSeatAccountsCache(); // the app was killed: memory is gone, the device keeps it
        const down = vi.fn().mockRejectedValue(new Error('Network Error'));
        const second = renderHook(() => useSeatAccounts(down, 3));
        expect(second.result.current).toBe(true);
        await waitFor(() => expect(down).toHaveBeenCalled());
        await new Promise((r) => setTimeout(r, 10));
        expect(second.result.current).toBe(true);
    });

    it('si la sucursal llega después (pantalla de cobro) usa ya el valor guardado mientras lee el ajuste', () => {
        clearSeatAccountsCache();
        localStorage.setItem('mp.seatAccounts.4', 'true');
        const pending = vi.fn(() => new Promise<unknown>(() => undefined)); // slow or hung request
        const hook = renderHook(({ branch }: { branch: number | null }) => useSeatAccounts(pending, branch), { initialProps: { branch: null as number | null } });
        expect(hook.result.current).toBe(false);
        hook.rerender({ branch: 4 });
        expect(hook.result.current).toBe(true);
        localStorage.clear();
    });
});
