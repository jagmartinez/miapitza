import { CashError } from './cash-errors';

/** Denominaciones NIO aceptadas (mismas listas que usa el cierre en web y tablet). */
export const NIO_BILL_DENOMINATIONS: readonly number[] = [1000, 500, 200, 100, 50, 20, 10];
export const NIO_COIN_DENOMINATIONS: readonly number[] = [10, 5, 1, 0.5, 0.25];

/** Tipos de CashCount del billetaje de apertura: el cierre nunca los borra ni los suma. */
export const OPENING_COUNT_TYPES = ['OPEN_BILL', 'OPEN_COIN'] as const;
const OPENING_TYPE_SET: ReadonlySet<string> = new Set(OPENING_COUNT_TYPES);
export const isOpeningCountType = (type: string): boolean => OPENING_TYPE_SET.has(type);

type Row = { denomination: number; count: number };
export type OpeningCountInput = { bills?: Row[]; coins?: Row[] };
export type OpeningCountRow = { type: 'OPEN_BILL' | 'OPEN_COIN'; denomination: number; count: number };
export type OpeningCountView = { bills: Row[]; coins: Row[] };

const invalid = (message: string) => new CashError(message, 400, 'CASH_INVALID_BREAKDOWN');

function normalizeList(raw: unknown, allowed: readonly number[], label: string): Row[] {
    if (raw === undefined || raw === null) return [];
    if (!Array.isArray(raw)) throw invalid(`El billetaje de apertura (${label}) debe ser una lista`);
    const merged = new Map<number, number>();
    for (const entry of raw as unknown[]) {
        const row = entry as { denomination?: unknown; count?: unknown } | null;
        const denomination = Number(row?.denomination);
        const count = row?.count;
        if (!Number.isFinite(denomination) || !allowed.includes(denomination)) {
            throw invalid(`El billetaje de apertura contiene una denominación no válida en ${label}`);
        }
        if (typeof count !== 'number' || !Number.isInteger(count) || count < 0) {
            throw invalid(`El billetaje de apertura requiere cantidades enteras mayores o iguales a cero (${label})`);
        }
        merged.set(denomination, (merged.get(denomination) ?? 0) + count);
    }
    return [...merged.entries()].map(([denomination, count]) => ({ denomination, count }));
}

/**
 * Valida el billetaje de apertura contra el fondo inicial y devuelve las filas a guardar (sin cantidades en cero).
 * Misma forma que el cierre: `{ bills: {denomination,count}[], coins: {denomination,count}[] }`.
 */
export function buildOpeningCountRows(raw: unknown, startAmount: number): OpeningCountRow[] {
    if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) {
        throw invalid('El billetaje de apertura no es válido');
    }
    const input = raw as OpeningCountInput;
    const bills = normalizeList(input.bills, NIO_BILL_DENOMINATIONS, 'billetes');
    const coins = normalizeList(input.coins, NIO_COIN_DENOMINATIONS, 'monedas');
    const cents = (rows: Row[]) => rows.reduce((sum, r) => sum + Math.round(r.denomination * 100) * r.count, 0);
    const totalCents = cents(bills) + cents(coins);
    if (totalCents <= 0) throw invalid('Cuenta el fondo inicial: el billetaje de apertura no puede estar vacío');
    if (totalCents !== Math.round(startAmount * 100)) {
        throw new CashError(
            `El fondo inicial (${startAmount.toFixed(2)}) no coincide con el total del billetaje (${(totalCents / 100).toFixed(2)})`,
            400,
            'CASH_COUNT_MISMATCH'
        );
    }
    return [
        ...bills.map((r) => ({ type: 'OPEN_BILL' as const, ...r })),
        ...coins.map((r) => ({ type: 'OPEN_COIN' as const, ...r }))
    ].filter((r) => r.count > 0);
}

/** Billetaje de apertura de un turno a partir de sus filas CashCount; null si no hay filas OPEN_*. */
export function openingCountFromRows(
    rows: { type: string; denomination: unknown; count: number }[]
): OpeningCountView | null {
    const pick = (type: string) => rows
        .filter((r) => r.type === type)
        .map((r) => ({ denomination: Number(r.denomination), count: r.count }));
    const bills = pick('OPEN_BILL');
    const coins = pick('OPEN_COIN');
    return bills.length === 0 && coins.length === 0 ? null : { bills, coins };
}
