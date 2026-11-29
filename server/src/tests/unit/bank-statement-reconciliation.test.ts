import { beforeEach, describe, expect, it, jest } from '@jest/globals';
import ExcelJS from 'exceljs';

import prisma from '../../utils/prisma';
import { SettingService } from '../../services/setting.service';
import {
    normalizeReference, parseCsv, parseStatementAmount, parseStatementDate, referencesMatch,
    rowsToStatementLines, suggestMatches, type SystemItem,
} from '../../services/bank-statement-matching';
import {
    BankStatementReconciliationService, computeTotals, depositDateKey, parseStatementFile, MATCH_ENTITY, CONFIG_ENTITY, PERIOD_ENTITY, MAX_WORKSPACE_ITEMS,
} from '../../services/bank-statement-reconciliation.service';

const item = (over: Partial<SystemItem>): SystemItem => ({
    key: 'POS:1', source: 'POS', id: 1, dateKey: '2026-11-10', amount: 100, reference: null, kind: 'CARD', description: 'Orden #1', ...over,
});

describe('bank statement parsing', () => {
    it('parses amounts in regional formats', () => {
        expect(parseStatementAmount('1,234.56')).toBe(1234.56);
        expect(parseStatementAmount('1.234,56')).toBe(1234.56);
        expect(parseStatementAmount('C$ 250,5')).toBe(250.5);
        expect(parseStatementAmount('(80.00)')).toBe(-80);
        expect(parseStatementAmount('1,000')).toBe(1000);
        expect(parseStatementAmount('')).toBeNull();
    });

    it('parses dates as day/month/year, ISO and Excel serials', () => {
        expect(parseStatementDate('05/11/2026')).toBe('2026-11-05');
        expect(parseStatementDate('2026-11-05')).toBe('2026-11-05');
        expect(parseStatementDate('31/02/2026')).toBeNull();
        expect(parseStatementDate(46331)).toBe('2026-11-05');
        expect(parseStatementDate(new Date(Date.UTC(2026, 10, 5)))).toBe('2026-11-05');
    });

    it('detects headers and debit/credit columns in CSV', () => {
        const csv = 'Estado de cuenta BAC\nFecha;Descripción;Referencia;Débito;Crédito;Saldo\n05/11/2026;"Depósito, sucursal";DEP-001;;1.500,00;9.000,00\n06/11/2026;Comisión;;25,00;;8.975,00\n;;;;;\n';
        const parsed = rowsToStatementLines(parseCsv(csv));
        expect(parsed.lines).toEqual([
            { id: 'L1', date: '2026-11-05', amount: 1500, reference: 'DEP-001', description: 'Depósito, sucursal' },
            { id: 'L2', date: '2026-11-06', amount: -25, reference: null, description: 'Comisión' },
        ]);
    });

    it('falls back to Latin-1 for CSV exported by Windows banking portals', async () => {
        const csv = Buffer.from('Fecha;Descripción;Débito;Crédito\n05/11/2026;Depósito;;100,00\n', 'latin1');
        const parsed = await parseStatementFile('estado.csv', csv.toString('base64'));
        expect(parsed.lines).toEqual([{ id: 'L1', date: '2026-11-05', amount: 100, reference: null, description: 'Depósito' }]);
    });

    it('keeps date-only deposits on their calendar day', () => {
        expect(depositDateKey(new Date('2026-12-01T00:00:00.000Z'), 'America/Managua')).toBe('2026-12-01');
        expect(depositDateKey(new Date('2026-12-01T03:00:00.000Z'), 'America/Managua')).toBe('2026-11-30');
    });

    it('picks the delimiter that yields the header row, not the one with more commas in descriptions', () => {
        const csv = 'Fecha;Descripcion;Monto\n05/11/2026;DEPOSITO EFECTIVO, SUC. CENTRO, CAJA 2, REF 1;1.234,56\n';
        const parsed = rowsToStatementLines(parseCsv(csv));
        expect(parsed.lines).toEqual([{ id: 'L1', date: '2026-11-05', amount: 1234.56, reference: null, description: 'DEPOSITO EFECTIVO, SUC. CENTRO, CAJA 2, REF 1' }]);
        // Coma como separador sigue funcionando con descripciones entre comillas.
        expect(rowsToStatementLines(parseCsv('Fecha,Descripcion,Monto\n05/11/2026,"Dep, caja",100.50\n')).lines[0]).toEqual(
            expect.objectContaining({ amount: 100.5, description: 'Dep, caja' }),
        );
    });

    it('recognizes headers with currency suffixes and longer names', () => {
        const parsed = rowsToStatementLines([
            ['Fecha de operación', 'Descripción del movimiento', 'No. de referencia', 'Notas', 'Monto (C$)'],
            ['05/11/2026', 'POS VISA', 'R-9', 'x', '1,500.00'],
        ]);
        expect(parsed.columns).toEqual(expect.objectContaining({ date: 0, description: 1, amount: 4 }));
        expect(parsed.columns.reference).not.toBe(3); // "Notas" no es referencia
        expect(parsed.lines).toEqual([expect.objectContaining({ id: 'L1', date: '2026-11-05', amount: 1500, description: 'POS VISA' })]);
        // "Débitos (C$)" / "Créditos (C$)" se leen como débito/crédito, no como monto.
        const dc = rowsToStatementLines([['Fecha valor', 'Débitos (C$)', 'Créditos (C$)'], ['06/11/2026', '25,00', '']]);
        expect(dc.lines[0].amount).toBe(-25);
        const qualified = rowsToStatementLines([['Fecha', 'Monto débito', 'Monto crédito'], ['06/11/2026', '', '300,00'], ['07/11/2026', '12,50', '']]);
        expect(qualified.columns).toEqual(expect.objectContaining({ date: 0, debit: 1, credit: 2 }));
        expect(qualified.columns.amount).toBeUndefined();
        expect(qualified.lines.map((l) => l.amount)).toEqual([300, -12.5]);
    });

    it('rejects files without recognizable headers', () => {
        expect(() => rowsToStatementLines([['a', 'b'], ['1', '2']])).toThrow(/encabezados/);
    });

    it('reads xlsx files', async () => {
        const wb = new ExcelJS.Workbook();
        const ws = wb.addWorksheet('Mov');
        ws.addRow(['Fecha', 'Concepto', 'Monto']);
        ws.addRow([new Date(Date.UTC(2026, 10, 3)), 'POS lote', 320.4]);
        const buf = Buffer.from(await wb.xlsx.writeBuffer());
        const parsed = await parseStatementFile('estado.xlsx', buf.toString('base64'));
        expect(parsed.lines).toEqual([{ id: 'L1', date: '2026-11-03', amount: 320.4, reference: null, description: 'POS lote' }]);
        await expect(parseStatementFile('x.pdf', 'AAAA')).rejects.toThrow(/Formato no soportado/);
    });
});

