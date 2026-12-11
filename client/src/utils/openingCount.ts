import { CASH_DENOMINATIONS } from './cashDenominations';

export interface OpeningCountRow {
    denomination: number;
    count: number;
}

export interface OpeningCount {
    bills: OpeningCountRow[];
    coins: OpeningCountRow[];
}

export type DenominationCounts = Record<number, number>;

const toCents = (value: number) => Math.round(value * 100);

/** Total en córdobas (redondeado a centavos) de los conteos por denominación. */
export function openingCountTotal(bills: DenominationCounts, coins: DenominationCounts): number {
    const cents = (counts: DenominationCounts, dens: readonly number[]) =>
        dens.reduce((sum, den) => sum + toCents(den) * Math.max(0, Math.floor(Number(counts[den]) || 0)), 0);
    return (cents(bills, CASH_DENOMINATIONS.bills) + cents(coins, CASH_DENOMINATIONS.coins)) / 100;
}

/** Cuerpo `openingCount` del POST /cash-shifts/open: solo denominaciones con cantidad > 0. */
export function buildOpeningCount(bills: DenominationCounts, coins: DenominationCounts): OpeningCount {
    const rows = (counts: DenominationCounts, dens: readonly number[]): OpeningCountRow[] =>
        dens
            .map((denomination) => ({ denomination, count: Math.max(0, Math.floor(Number(counts[denomination]) || 0)) }))
            .filter((row) => row.count > 0);
    return { bills: rows(bills, CASH_DENOMINATIONS.bills), coins: rows(coins, CASH_DENOMINATIONS.coins) };
}

/** Mensaje en español para los errores del billetaje de apertura; null si el error es otro. */
export function openingCountErrorMessage(code: unknown, serverMessage?: string): string | null {
    if (code === 'CASH_COUNT_MISMATCH') {
        return serverMessage || 'El fondo inicial no coincide con el total del billetaje. Revisa las cantidades.';
    }
    if (code === 'CASH_INVALID_BREAKDOWN') {
        return serverMessage || 'El billetaje de apertura no es válido. Cuenta el fondo inicial con billetes y monedas de córdobas.';
    }
    return null;
}
