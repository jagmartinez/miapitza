import { seatLabel } from './seatLabel';

/** Destino de un producto en cuentas por silla: null = la mesa (compartido), N = silla N. */
export type SeatTarget = number | null;

export interface SeatLine {
    id: number;
    quantity: number;
    seat?: number | null;
    originTableId?: number | null;
}

export const MAX_SEATS = 50;

/** Sillas de una mesa: su capacidad, o la suma de las mesas del grupo si está unida. Entre 1 y 50. */
export function seatCountFor(
    table: { id: number; capacity: number },
    group?: { memberTableIds: number[] } | null,
    tables?: Array<{ id: number; capacity: number }>,
): number {
    let total = Number(table.capacity) || 0;
    if (group && group.memberTableIds.length > 1 && tables) {
        total = group.memberTableIds.reduce((sum, id) => sum + (Number(tables.find((t) => Number(t.id) === Number(id))?.capacity) || 0), 0);
    }
    return Math.min(MAX_SEATS, Math.max(1, Math.trunc(total)));
}

/** Clave con la que el carrito junta líneas iguales: mismo producto y mismo destino. */
export function cartMergeKey(menuItemId: number, seat: SeatTarget): string {
    return `${menuItemId}|${seat ?? 'mesa'}`;
}

/** Agrupa por destino: la mesa primero y luego las sillas en orden ascendente. */
export function groupBySeat<T extends { seat?: number | null }>(lines: T[]): Array<{ seat: SeatTarget; lines: T[] }> {
    const groups = new Map<SeatTarget, T[]>();
    for (const line of lines) {
        const seat = line.seat ?? null;
        const list = groups.get(seat) ?? [];
        list.push(line);
        groups.set(seat, list);
    }
    return Array.from(groups, ([seat, groupLines]) => ({ seat, lines: groupLines }))
        .sort((a, b) => (a.seat ?? 0) - (b.seat ?? 0));
}

/** Identidad de la persona que paga una línea: mesa de origen + silla. null si es de la mesa. */
export function seatKey(line: SeatLine, currentTableId: number): string | null {
    if (line.seat === null || line.seat === undefined) return null;
    return `${line.originTableId ?? currentTableId}:${line.seat}`;
}

/**
 * Propuesta de "Cada silla paga lo suyo" para la división por productos: un comensal por silla con productos y
 * cada unidad asignada a su silla. Las líneas de la mesa quedan sin asignar para que el cajero decida.
 * null si menos de dos sillas tienen productos (la división exige al menos dos comensales).
 */
export function buildSeatSplitPlan(
    lines: SeatLine[],
    currentTableId: number,
    tableNumberById: Map<number, string>,
): { payers: Array<{ payerName: string; key: string }>; owners: Record<number, Array<number | null>>; sharedLineIds: number[] } | null {
    const live = lines.filter((line) => line.quantity > 0);
    const seats = new Map<string, { tableId: number; seat: number }>();
    for (const line of live) {
        const key = seatKey(line, currentTableId);
        if (key) seats.set(key, { tableId: line.originTableId ?? currentTableId, seat: line.seat as number });
    }
    if (seats.size < 2) return null;
    const ordered = Array.from(seats, ([key, value]) => ({ key, ...value })).sort((a, b) => {
        const aOwn = a.tableId === currentTableId ? 0 : 1;
        const bOwn = b.tableId === currentTableId ? 0 : 1;
        return aOwn - bOwn || a.tableId - b.tableId || a.seat - b.seat;
    });
    // La división exige nombres únicos (sin distinguir mayúsculas): si dos mesas comparten número, se agrega su id.
    const used = new Set<string>();
    const payers = ordered.map((entry) => {
        let payerName = seatLabel(entry.seat, entry.tableId === currentTableId ? null : tableNumberById.get(entry.tableId) ?? `Mesa ${entry.tableId}`) as string;
        if (used.has(payerName.trim().toLowerCase())) payerName = `${payerName} (#${entry.tableId})`;
        used.add(payerName.trim().toLowerCase());
        return { key: entry.key, payerName };
    });
    const indexByKey = new Map(payers.map((payer, index) => [payer.key, index]));
    const owners: Record<number, Array<number | null>> = {};
    const sharedLineIds: number[] = [];
    for (const line of live) {
        const key = seatKey(line, currentTableId);
        const owner = key ? indexByKey.get(key) ?? null : null;
        owners[line.id] = Array<number | null>(line.quantity).fill(owner);
        if (!key) sharedLineIds.push(line.id);
    }
    return { payers, owners, sharedLineIds };
}

interface CartPayloadLine {
    menuItemId: number;
    quantity: number;
    price: number;
    notes?: string;
    modifiers: Array<{ id: number }>;
    seat?: SeatTarget;
}

/** Línea para crear la orden (`items[]`). La silla solo viaja si la línea es de una silla. */
export function toOrderItemPayload(line: CartPayloadLine) {
    return {
        menuItemId: line.menuItemId,
        quantity: line.quantity,
        price: line.price,
        notes: line.notes || '',
        modifierIds: line.modifiers.map((mod) => mod.id),
        ...(line.seat != null ? { seat: line.seat } : {}),
    };
}

/** Línea para agregar a una orden abierta: el servidor pone el precio. */
export function toAddItemPayload(line: CartPayloadLine) {
    return {
        menuItemId: line.menuItemId,
        quantity: line.quantity,
        notes: line.notes || '',
        modifierIds: line.modifiers.map((mod) => mod.id),
        ...(line.seat != null ? { seat: line.seat } : {}),
    };
}

/** Silla que una línea del carrito puede llevar: ninguna si no hay cuentas por silla o si la mesa ya no tiene esa silla. */
export function cartSeatFor(seat: SeatTarget | undefined, seatMode: boolean, seatCount: number): SeatTarget {
    return seatMode && seat != null && seat >= 1 && seat <= seatCount ? seat : null;
}