describe('suggestMatches', () => {
    it('normalizes references', () => {
        expect(normalizeReference(' dep-0012 ')).toBe('DEP0012');
        expect(referencesMatch('000123456', 'TRF 123456 BANPRO')).toBe(true);
        expect(referencesMatch('12', '12345')).toBe(false);
    });

    it('matches by amount within the date window and prefers the reference hit', () => {
        const items = [
            item({ key: 'POS:1', id: 1, amount: 100, dateKey: '2026-11-10' }),
            item({ key: 'POS:2', id: 2, amount: 100, dateKey: '2026-11-11', reference: 'AB9876', kind: 'BANK_TRANSFER' }),
            item({ key: 'POS:3', id: 3, amount: 55, dateKey: '2026-11-01' }),
        ];
        const lines = [
            { id: 'L1', date: '2026-11-11', amount: 100, reference: 'AB9876', description: '' },
            { id: 'L2', date: '2026-11-12', amount: 100, reference: null, description: '' },
            { id: 'L3', date: '2026-11-20', amount: 55, reference: null, description: '' },
        ];
        const out = suggestMatches(items, lines, { dateWindowDays: 3 });
        expect(out.find((s) => s.lineId === 'L1')?.itemKeys).toEqual(['POS:2']);
        expect(out.find((s) => s.lineId === 'L2')?.itemKeys).toEqual(['POS:1']);
        expect(out.find((s) => s.lineId === 'L3')).toBeUndefined(); // fuera de ventana
    });

    it('suggests a daily card batch when no single payment matches', () => {
        const items = [
            item({ key: 'POS:1', id: 1, amount: 40.5, dateKey: '2026-11-10' }),
            item({ key: 'POS:2', id: 2, amount: 59.5, dateKey: '2026-11-10' }),
            item({ key: 'POS:3', id: 3, amount: 10, dateKey: '2026-11-09' }),
        ];
        const out = suggestMatches(items, [{ id: 'L1', date: '2026-11-12', amount: 100, reference: null, description: 'VISA' }], { dateWindowDays: 3 });
        expect(out).toHaveLength(1);
        expect(out[0].itemKeys.sort()).toEqual(['POS:1', 'POS:2']);
    });

    it('honors amount tolerance in cents', () => {
        const out = suggestMatches([item({ amount: 100.01 })], [{ id: 'L1', date: '2026-11-10', amount: 100, reference: null, description: '' }], { toleranceCents: 1 });
        expect(out).toHaveLength(1);
        expect(suggestMatches([item({ amount: 100.02 })], [{ id: 'L1', date: '2026-11-10', amount: 100, reference: null, description: '' }], { toleranceCents: 1 })).toHaveLength(0);
    });
});

