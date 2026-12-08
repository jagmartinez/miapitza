import { describe, expect, it } from 'vitest';
import { closestLine, computeTotals, manualBankEvidence, sumMoney, unmatchedLines } from './bankMath';
import type { MatchedGroup, StatementLine, WorkspaceSummary } from './bankReconciliationApi';

const line = (id: string, amount: number, reference: string | null = null): StatementLine => ({ id, date: '2026-11-05', amount, reference, description: 'Dep' });
const group = (l: StatementLine): MatchedGroup => ({
    group: l.id, mode: 'MANUAL', bankLine: { date: l.date, amount: l.amount, reference: l.reference, description: l.description }, voucher: null, note: null,
    matchedAt: '', matchedBy: null, systemAmount: l.amount, bankAmount: l.amount, difference: 0, items: [],
});

describe('bankMath', () => {
    it('sums money in cents', () => {
        expect(sumMoney([0.1, 0.2])).toBe(0.3);
    });

    it('hides imported lines already matched, as a multiset', () => {
        const a = line('L1', 100);
        const b = line('L2', 100);
        const c = line('L3', 50, 'X');
        expect(unmatchedLines([a, b, c], [group(a)]).map((l) => l.id)).toEqual(['L2', 'L3']);
        expect(unmatchedLines([a, b, c], [group(a), group(b), group(c)])).toEqual([]);
    });

    it('decomposes bank − system difference', () => {
        const s = {
            systemTotal: 1000, matchedSystem: 700, matchedBank: 690, matchDifferences: -10, inTransit: 350, carriedOverMatched: 50,
        } as WorkspaceSummary;
        // Importado: solo-banco = líneas sin conciliar; el resto queda sin explicar.
        expect(computeTotals(s, 720, [line('L1', 20)], true)).toEqual({ bankOnly: 20, bankOnlyDetailed: true, difference: -280, explained: -290, unexplained: 10, adjustedBalance: null });
        // Total escrito a mano: solo-banco es residuo y no hay "sin explicar".
        expect(computeTotals(s, 720, [], false)).toEqual({ bankOnly: 30, bankOnlyDetailed: false, difference: -280, explained: -280, unexplained: null, adjustedBalance: null });
        expect(computeTotals({ ...s, matchedOtherPeriod: 100 }, 720, [line('L1', 30)], true).unexplained).toBe(100);
        expect(computeTotals(s, null, [line('L1', 15)], true)).toEqual(expect.objectContaining({ bankOnly: 15, difference: null, unexplained: null }));
    });

    it('reconciled balance = bank balance + in transit − bank only − match differences (imported statement only)', () => {
        const s = {
            systemTotal: 1000, matchedSystem: 700, matchedBank: 690, matchDifferences: -10, inTransit: 350, carriedOverMatched: 50,
            carriedOverPending: 40, matchedOtherPeriod: 70,
        } as WorkspaceSummary;
        expect(computeTotals(s, 720, [line('L1', 20)], true, 5000).adjustedBalance).toBe(5450);
        expect(computeTotals(s, 720, [], false, 5000).adjustedBalance).toBeNull();
    });

    it('voucher match with an imported statement must use one of its lines (no false bank-only)', () => {
        const imported = [line('L1', 100)];
        const voucher = { reference: 'V-1', date: '', amount: null };
        // Sin elegir línea: bloqueado (antes quedaba bankOnly=100 y sin explicar −100).
        expect(manualBankEvidence(imported, null, voucher)).toEqual(expect.objectContaining({ bankLine: null, error: expect.stringMatching(/línea del estado de cuenta/) }));
        // Con la línea elegida, la línea importada sale de "solo en banco" y no queda diferencia.
        const ok = manualBankEvidence(imported, 'L1', voucher);
        expect(ok.error).toBeNull();
        const matched = { ...group(imported[0]), bankLine: ok.bankLine };
        const open = unmatchedLines(imported, [matched]);
        expect(open).toEqual([]);
        const summary = { systemTotal: 100, matchedSystem: 100, matchedBank: 100, matchDifferences: 0, inTransit: 0, carriedOverMatched: 0 } as WorkspaceSummary;
        expect(computeTotals(summary, 100, open, true)).toEqual(expect.objectContaining({ bankOnly: 0, unexplained: 0 }));
        // Importación con todas sus líneas ya conciliadas: tampoco se permite el voucher suelto.
        expect(manualBankEvidence([], null, voucher, true).error).toMatch(/ya están conciliadas/);
        // Sin importación: voucher obligatorio; fecha + monto generan una línea de registro manual.
        expect(manualBankEvidence([], null, { reference: '', date: '', amount: null }).error).toMatch(/voucher/);
        expect(manualBankEvidence([], null, { reference: 'V-2', date: '2026-11-05', amount: 97 })).toEqual({
            bankLine: { date: '2026-11-05', amount: 97, reference: 'V-2', description: 'Registro manual' }, voucher: 'V-2', error: null,
        });
        expect(closestLine([line('L1', 90), line('L2', 101), line('L3', 100)], 100)?.id).toBe('L3');
    });
});
