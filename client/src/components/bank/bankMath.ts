import type { MatchedGroup, StatementLine, WorkspaceSummary } from './bankReconciliationApi';

const cents = (n: number) => Math.round(Number(n) * 100);
export const sumMoney = (values: number[]) => values.reduce((s, v) => s + cents(v), 0) / 100;
const round2 = (n: number) => Math.round(n * 100) / 100;

const fingerprint = (l: { date: string; amount: number; reference: string | null; description: string }) =>
    `${l.date}|${cents(l.amount)}|${(l.reference ?? '').trim().toUpperCase()}|${l.description.trim().toUpperCase()}`;

/**
 * Líneas importadas que aún no figuran en un grupo conciliado del período.
 * Se descuenta como multiconjunto: dos líneas idénticas sólo se ocultan si hay
 * dos grupos con esa misma línea.
 */
export function unmatchedLines(lines: StatementLine[], matched: MatchedGroup[]): StatementLine[] {
    const used = new Map<string, number>();
    for (const g of matched) {
        if (!g.bankLine) continue;
        const fp = fingerprint(g.bankLine);
        used.set(fp, (used.get(fp) ?? 0) + 1);
    }
    return lines.filter((l) => {
        const fp = fingerprint(l);
        const n = used.get(fp) ?? 0;
        if (n > 0) { used.set(fp, n - 1); return false; }
        return true;
    });
}

/**
 * Evidencia bancaria de una conciliación manual. Con un estado de cuenta
 * importado hay que elegir su línea: un voucher suelto dejaría la línea real como
 * "solo en banco" y crearía una diferencia sin explicar falsa. Sin importación se
 * usa el voucher (y, si se indican fecha y monto, una línea de registro manual).
 */
export function manualBankEvidence(
    lines: StatementLine[],
    lineId: string | null,
    voucher: { reference: string; date: string; amount: number | null },
    /** Hay un estado de cuenta importado para el período (aunque todas sus líneas ya estén conciliadas). */
    statementImported: boolean = lines.length > 0,
): { bankLine: Omit<StatementLine, 'id'> | null; voucher: string | null; error: string | null } {
    const reference = voucher.reference.trim() || null;
    const line = lineId ? lines.find((l) => l.id === lineId) ?? null : null;
    if (line) return { bankLine: { date: line.date, amount: line.amount, reference: line.reference, description: line.description }, voucher: reference, error: null };
    if (lines.length > 0) return { bankLine: null, voucher: reference, error: 'Elige la línea del estado de cuenta importado que corresponde a estos movimientos.' };
    if (statementImported) {
        return { bankLine: null, voucher: reference, error: 'Todas las líneas del estado de cuenta importado ya están conciliadas. Si el movimiento no figura en él, descarta la importación o importa el estado de cuenta completo.' };
    }
    if (!reference) return { bankLine: null, voucher: null, error: 'Indica la referencia o voucher bancario.' };
    const bankLine = voucher.date && voucher.amount !== null
        ? { date: voucher.date, amount: voucher.amount, reference, description: 'Registro manual' }
        : null;
    return { bankLine, voucher: reference, error: null };
}

/** Línea sugerida para un monto: mismo monto en centavos, o la más cercana. */
export function closestLine(lines: StatementLine[], amount: number): StatementLine | null {
    let best: StatementLine | null = null;
    for (const l of lines) {
        if (!best || Math.abs(cents(l.amount) - cents(amount)) < Math.abs(cents(best.amount) - cents(amount))) best = l;
    }
    return best;
}

/**
 * Igual que computeTotals del servidor. Banco − sistema se explica por partidas en
 * tránsito, conciliadas en otro período, conciliadas de períodos anteriores, solo
 * en banco y diferencias de emparejamiento. "Solo en banco" sólo está detallado
 * con un estado de cuenta importado; sin él es un residuo y no hay "sin explicar".
 */
export function computeTotals(summary: WorkspaceSummary, bankTotal: number | null, bankOnlyLines: StatementLine[], statementImported: boolean, bankBalance: number | null = null) {
    const matchedOtherPeriod = summary.matchedOtherPeriod ?? 0;
    const bankOnly = statementImported
        ? sumMoney(bankOnlyLines.map((l) => l.amount))
        : bankTotal === null ? 0 : round2(bankTotal - summary.matchedBank);
    const difference = bankTotal === null ? null : round2(bankTotal - summary.systemTotal);
    const explained = round2(-summary.inTransit - matchedOtherPeriod + summary.carriedOverMatched + bankOnly + summary.matchDifferences);
    const unexplained = difference === null || !statementImported ? null : round2(difference - explained);
    // Saldo conciliado: saldo banco + en tránsito (período, arrastre y acreditadas después) − solo en banco − comisiones.
    const transitForBalance = round2(summary.inTransit + summary.carriedOverPending + matchedOtherPeriod);
    const adjustedBalance = bankBalance === null || !statementImported ? null : round2(bankBalance + transitForBalance - bankOnly - summary.matchDifferences);
    return { bankOnly, bankOnlyDetailed: statementImported, difference, explained, unexplained, adjustedBalance };
}

export const KIND_LABEL: Record<string, string> = { CARD: 'Tarjeta', BANK_TRANSFER: 'Transferencia', DEPOSIT: 'Depósito de caja' };

export const MONTHS = ['Enero', 'Febrero', 'Marzo', 'Abril', 'Mayo', 'Junio', 'Julio', 'Agosto', 'Septiembre', 'Octubre', 'Noviembre', 'Diciembre'];