describe('computeTotals', () => {
    it('explains bank − system by transit, prior periods, bank-only and match differences', () => {
        const summary = {
            systemTotal: 1000, matchedSystem: 700, matchedBank: 690, matchDifferences: -10, inTransit: 350,
            carriedOverMatched: 50, inTransitCount: 2, carriedOverPending: 0, matchedElsewhere: 0, matchedOtherPeriod: 0, matchedCount: 3,
            pendingCount: 2, reconciledPercent: 60, systemCount: 5, byKind: [],
        };
        // Estado de cuenta importado: 20 sin conciliar → 10 sin explicar.
        const t = computeTotals(summary, 720, [{ id: 'L1', date: '2026-11-02', amount: 20, reference: null, description: '' }], true);
        expect(t).toEqual({ bankOnly: 20, bankOnlyDetailed: true, difference: -280, explained: -290, unexplained: 10, adjustedBalance: null });
        // Total manual: solo-banco es residuo, no se afirma "sin explicar".
        expect(computeTotals(summary, 720, [], false)).toEqual(expect.objectContaining({ bankOnly: 30, unexplained: null }));
        expect(computeTotals(summary, null, [], true).difference).toBeNull();
    });

    it('derives the reconciled balance from the bank balance only with an imported statement', () => {
        const summary = {
            systemTotal: 1000, matchedSystem: 700, matchedBank: 690, matchDifferences: -10, inTransit: 350,
            carriedOverMatched: 50, inTransitCount: 2, carriedOverPending: 40, matchedElsewhere: 0, matchedOtherPeriod: 70, matchedCount: 3,
            pendingCount: 2, reconciledPercent: 60, systemCount: 5, byKind: [],
        };
        const lines = [{ id: 'L1', date: '2026-11-02', amount: 20, reference: null, description: '' }];
        // 5000 + (350 + 40 + 70) − 20 − (−10) = 5450
        expect(computeTotals(summary, 720, lines, true, 5000).adjustedBalance).toBe(5450);
        expect(computeTotals(summary, 720, [], false, 5000).adjustedBalance).toBeNull();
        expect(computeTotals(summary, 720, lines, true, null).adjustedBalance).toBeNull();
    });
});

describe('BankStatementReconciliationService commands', () => {
    const period = { bankAccount: 'BAC 123', year: 2026, month: 11 };

    beforeEach(() => {
        jest.restoreAllMocks();
        jest.spyOn(SettingService, 'getTimezone').mockResolvedValue('America/Managua');
        jest.spyOn(SettingService, 'getCashReconciliationTolerance').mockResolvedValue(0);
        jest.spyOn(prisma, '$transaction').mockImplementation(((fn: (tx: typeof prisma) => unknown) => fn(prisma)) as never);
        jest.spyOn(prisma, '$queryRaw').mockResolvedValue([] as never);
        jest.spyOn(prisma.user, 'findFirst').mockResolvedValue({ id: 9 } as never);
        jest.spyOn(prisma.cateringPayment, 'findMany').mockResolvedValue([] as never);
        jest.spyOn(prisma.bankDeposit, 'findMany').mockResolvedValue([] as never);
        jest.spyOn(prisma.auditLog, 'findFirst').mockResolvedValue(null as never);
        jest.spyOn(prisma.paymentMethod, 'findMany').mockResolvedValue([] as never);
    });

    it('validates period input', () => {
        expect(() => BankStatementReconciliationService.parsePeriod({ bankAccount: ' ', year: 2026, month: 1 })).toThrow(/cuenta/);
        expect(() => BankStatementReconciliationService.parsePeriod({ bankAccount: 'A', year: 2026, month: 13 })).toThrow(/Mes/);
        expect(BankStatementReconciliationService.parsePeriod({ bankAccount: ' A ', year: '2026', month: '2' })).toEqual({ bankAccount: 'A', year: 2026, month: 2 });
    });

    it('records one event per item with the group snapshot, scoped by company', async () => {
        jest.spyOn(prisma.auditLog, 'findMany').mockResolvedValue([] as never);
        jest.spyOn(prisma.payment, 'findMany').mockResolvedValue([
            { id: 5, amount: 60, reference: 'X1', createdAt: new Date('2026-11-10T15:00:00Z'), methodType: 'CARD', orderId: 77, paymentMethod: { name: 'Visa' } },
            { id: 6, amount: 40, reference: null, createdAt: new Date('2026-11-10T16:00:00Z'), methodType: 'CARD', orderId: 78, paymentMethod: { name: 'Visa' } },
        ] as never);
        const createMany = jest.spyOn(prisma.auditLog, 'createMany').mockResolvedValue({ count: 2 } as never);

        const result = await BankStatementReconciliationService.match(1, 9, period, [{
            items: [{ source: 'POS', id: 5 }, { source: 'POS', id: 6 }],
            bankLine: { date: '2026-11-12', amount: 100, reference: 'LOTE', description: 'VISA' },
            mode: 'AUTO',
        }]);

        expect(result.matched).toBe(2);
        expect(prisma.payment.findMany).toHaveBeenCalledWith(expect.objectContaining({
            where: expect.objectContaining({ order: { companyId: 1 }, status: 'ACTIVE' }),
        }));
        const data = (createMany.mock.calls[0][0] as { data: Array<{ entityType: string; entityId: number; action: string; details: Record<string, unknown> }> }).data;
        expect(data.map((d) => [d.entityType, d.entityId, d.action])).toEqual([[MATCH_ENTITY.POS, 5, 'CREATE'], [MATCH_ENTITY.POS, 6, 'CREATE']]);
        expect(data[0].details).toEqual(expect.objectContaining({ bankAccount: 'BAC 123', period: '2026-11', groupSystemAmount: 100, groupBankAmount: 100, mode: 'AUTO' }));
    });

    it('requires a note when bank and system amounts differ', async () => {
        jest.spyOn(prisma.auditLog, 'findMany').mockResolvedValue([] as never);
        jest.spyOn(prisma.payment, 'findMany').mockResolvedValue([
            { id: 5, amount: 100, reference: null, createdAt: new Date('2026-11-10T15:00:00Z'), methodType: 'CARD', orderId: 77, paymentMethod: null },
        ] as never);
        await expect(BankStatementReconciliationService.match(1, 9, period, [{
            items: [{ source: 'POS', id: 5 }],
            bankLine: { date: '2026-11-12', amount: 97, reference: null, description: '' },
        }])).rejects.toThrow(/requiere una nota/);
    });

    it('rejects items already matched and closed periods', async () => {
        jest.spyOn(prisma.payment, 'findMany').mockResolvedValue([
            { id: 5, amount: 100, reference: null, createdAt: new Date('2026-11-10T15:00:00Z'), methodType: 'CARD', orderId: 77, paymentMethod: null },
        ] as never);
        const findMany = jest.spyOn(prisma.auditLog, 'findMany');
        findMany.mockImplementation((async (args: { where: { entityType?: unknown } }) => (
            args.where.entityType === 'BankReconPeriod'
                ? []
                : [{ entityType: MATCH_ENTITY.POS, entityId: 5, action: 'CREATE', details: { group: 'g', bankAccount: 'BAC 123', period: '2026-11' }, userId: 9, createdAt: new Date() }]
        )) as never);
        await expect(BankStatementReconciliationService.match(1, 9, period, [{ items: [{ source: 'POS', id: 5 }], voucher: 'V1' }]))
            .rejects.toThrow(/ya están conciliados/);

        findMany.mockImplementation((async () => [{ id: 1, action: 'CREATE', details: { bankAccount: 'BAC 123' }, createdAt: new Date(), user: { name: 'Ana' } }]) as never);
        await expect(BankStatementReconciliationService.match(1, 9, period, [{ items: [{ source: 'POS', id: 5 }], voucher: 'V1' }]))
            .rejects.toThrow(/está cerrado/);
    });

    it('requires bank evidence (line or voucher)', async () => {
        await expect(BankStatementReconciliationService.match(1, 9, period, [{ items: [{ source: 'POS', id: 5 }] }]))
            .rejects.toThrow(/voucher/);
    });

    it('undoes only the active events of the group', async () => {
        jest.spyOn(prisma.auditLog, 'findMany').mockImplementation((async (args: { where: { entityType?: unknown; details?: unknown } }) => {
            if (args.where.entityType === 'BankReconPeriod') return [];
            if (args.where.details) return [{ entityType: MATCH_ENTITY.POS, entityId: 5 }, { entityType: MATCH_ENTITY.DEP, entityId: 3 }];
            return [
                { entityType: MATCH_ENTITY.POS, entityId: 5, action: 'CREATE', details: { group: 'g1', bankAccount: 'BAC 123', period: '2026-11' }, userId: 9, createdAt: new Date() },
                { entityType: MATCH_ENTITY.DEP, entityId: 3, action: 'CREATE', details: { group: 'g1', bankAccount: 'BAC 123', period: '2026-11' }, userId: 9, createdAt: new Date() },
                { entityType: MATCH_ENTITY.DEP, entityId: 3, action: 'REVERSE', details: { group: 'g1', bankAccount: 'BAC 123', period: '2026-11' }, userId: 9, createdAt: new Date() },
            ];
        }) as never);
        const createMany = jest.spyOn(prisma.auditLog, 'createMany').mockResolvedValue({ count: 1 } as never);
        const result = await BankStatementReconciliationService.unmatch(1, 9, period, 'g1');
        expect(result.undone).toBe(1);
        const data = (createMany.mock.calls[0][0] as { data: Array<{ entityId: number; action: string }> }).data;
        expect(data).toEqual([expect.objectContaining({ entityId: 5, action: 'REVERSE' })]);
    });

    it('blocks reversing a deposit already matched against the bank', async () => {
        jest.spyOn(prisma.bankDeposit, 'findFirst').mockResolvedValue({ id: 3, date: new Date('2026-11-05T18:00:00Z'), bankAccount: 'BAC 123' } as never);
        jest.spyOn(prisma.auditLog, 'findMany').mockImplementation((async (args: { where: { entityType?: unknown } }) => (
            args.where.entityType === 'BankReconPeriod'
                ? []
                : [{ entityType: MATCH_ENTITY.DEP, entityId: 3, action: 'CREATE', details: { group: 'g', bankAccount: 'BAC 123', period: '2026-11' }, userId: 9, createdAt: new Date() }]
        )) as never);
        await expect(BankStatementReconciliationService.assertDepositReversible(1, 3)).rejects.toThrow(/deshaga la conciliación/);
    });

    it('builds the workspace: pending, carry-over, matched groups, other accounts and summary', async () => {
        jest.spyOn(prisma.payment, 'findMany').mockResolvedValue([
            // del período, pendiente
            { id: 1, amount: 300, reference: null, createdAt: new Date('2026-11-10T15:00:00Z'), methodType: 'CARD', orderId: 10, paymentMethod: { name: 'Visa' } },
            // del período, conciliada aquí
            { id: 2, amount: 200, reference: 'T2', createdAt: new Date('2026-11-11T15:00:00Z'), methodType: 'BANK_TRANSFER', orderId: 11, paymentMethod: null },
            // del período, conciliada contra otra cuenta
            { id: 3, amount: 50, reference: null, createdAt: new Date('2026-11-12T15:00:00Z'), methodType: 'CARD', orderId: 12, paymentMethod: null },
            // del período, conciliada en diciembre (misma cuenta)
            { id: 4, amount: 70, reference: null, createdAt: new Date('2026-11-30T15:00:00Z'), methodType: 'CARD', orderId: 13, paymentMethod: null },
            // octubre, pendiente (arrastre)
            { id: 5, amount: 40, reference: null, createdAt: new Date('2026-10-25T15:00:00Z'), methodType: 'CARD', orderId: 14, paymentMethod: null },
        ] as never);
        jest.spyOn(prisma.bankDeposit, 'findMany').mockResolvedValue([
            // fecha sin hora del 1 de noviembre: pertenece a noviembre aunque en Managua sea 31/10
            { id: 9, amount: 500, reference: 'DEP-9', date: new Date('2026-11-01T00:00:00.000Z'), shifts: [{ shiftId: 1 }] },
        ] as never);
        const ev = (entityType: string, entityId: number, details: Record<string, unknown>) => ({ entityType, entityId, action: 'CREATE', details, userId: 9, createdAt: new Date('2026-11-20T00:00:00Z') });
        jest.spyOn(prisma.auditLog, 'findMany').mockImplementation((async (args: { where: { entityType?: unknown; AND?: unknown } }) => {
            if (args.where.entityType === 'BankReconPeriod') return [];
            if (args.where.AND) return [{ entityType: MATCH_ENTITY.POS, entityId: 2 }];
            return [
                ev(MATCH_ENTITY.POS, 2, { group: 'g1', bankAccount: 'BAC 123', period: '2026-11', mode: 'MANUAL', bankLine: { date: '2026-11-12', amount: 198, reference: 'T2', description: '' }, voucher: null, note: 'comision', groupSystemAmount: 200, groupBankAmount: 198 }),
                ev(MATCH_ENTITY.POS, 3, { group: 'g2', bankAccount: 'OTRA', period: '2026-11', groupSystemAmount: 50, groupBankAmount: 50 }),
                ev(MATCH_ENTITY.POS, 4, { group: 'g3', bankAccount: 'BAC 123', period: '2026-12', groupSystemAmount: 70, groupBankAmount: 70 }),
            ];
        }) as never);
        jest.spyOn(prisma.user, 'findMany').mockResolvedValue([{ id: 9, name: 'Ana' }] as never);

        const ws = await BankStatementReconciliationService.getWorkspace(1, period);

        expect(ws.pending.map((i) => [i.key, i.carriedOver])).toEqual([['POS:5', true], ['DEP:9', false], ['POS:1', false]]);
        expect(ws.pending.find((i) => i.key === 'DEP:9')?.dateKey).toBe('2026-11-01');
        expect(ws.matched).toHaveLength(1);
        expect(ws.matched[0]).toEqual(expect.objectContaining({ group: 'g1', matchedBy: 'Ana', systemAmount: 200, bankAmount: 198, difference: -2 }));
        expect(ws.summary).toEqual(expect.objectContaining({
            systemTotal: 1070, // 300 + 200 + 70 + 500 (excluye otra cuenta y arrastre)
            inTransit: 800,
            inTransitCount: 2,
            carriedOverPending: 40,
            matchedOtherPeriod: 70,
            matchedElsewhere: 50,
            matchedSystem: 200,
            matchedBank: 198,
            matchDifferences: -2,
            matchedCount: 1,
            pendingCount: 3,
            reconciledPercent: 25,
        }));
        // Identidad: sistema = conciliado fechado en el período + tránsito + conciliado en otro período.
        const s = ws.summary;
        expect(s.matchedSystem - s.carriedOverMatched + s.inTransit + s.matchedOtherPeriod).toBe(s.systemTotal);
    });

    it('lets a branch-scoped user undo only matches of their branch and blocks closing', async () => {
        jest.spyOn(prisma.auditLog, 'findMany').mockImplementation((async (args: { where: { entityType?: unknown; details?: unknown } }) => {
            if (args.where.entityType === 'BankReconPeriod') return [];
            if (args.where.details) return [{ entityType: MATCH_ENTITY.POS, entityId: 5 }];
            return [{ entityType: MATCH_ENTITY.POS, entityId: 5, action: 'CREATE', details: { group: 'g1', bankAccount: 'BAC 123', period: '2026-11' }, userId: 9, createdAt: new Date() }];
        }) as never);
        jest.spyOn(prisma.payment, 'count').mockResolvedValue(0 as never);
        await expect(BankStatementReconciliationService.unmatch(1, 9, period, 'g1', undefined, 2)).rejects.toThrow(/otra sucursal/);
        expect(prisma.payment.count).toHaveBeenCalledWith({ where: { id: { in: [5] }, order: { companyId: 1, branchId: 2 } } });
        await expect(BankStatementReconciliationService.closePeriod(1, 9, period, {}, 2)).rejects.toThrow(/alcance de empresa/);
        await expect(BankStatementReconciliationService.reopenPeriod(1, 9, period, 'x', 2)).rejects.toThrow(/alcance de empresa/);
    });

    it('takes the write locks before any read so a concurrent match is seen (no snapshot read first)', async () => {
        const findMany = jest.spyOn(prisma.auditLog, 'findMany').mockResolvedValue([] as never);
        jest.spyOn(prisma.payment, 'findMany').mockResolvedValue([
            { id: 5, amount: 100, reference: null, createdAt: new Date('2026-11-10T15:00:00Z'), methodType: 'CARD', orderId: 77, paymentMethod: null },
        ] as never);
        jest.spyOn(prisma.auditLog, 'createMany').mockResolvedValue({ count: 1 } as never);
        const tx = jest.spyOn(prisma, '$transaction');
        await BankStatementReconciliationService.match(1, 9, period, [{ items: [{ source: 'POS', id: 5 }], voucher: 'V1' }]);

        const raw = prisma.$queryRaw as unknown as jest.Mock;
        const firstLock = raw.mock.invocationCallOrder[0];
        expect((raw.mock.calls[0][0] as TemplateStringsArray).join('?')).toMatch(/FROM `Company` WHERE id = \? FOR UPDATE/);
        expect(firstLock).toBeLessThan(findMany.mock.invocationCallOrder[0]);
        expect(firstLock).toBeLessThan((prisma.user.findFirst as unknown as jest.Mock).mock.invocationCallOrder[0]);
        expect(tx.mock.calls[0][1]).toEqual(expect.objectContaining({ isolationLevel: 'ReadCommitted' }));
    });

    it('builds the close snapshot outside the lock, re-checks for concurrent changes after locking and stores the detail', async () => {
        jest.spyOn(prisma.payment, 'findMany').mockResolvedValue([
            { id: 1, amount: 300, reference: 'R1', createdAt: new Date('2026-11-10T15:00:00Z'), methodType: 'CARD', orderId: 10, paymentMethod: null },
        ] as never);
        const findMany = jest.spyOn(prisma.auditLog, 'findMany').mockResolvedValue([] as never);
        jest.spyOn(prisma.user, 'findMany').mockResolvedValue([] as never);
        const create = jest.spyOn(prisma.auditLog, 'create').mockResolvedValue({} as never);
        const findFirst = prisma.auditLog.findFirst as unknown as jest.Mock;
        await BankStatementReconciliationService.closePeriod(1, 9, period, { bankBalance: 1000 });
        const raw = prisma.$queryRaw as unknown as jest.Mock;
        // El workspace se carga antes del candado; la verificación de versión y del período, después.
        expect(findMany.mock.invocationCallOrder[0]).toBeLessThan(raw.mock.invocationCallOrder[0]);
        expect(raw.mock.invocationCallOrder[0]).toBeLessThan(findFirst.mock.invocationCallOrder[findFirst.mock.invocationCallOrder.length - 1]);
        const data = (create.mock.calls[0][0] as unknown as { data: { entityType: string; details: { detail: { pending: Array<{ amount: number; reference: string | null }>; truncated: boolean } } } }).data;
        expect(data.entityType).toBe(PERIOD_ENTITY);
        expect(data.details.detail).toEqual(expect.objectContaining({ truncated: false, pending: [expect.objectContaining({ amount: 300, reference: 'R1' })] }));

        // Si alguien concilió entre la carga y el candado, se pide reintentar.
        create.mockClear();
        let version = 10;
        findFirst.mockImplementation((async (args: { select?: { id?: boolean } }) => (args.select?.id ? { id: version++ } : null)) as never);
        await expect(BankStatementReconciliationService.closePeriod(1, 9, period, {})).rejects.toThrow(/vuelva a intentarlo/);
        expect(create).not.toHaveBeenCalled();
    });

    it('closed-period exports use the snapshot detail and require company scope', async () => {
        jest.spyOn(prisma.payment, 'findMany').mockResolvedValue([] as never); // en vivo ya no hay pendientes
        const snapshot = {
            bankAccount: 'BAC 123', period: '2026-11', branchId: null, bankTotal: 500, bankBalance: 2000, notes: null, statementImported: false, matchedGroups: 0, bankOnlyLines: [],
            summary: { systemTotal: 300, systemCount: 1, matchedSystem: 0, matchedBank: 0, matchDifferences: 0, inTransit: 300, inTransitCount: 1, carriedOverPending: 0, carriedOverMatched: 0, matchedElsewhere: 0, matchedOtherPeriod: 0, matchedCount: 0, pendingCount: 1, reconciledPercent: 0, byKind: [] },
            detail: { pending: [{ dateKey: '2026-11-10', kind: 'CARD', description: 'Orden #10', reference: 'R1', amount: 300, carriedOver: false }], matched: [], truncated: false },
        };
        jest.spyOn(prisma.auditLog, 'findMany').mockImplementation((async (args: { where: { entityType?: unknown } }) => (
            args.where.entityType === PERIOD_ENTITY ? [{ id: 1, action: 'CREATE', details: snapshot, createdAt: new Date(), user: { name: 'Ana' } }] : []
        )) as never);
        const report = await BankStatementReconciliationService.buildReport(1, period, {});
        expect(report.detail.pending).toEqual(snapshot.detail.pending);
        expect(report.detailNote).toBe('Detalle al cierre');
        await expect(BankStatementReconciliationService.buildReport(1, period, {}, 2)).rejects.toThrow(/alcance de empresa/);
        // El detalle no viaja al cliente en el workspace.
        const ws = await BankStatementReconciliationService.getWorkspace(1, period);
        expect(ws.closed?.details).not.toHaveProperty('detail');
    });

    it('excludes payments of methods assigned to another account and warns about unassigned ones', async () => {
        jest.spyOn(prisma.auditLog, 'findFirst').mockResolvedValue({ details: { methods: { 3: 'USD 999', 4: 'BAC 123' } } } as never);
        jest.spyOn(prisma.paymentMethod, 'findMany').mockResolvedValue([
            { id: 3, name: 'Visa USD', type: 'CARD', active: true },
            { id: 4, name: 'Visa C$', type: 'CARD', active: true },
            { id: 5, name: 'Transferencia', type: 'BANK_TRANSFER', active: true },
        ] as never);
        const payments = jest.spyOn(prisma.payment, 'findMany').mockResolvedValue([] as never);
        jest.spyOn(prisma.auditLog, 'findMany').mockResolvedValue([] as never);
        const ws = await BankStatementReconciliationService.getWorkspace(1, period);
        expect(payments).toHaveBeenCalledWith(expect.objectContaining({ where: expect.objectContaining({ paymentMethodId: { notIn: [3] } }) }));
        expect(prisma.cateringPayment.findMany).toHaveBeenCalledWith(expect.objectContaining({ where: expect.objectContaining({ paymentMethodId: { notIn: [3] } }) }));
        expect(ws.paymentScope).toEqual({ unassigned: [{ id: 5, name: 'Transferencia' }], assigned: [{ id: 4, name: 'Visa C$' }] });
        expect(prisma.auditLog.findFirst).toHaveBeenCalledWith(expect.objectContaining({ where: { companyId: 1, entityType: CONFIG_ENTITY, entityId: 0 } }));
    });

    it('saves the payment-method map with company scope only', async () => {
        jest.spyOn(prisma.paymentMethod, 'findMany').mockResolvedValue([{ id: 3, name: 'Visa', type: 'CARD', active: true }] as never);
        const create = jest.spyOn(prisma.auditLog, 'create').mockResolvedValue({} as never);
        await expect(BankStatementReconciliationService.setPaymentAccounts(1, 9, { methods: { 3: 'BAC' } }, 2)).rejects.toThrow(/alcance de empresa/);
        await expect(BankStatementReconciliationService.setPaymentAccounts(1, 9, { methods: { 99: 'BAC' } })).rejects.toThrow(/inválido/);
        await expect(BankStatementReconciliationService.setPaymentAccounts(1, 9, { methods: { 3: ' BAC ' } })).resolves.toEqual({ methods: { 3: 'BAC' } });
        expect(create).toHaveBeenCalledWith({ data: expect.objectContaining({ entityType: CONFIG_ENTITY, entityId: 0, details: { methods: { 3: 'BAC' } } }) });
    });

    it('caps the workspace and bounds group lookups by date', async () => {
        jest.spyOn(prisma.payment, 'findMany').mockResolvedValue(Array.from({ length: MAX_WORKSPACE_ITEMS + 1 }, (_, i) => (
            { id: i + 1, amount: 1, reference: null, createdAt: new Date('2026-11-10T15:00:00Z'), methodType: 'CARD', orderId: i, paymentMethod: null }
        )) as never);
        jest.spyOn(prisma.auditLog, 'findMany').mockResolvedValue([] as never);
        await expect(BankStatementReconciliationService.getWorkspace(1, period)).rejects.toThrow(new RegExp(`más de ${MAX_WORKSPACE_ITEMS}`));
        expect(prisma.payment.findMany).toHaveBeenCalledWith(expect.objectContaining({ take: MAX_WORKSPACE_ITEMS + 1 }));

        jest.spyOn(prisma.payment, 'findMany').mockResolvedValue([] as never);
        const findMany = jest.spyOn(prisma.auditLog, 'findMany').mockResolvedValue([] as never);
        await BankStatementReconciliationService.getWorkspace(1, period);
        const groupQuery = findMany.mock.calls.map((c) => c[0] as { where: { AND?: unknown; createdAt?: { gte: Date } } }).find((a) => a.where.AND);
        expect(groupQuery?.where.createdAt?.gte.getTime()).toBeLessThan(new Date('2026-11-01T06:00:00Z').getTime() - 61 * 86_400_000);
    });
});
