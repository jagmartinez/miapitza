import { randomUUID } from 'node:crypto';
import type { Prisma } from '@prisma/client';
import ExcelJS from 'exceljs';
import { jsPDF } from 'jspdf';
import autoTable from 'jspdf-autotable';
import prisma from '../utils/prisma';
import { SettingService } from './setting.service';
import { getZonedMonthBounds, zonedDateKey } from '../utils/timezone';
import {
    parseCsv, rowsToStatementLines, suggestMatches, toCents,
    type StatementLine, type SystemItem, type SystemSource, type ParsedStatement,
} from './bank-statement-matching';

/**
 * Conciliación bancaria por cuenta y período (mes).
 *
 * Sin modelos dedicados en el schema, el estado de emparejamiento y de cierre se
 * guarda como eventos inmutables en AuditLog (último evento por entidad gana):
 *  - entityType `BankReconMatch:POS|CAT|DEP`, entityId = id del pago/depósito,
 *    action CREATE (conciliado) / REVERSE (deshecho), details = MatchDetails.
 *  - entityType `BankReconPeriod`, entityId = yyyymm, action CREATE (cierre) /
 *    REVERSE (reapertura), details.bankAccount identifica la cuenta.
 * Las líneas del estado de cuenta no se persisten salvo como instantánea dentro
 * del evento de emparejamiento o de cierre.
 */

export const MATCH_ENTITY: Record<SystemSource, string> = {
    POS: 'BankReconMatch:POS',
    CAT: 'BankReconMatch:CAT',
    DEP: 'BankReconMatch:DEP',
};
export const PERIOD_ENTITY = 'BankReconPeriod';
/** Mapa método de pago → cuenta bancaria (último evento gana; sin modelo dedicado en el schema). */
export const CONFIG_ENTITY = 'BankReconConfig';
const MAX_LOOKBACK_DAYS = 62;
/** Tope de movimientos bancarizables por espacio de trabajo (período + arrastre). */
// Válvula de seguridad (~215 cobros bancarizables por día durante 93 días), no un límite operativo.
export const MAX_WORKSPACE_ITEMS = 20000;
/** Tope de detalle guardado en la instantánea de cierre. */
const SNAPSHOT_MAX_PENDING = 2000;
const SNAPSHOT_MAX_MATCHED = 1000;
const IN_CHUNK = 1000;
/**
 * Escrituras de conciliación: READ COMMITTED para que, tras tomar el candado, cada
 * lectura vea lo confirmado por la transacción que lo tenía (en REPEATABLE READ la
 * primera lectura fija la instantánea y se pierde el CREATE concurrente).
 */
const TX_OPTIONS = { isolationLevel: 'ReadCommitted' as Prisma.TransactionIsolationLevel, maxWait: 10_000, timeout: 10_000 };

export interface BankLineSnapshot {
    date: string;
    amount: number;
    reference: string | null;
    description: string;
}

export interface MatchDetails {
    group: string;
    bankAccount: string;
    period: string;
    mode: 'AUTO' | 'MANUAL';
    bankLine: BankLineSnapshot | null;
    voucher: string | null;
    note: string | null;
    itemAmount: number;
    itemDate: string;
    groupSystemAmount: number;
    groupBankAmount: number;
}

export interface MatchInput {
    items: Array<{ source: SystemSource; id: number }>;
    bankLine?: BankLineSnapshot | null;
    voucher?: string | null;
    note?: string | null;
    mode?: 'AUTO' | 'MANUAL';
}

export interface PeriodRef {
    bankAccount: string;
    year: number;
    month: number;
}

interface ScopedItem extends SystemItem {
    date: Date;
    method: string;
}

export interface PaymentScope {
    /** Métodos asignados a otra cuenta: sus cobros no aparecen en ésta. */
    excludeMethodIds: number[];
    /** Métodos tarjeta/transferencia sin cuenta asignada: aparecen en todas las cuentas. */
    unassigned: Array<{ id: number; name: string }>;
    /** Métodos asignados a esta cuenta. */
    assigned: Array<{ id: number; name: string }>;
}

export interface SnapshotDetail {
    pending: Array<{ dateKey: string; kind: string; description: string; reference: string | null; amount: number; carriedOver: boolean }>;
    matched: Array<{ bankDate: string; bankRef: string; items: string; itemsCount: number; systemAmount: number; bankAmount: number; difference: number; mode: string; matchedBy: string | null; note: string | null }>;
    truncated: boolean;
}

type Db = Prisma.TransactionClient | typeof prisma;

const round2 = (n: number) => Math.round(n * 100) / 100;
const sumCents = (values: number[]) => values.reduce((s, v) => s + toCents(v), 0) / 100;

export class BankStatementReconciliationService {
    // ------------------------------------------------------------ helpers

    static normalizeAccount(value: unknown): string {
        const account = String(value ?? '').trim();
        if (!account) throw new Error('La cuenta bancaria es obligatoria');
        if (account.length > 191) throw new Error('La cuenta bancaria es demasiado larga');
        return account;
    }

    static parsePeriod(input: Record<string, unknown>): PeriodRef {
        const year = Number(input.year);
        const month = Number(input.month);
        if (!Number.isInteger(year) || year < 2000 || year > 2200) throw new Error('Año inválido');
        if (!Number.isInteger(month) || month < 1 || month > 12) throw new Error('Mes inválido');
        return { bankAccount: this.normalizeAccount(input.bankAccount), year, month };
    }

    static periodKey(p: { year: number; month: number }) {
        return `${p.year}-${String(p.month).padStart(2, '0')}`;
    }

    static async periodBounds(companyId: number, p: { year: number; month: number }) {
        const timeZone = await SettingService.getTimezone(companyId);
        const anchor = new Date(Date.UTC(p.year, p.month - 1, 15, 12));
        const { start, endInclusive } = getZonedMonthBounds(timeZone, anchor);
        return { timeZone, start, end: endInclusive, lookbackStart: new Date(start.getTime() - MAX_LOOKBACK_DAYS * 86_400_000) };
    }

    private static depositBranchWhere(branchId?: number) {
        return branchId ? {
            shifts: {
                some: { shift: { cashRegister: { branchId } } },
                every: { shift: { cashRegister: { branchId } } },
            },
        } : {};
    }

    /**
     * Movimientos bancarizables del sistema: tarjeta/transferencia POS y catering, y depósitos de caja de la cuenta.
     * `excludeMethodIds` quita los cobros de métodos asignados a otra cuenta (ver getPaymentScope). En modo
     * rango se lee como máximo MAX_WORKSPACE_ITEMS + 1 por origen; el llamador decide si excede el tope.
     */
    static async listSystemItems(db: Db, companyId: number, bankAccount: string, from: Date, to: Date, timeZone: string, branchId?: number, ids?: Partial<Record<SystemSource, number[]>>, excludeMethodIds: number[] = []): Promise<ScopedItem[]> {
        const range = { gte: from, lte: to };
        const take = ids ? undefined : MAX_WORKSPACE_ITEMS + 1;
        const methodFilter = excludeMethodIds.length ? { paymentMethodId: { notIn: excludeMethodIds } } : {};
        const [payments, catering, deposits] = await Promise.all([
            ids && !ids.POS?.length ? [] : db.payment.findMany({
                where: {
                    ...(ids ? { id: { in: ids.POS } } : { createdAt: range }),
                    status: 'ACTIVE',
                    methodType: { in: ['CARD', 'BANK_TRANSFER'] },
                    ...methodFilter,
                    order: { companyId, ...(branchId ? { branchId } : {}) },
                },
                select: { id: true, amount: true, reference: true, createdAt: true, methodType: true, orderId: true, paymentMethod: { select: { name: true } } },
                orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
                ...(take ? { take } : {}),
            }),
            ids && !ids.CAT?.length ? [] : db.cateringPayment.findMany({
                where: {
                    ...(ids ? { id: { in: ids.CAT } } : { date: range }),
                    status: 'ACTIVE',
                    methodType: { in: ['CARD', 'BANK_TRANSFER'] },
                    ...methodFilter,
                    event: { companyId, ...(branchId ? { branchId } : {}) },
                },
                select: { id: true, amount: true, reference: true, date: true, methodType: true, paymentMethod: { select: { name: true } }, event: { select: { title: true } } },
                orderBy: [{ date: 'asc' }, { id: 'asc' }],
                ...(take ? { take } : {}),
            }),
            ids && !ids.DEP?.length ? [] : db.bankDeposit.findMany({
                where: {
                    // Fechas de depósito suelen guardarse como medianoche UTC (fecha sin hora):
                    // se amplía el rango ±1 día y se filtra por clave de fecha abajo.
                    ...(ids ? { id: { in: ids.DEP } } : { date: { gte: new Date(from.getTime() - 86_400_000), lte: new Date(to.getTime() + 86_400_000) } }),
                    companyId,
                    status: 'ACTIVE',
                    bankAccount,
                    ...this.depositBranchWhere(branchId),
                },
                select: { id: true, amount: true, reference: true, date: true, shifts: { select: { shiftId: true } } },
                orderBy: [{ date: 'asc' }, { id: 'asc' }],
                ...(take ? { take } : {}),
            }),
        ]);
        const items: ScopedItem[] = [];
        for (const p of payments) {
            items.push({
                key: `POS:${p.id}`, source: 'POS', id: p.id, date: p.createdAt, dateKey: zonedDateKey(p.createdAt, timeZone),
                amount: Number(p.amount), reference: p.reference ?? null, kind: p.methodType === 'CARD' ? 'CARD' : 'BANK_TRANSFER',
                method: p.paymentMethod?.name ?? p.methodType, description: `Orden #${p.orderId}`,
            });
        }
        for (const p of catering) {
            items.push({
                key: `CAT:${p.id}`, source: 'CAT', id: p.id, date: p.date, dateKey: zonedDateKey(p.date, timeZone),
                amount: Number(p.amount), reference: p.reference ?? null, kind: p.methodType === 'CARD' ? 'CARD' : 'BANK_TRANSFER',
                method: p.paymentMethod?.name ?? p.methodType, description: `Catering: ${p.event?.title ?? ''}`.trim(),
            });
        }
        const fromKey = zonedDateKey(from, timeZone);
        const toKey = zonedDateKey(to, timeZone);
        for (const d of deposits) {
            const dateKey = depositDateKey(d.date, timeZone);
            if (!ids && (dateKey < fromKey || dateKey > toKey)) continue;
            items.push({
                key: `DEP:${d.id}`, source: 'DEP', id: d.id, date: d.date, dateKey,
                amount: Number(d.amount), reference: d.reference, kind: 'DEPOSIT',
                method: 'Depósito de caja', description: d.shifts.length ? `Depósito de ${d.shifts.length} turno(s)` : 'Depósito de caja',
            });
        }
        return items.sort((a, b) => a.dateKey.localeCompare(b.dateKey) || a.date.getTime() - b.date.getTime() || a.key.localeCompare(b.key));
    }

    /** Último evento de emparejamiento por entidad. */
    static async loadMatchState(db: Db, companyId: number, items: Array<{ source: SystemSource; id: number }>) {
        const bySource = new Map<SystemSource, number[]>();
        for (const it of items) bySource.set(it.source, [...(bySource.get(it.source) ?? []), it.id]);
        const state = new Map<string, { active: boolean; details: MatchDetails; userId: number; createdAt: Date }>();
        if (bySource.size === 0) return state;
        // IN acotado por lote: todos los eventos de una entidad caen en el mismo lote, así que el orden por id basta.
        const batches: Array<Array<[SystemSource, number[]]>> = [[]];
        let inBatch = 0;
        for (const [source, ids] of bySource) {
            for (let i = 0; i < ids.length; i += IN_CHUNK) {
                const chunk = ids.slice(i, i + IN_CHUNK);
                if (inBatch > 0 && inBatch + chunk.length > IN_CHUNK) { batches.push([]); inBatch = 0; }
                batches[batches.length - 1].push([source, chunk]);
                inBatch += chunk.length;
            }
        }
        const events = [];
        for (const batch of batches) {
            events.push(...await db.auditLog.findMany({
                where: {
                    companyId,
                    OR: batch.map(([source, ids]) => ({ entityType: MATCH_ENTITY[source], entityId: { in: ids } })),
                },
                orderBy: { id: 'asc' },
                select: { entityType: true, entityId: true, action: true, details: true, userId: true, createdAt: true },
            }));
        }
        for (const e of events) {
            const source = (Object.keys(MATCH_ENTITY) as SystemSource[]).find((s) => MATCH_ENTITY[s] === e.entityType);
            if (!source) continue;
            state.set(`${source}:${e.entityId}`, { active: e.action === 'CREATE', details: e.details as unknown as MatchDetails, userId: e.userId, createdAt: e.createdAt });
        }
        return state;
    }

    static async getPeriodClose(db: Db, companyId: number, p: PeriodRef) {
        const events = await db.auditLog.findMany({
            where: { companyId, entityType: PERIOD_ENTITY, entityId: p.year * 100 + p.month },
            orderBy: { id: 'desc' },
            select: { id: true, action: true, details: true, createdAt: true, user: { select: { name: true } } },
        });
        const latest = events.find((e) => (e.details as { bankAccount?: string } | null)?.bankAccount === p.bankAccount);
        if (!latest || latest.action !== 'CREATE') return null;
        return { closedAt: latest.createdAt, closedBy: latest.user?.name ?? null, details: latest.details as unknown as CloseSnapshot };
    }

    static async assertPeriodOpen(db: Db, companyId: number, p: PeriodRef) {
        if (await this.getPeriodClose(db, companyId, p)) {
            throw new Error(`El período ${this.periodKey(p)} de la cuenta ${p.bankAccount} está cerrado; reábralo para modificarlo`);
        }
    }

    /** Período (mes en zona de la empresa) al que pertenece la fecha de un depósito. */
    static async periodOfDate(companyId: number, bankAccount: string, date: Date): Promise<PeriodRef> {
        const timeZone = await SettingService.getTimezone(companyId);
        const [year, month] = depositDateKey(date, timeZone).split('-').map(Number);
        return { bankAccount: this.normalizeAccount(bankAccount), year, month };
    }

    /** Guard para registrar depósitos dentro de un período cerrado. */
    static async assertDepositDateOpen(companyId: number, bankAccount: unknown, date: unknown) {
        const d = new Date(String(date));
        if (Number.isNaN(d.getTime()) || !String(bankAccount ?? '').trim()) return; // la validación de negocio la hace recordDeposit
        await this.assertPeriodOpen(prisma, companyId, await this.periodOfDate(companyId, String(bankAccount), d));
    }

    /** Guard para revertir: el período debe estar abierto y el depósito no puede estar conciliado contra el banco. */
    static async assertDepositReversible(companyId: number, depositId: number) {
        const deposit = await prisma.bankDeposit.findFirst({ where: { id: depositId, companyId }, select: { id: true, date: true, bankAccount: true } });
        if (!deposit) return;
        await this.assertPeriodOpen(prisma, companyId, await this.periodOfDate(companyId, deposit.bankAccount, deposit.date));
        const state = await this.loadMatchState(prisma, companyId, [{ source: 'DEP', id: deposit.id }]);
        if (state.get(`DEP:${deposit.id}`)?.active) {
            throw new Error('El depósito está conciliado con el estado de cuenta; deshaga la conciliación antes de revertirlo');
        }
    }

    // ------------------------------------------------------------ queries

    static async listAccounts(companyId: number, branchId?: number) {
        const [deposits, events] = await Promise.all([
            prisma.bankDeposit.groupBy({
                by: ['bankAccount'],
                where: { companyId, ...this.depositBranchWhere(branchId) },
                _count: { _all: true },
                _max: { date: true },
            }),
            prisma.auditLog.findMany({
                where: { companyId, entityType: { in: [...Object.values(MATCH_ENTITY), PERIOD_ENTITY] } },
                select: { details: true },
                orderBy: { id: 'desc' },
                take: 500,
            }),
        ]);
        const accounts = new Map<string, { bankAccount: string; deposits: number; lastDepositDate: Date | null }>();
        for (const d of deposits) accounts.set(d.bankAccount, { bankAccount: d.bankAccount, deposits: d._count._all, lastDepositDate: d._max.date ?? null });
        for (const e of events) {
            const account = (e.details as { bankAccount?: string } | null)?.bankAccount;
            if (account && !accounts.has(account)) accounts.set(account, { bankAccount: account, deposits: 0, lastDepositDate: null });
        }
        return Array.from(accounts.values()).sort((a, b) => (b.lastDepositDate?.getTime() ?? 0) - (a.lastDepositDate?.getTime() ?? 0) || a.bankAccount.localeCompare(b.bankAccount));
    }

    // ------------------------------------------------------------ cuentas de cobro

    /** Métodos de pago bancarizables visibles para la empresa (incluye los globales). */
    static listBankableMethods(db: Db, companyId: number) {
        return db.paymentMethod.findMany({
            where: { OR: [{ companyId }, { companyId: null }], type: { in: ['CARD', 'BANK_TRANSFER'] } },
            select: { id: true, name: true, type: true, active: true },
            orderBy: [{ name: 'asc' }, { id: 'asc' }],
        });
    }

    /** Mapa método de pago → cuenta bancaria vigente (último evento de configuración). */
    static async getPaymentAccountMap(db: Db, companyId: number): Promise<Map<number, string>> {
        const event = await db.auditLog.findFirst({
            where: { companyId, entityType: CONFIG_ENTITY, entityId: 0 },
            orderBy: { id: 'desc' },
            select: { details: true },
        });
        const raw = (event?.details as { methods?: Record<string, unknown> } | null)?.methods ?? {};
        const map = new Map<number, string>();
        for (const [k, v] of Object.entries(raw)) {
            const id = Number(k);
            if (Number.isInteger(id) && id > 0 && typeof v === 'string' && v.trim()) map.set(id, v.trim());
        }
        return map;
    }

    /**
     * Qué cobros con tarjeta/transferencia corresponden a la cuenta. Payment y
     * PaymentMethod no tienen cuenta bancaria en el schema: mientras tanto se usa
     * el mapa método → cuenta; los métodos sin asignar aparecen en todas las cuentas.
     */
    static async getPaymentScope(db: Db, companyId: number, bankAccount: string): Promise<PaymentScope> {
        const [map, methods] = await Promise.all([this.getPaymentAccountMap(db, companyId), this.listBankableMethods(db, companyId)]);
        const excludeMethodIds = [...map.entries()].filter(([, account]) => account !== bankAccount).map(([id]) => id);
        return {
            excludeMethodIds,
            unassigned: methods.filter((m) => m.active && !map.has(m.id)).map((m) => ({ id: m.id, name: m.name })),
            assigned: methods.filter((m) => map.get(m.id) === bankAccount).map((m) => ({ id: m.id, name: m.name })),
        };
    }

    static async getPaymentAccounts(companyId: number) {
        const [map, methods] = await Promise.all([this.getPaymentAccountMap(prisma, companyId), this.listBankableMethods(prisma, companyId)]);
        return { methods: methods.map((m) => ({ ...m, bankAccount: map.get(m.id) ?? null })) };
    }

    /** Asigna métodos de cobro a cuentas. Afecta a toda la empresa: requiere alcance de empresa. */
    static async setPaymentAccounts(companyId: number, userId: number, input: unknown, branchId?: number) {
        if (branchId !== undefined) throw new Error('Asignar métodos de cobro a cuentas requiere alcance de empresa (sin filtro de sucursal)');
        const raw = (input as { methods?: unknown } | null)?.methods;
        if (!raw || typeof raw !== 'object' || Array.isArray(raw)) throw new Error('Asignación de métodos inválida');
        return prisma.$transaction(async (tx: Prisma.TransactionClient) => {
            await this.lockCompany(tx, companyId);
            const actor = await tx.user.findFirst({ where: { id: userId, companyId, status: 'ACTIVE' }, select: { id: true } });
            if (!actor) throw new Error('Usuario no válido para esta empresa');
            const valid = new Set((await this.listBankableMethods(tx, companyId)).map((m) => m.id));
            const methods: Record<string, string> = {};
            for (const [k, v] of Object.entries(raw as Record<string, unknown>)) {
                const id = Number(k);
                if (!valid.has(id)) throw new Error('Método de pago inválido o no bancarizable');
                if (v === null || v === undefined || String(v).trim() === '') continue;
                methods[String(id)] = this.normalizeAccount(v);
            }
            await tx.auditLog.create({
                data: { companyId, userId, entityType: CONFIG_ENTITY, entityId: 0, action: 'UPDATE', details: { methods } as Prisma.InputJsonValue },
            });
            return { methods };
        }, TX_OPTIONS);
    }

    /**
     * Candado de escritura por empresa (fila de Company FOR UPDATE). Debe ser la
     * primera sentencia de la transacción: serializa conciliar, deshacer, cerrar,
     * reabrir y configurar, y con READ COMMITTED las lecturas posteriores ven lo
     * confirmado por quien tenía el candado.
     */
    static async lockCompany(tx: Db, companyId: number) {
        await tx.$queryRaw`SELECT id FROM \`Company\` WHERE id = ${companyId} FOR UPDATE`;
    }

    private static assertWithinCap(count: number) {
        if (count > MAX_WORKSPACE_ITEMS) {
            throw new Error(`El período tiene más de ${MAX_WORKSPACE_ITEMS} movimientos bancarizables (incluido el arrastre de ${MAX_LOOKBACK_DAYS} días). Asigne los métodos de cobro con tarjeta/transferencia a sus cuentas para reducir el volumen por cuenta, o contacte a soporte.`);
        }
    }

    // ------------------------------------------------------------ workspace

    /**
     * Espacio de trabajo del período: pendientes (incluye arrastre de hasta 62
     * días previos sin conciliar), grupos conciliados en este período/cuenta,
     * estado de cierre y resumen del lado sistema. El detalle guardado en el
     * cierre no se envía al cliente.
     */
    static async getWorkspace(companyId: number, p: PeriodRef, branchId?: number, db: Db = prisma) {
        const ws = await this.loadWorkspace(companyId, p, branchId, db);
        if (!ws.closed) return ws;
        const details: Omit<CloseSnapshot, 'detail'> & { detail?: SnapshotDetail } = { ...ws.closed.details };
        delete details.detail;
        return { ...ws, closed: { ...ws.closed, details: details as Omit<CloseSnapshot, 'detail'> } };
    }

    private static async loadWorkspace(companyId: number, p: PeriodRef, branchId?: number, db: Db = prisma) {
        const { timeZone, start, end, lookbackStart } = await this.periodBounds(companyId, p);
        const period = this.periodKey(p);
        const tolerance = await SettingService.getCashReconciliationTolerance(companyId);
        const scope = await this.getPaymentScope(db, companyId, p.bankAccount);
        const items = await this.listSystemItems(db, companyId, p.bankAccount, lookbackStart, end, timeZone, branchId, undefined, scope.excludeMethodIds);
        this.assertWithinCap(items.length);
        const state = await this.loadMatchState(db, companyId, items);

        // Grupos conciliados en este período/cuenta cuyas partidas no están en el rango listado
        // (p. ej. el método se reasignó a otra cuenta después de conciliar). La conciliación se
        // registra después del inicio del arrastre: se acota por createdAt (índice companyId+createdAt).
        const groupEvents = await db.auditLog.findMany({
            where: {
                companyId,
                createdAt: { gte: lookbackStart },
                entityType: { in: Object.values(MATCH_ENTITY) },
                action: 'CREATE',
                AND: [
                    { details: { path: '$.period', equals: period } },
                    { details: { path: '$.bankAccount', equals: p.bankAccount } },
                ],
            },
            select: { entityType: true, entityId: true },
        });
        const listedKeys = new Set(items.map((i) => i.key));
        const extraRefs = groupEvents
            .map((e) => ({ source: sourceOf(e.entityType), id: e.entityId }))
            .filter((r): r is { source: SystemSource; id: number } => r.source !== null && !listedKeys.has(`${r.source}:${r.id}`));
        const extraState = await this.loadMatchState(db, companyId, extraRefs);
        const userIds = new Set<number>();
        for (const [, s] of [...state, ...extraState]) userIds.add(s.userId);
        const users = userIds.size ? await db.user.findMany({ where: { id: { in: [...userIds] }, companyId }, select: { id: true, name: true } }) : [];
        const userName = new Map(users.map((u) => [u.id, u.name]));

        const pending: Array<ScopedItem & { carriedOver: boolean }> = [];
        const groups = new Map<string, MatchedGroupView>();
        const pushGroup = (s: { details: MatchDetails; userId: number; createdAt: Date }, item: MatchedGroupView['items'][number]) => {
            const d = s.details;
            const g = groups.get(d.group) ?? {
                group: d.group, mode: d.mode, bankLine: d.bankLine, voucher: d.voucher, note: d.note,
                matchedAt: s.createdAt, matchedBy: userName.get(s.userId) ?? null,
                systemAmount: d.groupSystemAmount, bankAmount: d.groupBankAmount,
                difference: round2(d.groupBankAmount - d.groupSystemAmount), items: [],
            };
            g.items.push(item);
            groups.set(d.group, g);
        };

        const startKey = zonedDateKey(start, timeZone);
        let periodSystemCents = 0;
        let matchedElsewhereCents = 0;
        let matchedOtherPeriodCents = 0;
        let periodItemsCount = 0;
        const byKindCents: Record<SystemItem['kind'], number> = { CARD: 0, BANK_TRANSFER: 0, DEPOSIT: 0 };
        const countInPeriod = (item: ScopedItem) => {
            periodSystemCents += toCents(item.amount);
            periodItemsCount++;
            byKindCents[item.kind] += toCents(item.amount);
        };
        for (const item of items) {
            const s = state.get(item.key);
            const inPeriod = item.dateKey >= startKey;
            if (s?.active && s.details.bankAccount !== p.bankAccount) {
                if (inPeriod) matchedElsewhereCents += toCents(item.amount);
                continue; // conciliada contra otra cuenta
            }
            if (inPeriod) countInPeriod(item);
            if (s?.active && s.details.period === period) {
                pushGroup(s, item);
            } else if (!s?.active) {
                pending.push({ ...item, carriedOver: !inPeriod });
            }
            else if (inPeriod) {
                // Conciliada en otro período de la misma cuenta (p. ej. acreditada el mes siguiente).
                matchedOtherPeriodCents += toCents(item.amount);
            }
        }
        if (extraRefs.length) {
            // Sin filtro de método: lo ya conciliado no desaparece si se reasigna el método.
            const extraItems = await this.listSystemItems(db, companyId, p.bankAccount, lookbackStart, end, timeZone, branchId, {
                POS: extraRefs.filter((r) => r.source === 'POS').map((r) => r.id),
                CAT: extraRefs.filter((r) => r.source === 'CAT').map((r) => r.id),
                DEP: extraRefs.filter((r) => r.source === 'DEP').map((r) => r.id),
            });
            for (const item of extraItems) {
                const s = extraState.get(item.key);
                if (!(s?.active && s.details.period === period && s.details.bankAccount === p.bankAccount)) continue;
                pushGroup(s, item);
                if (item.dateKey >= startKey) countInPeriod(item);
            }
        }

        const matched = Array.from(groups.values()).sort((a, b) => b.matchedAt.getTime() - a.matchedAt.getTime());
        const pendingInPeriod = pending.filter((i) => !i.carriedOver);
        const matchedSystem = sumCents(matched.map((g) => g.systemAmount));
        const matchedBank = sumCents(matched.map((g) => g.bankAmount));
        const carriedMatched = sumCents(matched.flatMap((g) => g.items.filter((i) => i.dateKey < startKey).map((i) => i.amount)));
        const matchedItemsCount = matched.reduce((s, g) => s + g.items.length, 0);
        const close = await this.getPeriodClose(db, companyId, p);
        const strip = ({ date, ...rest }: ScopedItem & { carriedOver: boolean }) => ({ ...rest, date: date.toISOString() });

        return {
            period: { key: period, year: p.year, month: p.month, start, end, timeZone, bankAccount: p.bankAccount },
            tolerance,
            closed: close,
            paymentScope: { unassigned: scope.unassigned, assigned: scope.assigned },
            pending: pending.map(strip),
            matched,
            summary: {
                systemTotal: periodSystemCents / 100,
                systemCount: periodItemsCount,
                matchedSystem,
                matchedBank,
                matchDifferences: round2(matchedBank - matchedSystem),
                inTransit: sumCents(pendingInPeriod.map((i) => i.amount)),
                inTransitCount: pendingInPeriod.length,
                carriedOverPending: sumCents(pending.filter((i) => i.carriedOver).map((i) => i.amount)),
                carriedOverMatched: carriedMatched,
                matchedElsewhere: matchedElsewhereCents / 100,
                matchedOtherPeriod: matchedOtherPeriodCents / 100,
                matchedCount: matchedItemsCount,
                pendingCount: pending.length,
                reconciledPercent: matchedItemsCount + pending.length === 0 ? 100 : round2((matchedItemsCount / (matchedItemsCount + pending.length)) * 100),
                byKind: (['CARD', 'BANK_TRANSFER', 'DEPOSIT'] as const).map((kind) => ({
                    kind,
                    system: byKindCents[kind] / 100,
                    pending: sumCents(pendingInPeriod.filter((i) => i.kind === kind).map((i) => i.amount)),
                })),
            },
        };
    }

    /** Sugerencias sobre los pendientes; no recalcula grupos, cierre ni resumen. */
    static async suggest(companyId: number, p: PeriodRef, lines: StatementLine[], dateWindowDays: number, branchId?: number) {
        const cleanLines = sanitizeLines(lines);
        const { timeZone, end, lookbackStart } = await this.periodBounds(companyId, p);
        const tolerance = await SettingService.getCashReconciliationTolerance(companyId);
        const scope = await this.getPaymentScope(prisma, companyId, p.bankAccount);
        const items = await this.listSystemItems(prisma, companyId, p.bankAccount, lookbackStart, end, timeZone, branchId, undefined, scope.excludeMethodIds);
        this.assertWithinCap(items.length);
        const state = await this.loadMatchState(prisma, companyId, items);
        const pending: SystemItem[] = items
            .filter((i) => !state.get(i.key)?.active)
            .map((i) => ({ key: i.key, source: i.source, id: i.id, dateKey: i.dateKey, amount: i.amount, reference: i.reference, kind: i.kind, description: i.description }));
        return suggestMatches(pending, cleanLines, { dateWindowDays, toleranceCents: Math.round(Number(tolerance || 0) * 100) });
    }

    // ------------------------------------------------------------ commands

    static async match(companyId: number, userId: number, p: PeriodRef, inputs: MatchInput[], branchId?: number) {
        if (!Array.isArray(inputs) || inputs.length === 0) throw new Error('No hay emparejamientos para registrar');
        if (inputs.length > 500) throw new Error('Máximo 500 emparejamientos por operación');
        const refs: Array<{ source: SystemSource; id: number }> = [];
        const seen = new Set<string>();
        for (const input of inputs) {
            if (!Array.isArray(input.items) || input.items.length === 0) throw new Error('Cada emparejamiento requiere al menos un movimiento del sistema');
            for (const it of input.items) {
                if (!['POS', 'CAT', 'DEP'].includes(it.source) || !Number.isInteger(it.id) || it.id <= 0) throw new Error('Movimiento del sistema inválido');
                const key = `${it.source}:${it.id}`;
                if (seen.has(key)) throw new Error('Un movimiento aparece en más de un emparejamiento');
                seen.add(key);
                refs.push(it);
            }
            const voucher = input.voucher?.trim();
            if (!input.bankLine && !voucher) throw new Error('Indique la línea del estado de cuenta o la referencia/voucher bancario');
        }
        const { timeZone, end, lookbackStart } = await this.periodBounds(companyId, p);
        const tolerance = await SettingService.getCashReconciliationTolerance(companyId);
        const toleranceCents = Math.round(Number(tolerance || 0) * 100);
        const period = this.periodKey(p);

        return prisma.$transaction(async (tx: Prisma.TransactionClient) => {
            // Candados antes de cualquier lectura (ver TX_OPTIONS y lockCompany).
            await this.lockCompany(tx, companyId);
            for (const r of [...refs].sort((a, b) => a.source.localeCompare(b.source) || a.id - b.id)) {
                if (r.source === 'POS') await tx.$queryRaw`SELECT id FROM \`Payment\` WHERE id = ${r.id} FOR UPDATE`;
                else if (r.source === 'CAT') await tx.$queryRaw`SELECT id FROM \`CateringPayment\` WHERE id = ${r.id} FOR UPDATE`;
                else await tx.$queryRaw`SELECT id FROM \`BankDeposit\` WHERE id = ${r.id} AND companyId = ${companyId} FOR UPDATE`;
            }
            await this.assertPeriodOpen(tx, companyId, p);
            const actor = await tx.user.findFirst({ where: { id: userId, companyId, status: 'ACTIVE' }, select: { id: true } });
            if (!actor) throw new Error('Usuario no válido para esta empresa');
            const ids = {
                POS: refs.filter((r) => r.source === 'POS').map((r) => r.id),
                CAT: refs.filter((r) => r.source === 'CAT').map((r) => r.id),
                DEP: refs.filter((r) => r.source === 'DEP').map((r) => r.id),
            };
            const scope = await this.getPaymentScope(tx, companyId, p.bankAccount);
            const found = await this.listSystemItems(tx, companyId, p.bankAccount, lookbackStart, end, timeZone, branchId, ids, scope.excludeMethodIds);
            const byKey = new Map(found.map((i) => [i.key, i]));
            for (const r of refs) {
                const item = byKey.get(`${r.source}:${r.id}`);
                if (!item) throw new Error('Uno o más movimientos no existen, no están activos, no son bancarizables o pertenecen a otra cuenta/sucursal');
                if (item.dateKey > zonedDateKey(end, timeZone) || item.dateKey < zonedDateKey(lookbackStart, timeZone)) throw new Error(`El movimiento ${item.key} está fuera del período ${period} (o de su arrastre de ${MAX_LOOKBACK_DAYS} días)`);
            }
            const state = await this.loadMatchState(tx, companyId, refs);
            if (refs.some((r) => state.get(`${r.source}:${r.id}`)?.active)) throw new Error('Uno o más movimientos ya están conciliados');

            const entries: Prisma.AuditLogCreateManyInput[] = [];
            const groups: string[] = [];
            for (const input of inputs) {
                const groupItems = input.items.map((r) => byKey.get(`${r.source}:${r.id}`)!);
                const systemAmount = sumCents(groupItems.map((i) => i.amount));
                const bankLine = input.bankLine ? sanitizeLine(input.bankLine) : null;
                const bankAmount = bankLine ? bankLine.amount : systemAmount;
                const note = input.note?.trim() || null;
                if (Math.abs(toCents(bankAmount) - toCents(systemAmount)) > toleranceCents && !note) {
                    throw new Error(`La diferencia entre banco (${bankAmount.toFixed(2)}) y sistema (${systemAmount.toFixed(2)}) requiere una nota (p. ej. comisión)`);
                }
                const group = randomUUID();
                groups.push(group);
                for (const item of groupItems) {
                    const details: MatchDetails = {
                        group, bankAccount: p.bankAccount, period, mode: input.mode === 'AUTO' ? 'AUTO' : 'MANUAL',
                        bankLine, voucher: input.voucher?.trim() || null, note,
                        itemAmount: item.amount, itemDate: item.dateKey, groupSystemAmount: systemAmount, groupBankAmount: bankAmount,
                    };
                    entries.push({ companyId, userId, entityType: MATCH_ENTITY[item.source], entityId: item.id, action: 'CREATE', details: details as unknown as Prisma.InputJsonValue });
                }
            }
            await tx.auditLog.createMany({ data: entries });
            return { groups, matched: entries.length };
        }, TX_OPTIONS);
    }

    static async unmatch(companyId: number, userId: number, p: PeriodRef, group: string, reason?: string, branchId?: number) {
        const groupId = String(group ?? '').trim();
        if (!groupId) throw new Error('Grupo de conciliación requerido');
        const { lookbackStart } = await this.periodBounds(companyId, p);
        return prisma.$transaction(async (tx: Prisma.TransactionClient) => {
            await this.lockCompany(tx, companyId);
            await this.assertPeriodOpen(tx, companyId, p);
            const events = await tx.auditLog.findMany({
                where: {
                    companyId,
                    // Un grupo del período se registró después del inicio de su arrastre (índice companyId+createdAt).
                    createdAt: { gte: lookbackStart },
                    entityType: { in: Object.values(MATCH_ENTITY) },
                    action: 'CREATE',
                    details: { path: '$.group', equals: groupId },
                },
                select: { entityType: true, entityId: true },
            });
            const refs = events
                .map((e) => ({ source: sourceOf(e.entityType), id: e.entityId }))
                .filter((r): r is { source: SystemSource; id: number } => r.source !== null);
            const state = await this.loadMatchState(tx, companyId, refs);
            const active = refs.filter((r) => {
                const s = state.get(`${r.source}:${r.id}`);
                return s?.active && s.details.group === groupId;
            });
            if (active.length === 0) throw new Error('Conciliación no encontrada o ya deshecha');
            const first = state.get(`${active[0].source}:${active[0].id}`)!.details;
            if (first.bankAccount !== p.bankAccount || first.period !== this.periodKey(p)) throw new Error('La conciliación pertenece a otra cuenta o período');
            if (branchId) await this.assertRefsInBranch(tx, companyId, active, branchId);
            await tx.auditLog.createMany({
                data: active.map((r) => ({
                    companyId, userId, entityType: MATCH_ENTITY[r.source], entityId: r.id, action: 'REVERSE',
                    details: { ...state.get(`${r.source}:${r.id}`)!.details, undoneReason: reason?.trim() || null } as unknown as Prisma.InputJsonValue,
                })),
            });
            return { group: groupId, undone: active.length };
        }, TX_OPTIONS);
    }

    /** Un usuario con alcance de sucursal sólo puede deshacer partidas de su sucursal (aunque luego se hayan revertido). */
    private static async assertRefsInBranch(db: Db, companyId: number, refs: Array<{ source: SystemSource; id: number }>, branchId: number) {
        const ids = (source: SystemSource) => refs.filter((r) => r.source === source).map((r) => r.id);
        const [pos, cat, dep] = await Promise.all([
            ids('POS').length ? db.payment.count({ where: { id: { in: ids('POS') }, order: { companyId, branchId } } }) : 0,
            ids('CAT').length ? db.cateringPayment.count({ where: { id: { in: ids('CAT') }, event: { companyId, branchId } } }) : 0,
            ids('DEP').length ? db.bankDeposit.count({ where: { id: { in: ids('DEP') }, companyId, ...this.depositBranchWhere(branchId) } }) : 0,
        ]);
        if (pos !== ids('POS').length || cat !== ids('CAT').length || dep !== ids('DEP').length) {
            throw new Error('La conciliación incluye movimientos de otra sucursal');
        }
    }

    /** El cierre congela la cuenta para toda la empresa: sólo usuarios con alcance de empresa. */
    static assertCompanyWide(branchId?: number) {
        if (branchId !== undefined) throw new Error('El cierre y la reapertura de períodos bancarios requieren alcance de empresa (sin filtro de sucursal)');
    }

    static async closePeriod(companyId: number, userId: number, p: PeriodRef, input: { bankTotal?: unknown; bankBalance?: unknown; notes?: unknown; bankOnlyLines?: unknown; statementImported?: unknown }, branchId?: number) {
        this.assertCompanyWide(branchId);
        const bankTotal = optionalMoney(input.bankTotal, 'Total según estado de cuenta');
        const bankBalance = optionalMoney(input.bankBalance, 'Saldo final según banco');
        const bankOnlyLines = Array.isArray(input.bankOnlyLines) ? sanitizeLines(input.bankOnlyLines as StatementLine[]).slice(0, 500) : [];
        // La instantánea se arma fuera de la transacción: el candado de Company bloquea inserciones con FK a
        // Company (pedidos, bitácora) y no debe sostenerse durante la carga del workspace. Tras tomarlo se
        // comprueba que ninguna conciliación, cierre o configuración haya cambiado entre tanto.
        const version = await this.reconVersion(prisma, companyId);
        const ws = await this.loadWorkspace(companyId, p, branchId);
        if (ws.closed) throw new Error('El período ya está cerrado');
        const snapshot: CloseSnapshot = {
            bankAccount: p.bankAccount,
            period: ws.period.key,
            branchId: branchId ?? null,
            bankTotal,
            bankBalance,
            notes: typeof input.notes === 'string' ? input.notes.trim().slice(0, 1000) || null : null,
            summary: ws.summary,
            bankOnlyLines,
            statementImported: input.statementImported === true,
            matchedGroups: ws.matched.length,
            detail: reportDetail(ws, SNAPSHOT_MAX_PENDING, SNAPSHOT_MAX_MATCHED),
        };
        return prisma.$transaction(async (tx: Prisma.TransactionClient) => {
            await this.lockCompany(tx, companyId);
            if (await this.reconVersion(tx, companyId) !== version) {
                throw new Error('La conciliación cambió mientras se cerraba el período; revise y vuelva a intentarlo');
            }
            await this.assertPeriodOpen(tx, companyId, p);
            const actor = await tx.user.findFirst({ where: { id: userId, companyId, status: 'ACTIVE' }, select: { id: true } });
            if (!actor) throw new Error('Usuario no válido para esta empresa');
            await tx.auditLog.create({
                data: { companyId, userId, entityType: PERIOD_ENTITY, entityId: p.year * 100 + p.month, action: 'CREATE', details: snapshot as unknown as Prisma.InputJsonValue },
            });
            return { closed: true, period: ws.period.key, bankAccount: p.bankAccount };
        }, TX_OPTIONS);
    }

    /** Id del último evento de conciliación/cierre/configuración de la empresa (detecta cambios concurrentes). */
    static async reconVersion(db: Db, companyId: number): Promise<number> {
        const last = await db.auditLog.findFirst({
            where: { companyId, entityType: { in: [...Object.values(MATCH_ENTITY), PERIOD_ENTITY, CONFIG_ENTITY] } },
            orderBy: { id: 'desc' },
            select: { id: true },
        });
        return last?.id ?? 0;
    }

    static async reopenPeriod(companyId: number, userId: number, p: PeriodRef, reason: unknown, branchId?: number) {
        this.assertCompanyWide(branchId);
        const why = typeof reason === 'string' ? reason.trim() : '';
        if (!why) throw new Error('El motivo de reapertura es obligatorio');
        return prisma.$transaction(async (tx: Prisma.TransactionClient) => {
            await this.lockCompany(tx, companyId);
            const close = await this.getPeriodClose(tx, companyId, p);
            if (!close) throw new Error('El período no está cerrado');
            await tx.auditLog.create({
                data: { companyId, userId, entityType: PERIOD_ENTITY, entityId: p.year * 100 + p.month, action: 'REVERSE', details: { bankAccount: p.bankAccount, period: this.periodKey(p), reason: why.slice(0, 500) } },
            });
            return { reopened: true };
        }, TX_OPTIONS);
    }

    // ------------------------------------------------------------ import / export

    static parseStatementFile(fileName: unknown, contentBase64: unknown): Promise<ParsedStatement> {
        return parseStatementFile(fileName, contentBase64);
    }

    /**
     * Datos del reporte. Con el período cerrado, resumen y detalle salen de la
     * instantánea de cierre (que es de toda la empresa), así que exportarlo
     * requiere alcance de empresa. Cierres anteriores sin detalle usan el
     * detalle en vivo con una advertencia.
     */
    static async buildReport(companyId: number, p: PeriodRef, input: { bankTotal?: unknown; bankBalance?: unknown; bankOnlyLines?: unknown; statementImported?: unknown }, branchId?: number) {
        const ws = await this.loadWorkspace(companyId, p, branchId);
        const snap = ws.closed?.details;
        if (snap && branchId !== undefined) {
            throw new Error('Exportar un período cerrado requiere alcance de empresa (sin filtro de sucursal): el cierre resume toda la empresa');
        }
        const bankTotal = snap ? snap.bankTotal : optionalMoney(input.bankTotal, 'Total según estado de cuenta');
        const bankBalance = snap ? snap.bankBalance : optionalMoney(input.bankBalance, 'Saldo final según banco');
        const bankOnlyLines = snap ? snap.bankOnlyLines : (Array.isArray(input.bankOnlyLines) ? sanitizeLines(input.bankOnlyLines as StatementLine[]).slice(0, 500) : []);
        const summary = snap ? snap.summary : ws.summary;
        const statementImported = snap ? snap.statementImported === true : input.statementImported === true;
        const detail = snap?.detail ?? reportDetail(ws, Infinity, Infinity);
        const detailNote = !snap ? null
            : !snap.detail ? 'Detalle en vivo: este cierre no guardó el detalle y puede no cuadrar con el resumen'
                : snap.detail.truncated ? `Detalle al cierre (truncado a ${SNAPSHOT_MAX_PENDING} pendientes y ${SNAPSHOT_MAX_MATCHED} conciliaciones)`
                    : 'Detalle al cierre';
        return { ws, summary, bankTotal, bankBalance, bankOnlyLines, detail, detailNote, totals: computeTotals(summary, bankTotal, bankOnlyLines, statementImported, bankBalance) };
    }

    static async exportExcel(companyId: number, p: PeriodRef, input: Record<string, unknown>, branchId?: number): Promise<Buffer> {
        const r = await this.buildReport(companyId, p, input, branchId);
        const wb = new ExcelJS.Workbook();
        wb.created = new Date();
        const title = `Conciliación bancaria ${p.bankAccount} — ${r.ws.period.key}`;

        const sum = wb.addWorksheet('Resumen');
        sum.columns = [{ width: 48 }, { width: 18 }];
        sum.addRow([title]).font = { bold: true, size: 14 };
        sum.addRow([r.ws.closed ? `Período cerrado el ${r.ws.closed.closedAt.toISOString().slice(0, 10)} por ${r.ws.closed.closedBy ?? '—'}` : 'Período abierto (vista preliminar)']);
        if (r.detailNote) sum.addRow([r.detailNote]);
        sum.addRow([]);
        for (const [label, value] of reportSummaryRows(r)) {
            const row = sum.addRow([label, value]);
            if (typeof value === 'number') row.getCell(2).numFmt = '#,##0.00';
        }

        const addSheet = (name: string, header: string[], rows: Array<Array<string | number | null>>, moneyCols: number[]) => {
            const ws = wb.addWorksheet(name);
            ws.addRow(header).font = { bold: true };
            rows.forEach((row) => ws.addRow(row));
            ws.columns.forEach((c, i) => { c.width = moneyCols.includes(i + 1) ? 16 : 24; if (moneyCols.includes(i + 1)) c.numFmt = '#,##0.00'; });
        };
        addSheet('Conciliados', ['Fecha banco', 'Referencia banco / voucher', 'Partidas', 'Monto sistema', 'Monto banco', 'Diferencia', 'Modo', 'Usuario', 'Nota'],
            r.detail.matched.map((g) => [g.bankDate, g.bankRef, g.items, g.systemAmount, g.bankAmount, g.difference, g.mode === 'AUTO' ? 'Sugerido' : 'Manual', g.matchedBy ?? '', g.note ?? '']),
            [4, 5, 6]);
        addSheet('En tránsito', ['Fecha', 'Origen', 'Descripción', 'Referencia', 'Monto', 'Arrastre'],
            r.detail.pending.map((i) => [i.dateKey, kindLabel(i.kind), i.description, i.reference ?? '', i.amount, i.carriedOver ? 'Sí' : 'No']), [5]);
        addSheet('Solo en banco', ['Fecha', 'Referencia', 'Descripción', 'Monto'],
            r.bankOnlyLines.map((l) => [l.date, l.reference ?? '', l.description, l.amount]), [4]);

        const buffer = await wb.xlsx.writeBuffer();
        return Buffer.isBuffer(buffer) ? buffer : Buffer.from(buffer);
    }

    static async exportPdf(companyId: number, p: PeriodRef, input: Record<string, unknown>, branchId?: number): Promise<Buffer> {
        const r = await this.buildReport(companyId, p, input, branchId);
        const doc = new jsPDF();
        const margin = 14;
        doc.setFontSize(15); doc.text('Conciliacion bancaria', margin, 16);
        doc.setFontSize(10);
        doc.text(`Cuenta: ${asciiSafe(p.bankAccount)}   Periodo: ${r.ws.period.key}`, margin, 23);
        doc.text(r.ws.closed ? `Cerrado el ${r.ws.closed.closedAt.toISOString().slice(0, 10)} por ${asciiSafe(r.ws.closed.closedBy ?? '-')}` : 'Periodo abierto (vista preliminar)', margin, 29);
        let y = 34;
        if (r.detailNote) { doc.text(asciiSafe(r.detailNote), margin, 35); y = 40; }
        const fmt = (v: unknown) => typeof v === 'number' ? v.toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 }) : String(v ?? '');
        autoTable(doc, {
            startY: y, margin: { left: margin, right: margin }, theme: 'plain',
            body: reportSummaryRows(r).map(([l, v]) => [asciiSafe(l), fmt(v)]),
            columnStyles: { 1: { halign: 'right' } },
        });
        const next = () => (doc as jsPDF & { lastAutoTable: { finalY: number } }).lastAutoTable.finalY + 8;
        autoTable(doc, {
            startY: next(), margin: { left: margin, right: margin }, theme: 'striped', headStyles: { fillColor: [31, 41, 55] },
            head: [['Fecha banco', 'Ref. / voucher', 'Partidas', 'Sistema', 'Banco', 'Dif.']],
            body: r.detail.matched.map((g) => [g.bankDate, asciiSafe(g.bankRef), String(g.itemsCount), fmt(g.systemAmount), fmt(g.bankAmount), fmt(g.difference)]),
            columnStyles: { 3: { halign: 'right' }, 4: { halign: 'right' }, 5: { halign: 'right' } },
        });
        autoTable(doc, {
            startY: next(), margin: { left: margin, right: margin }, theme: 'striped', headStyles: { fillColor: [146, 64, 14] },
            head: [['Fecha', 'Origen', 'Partida en transito', 'Referencia', 'Monto']],
            body: r.detail.pending.map((i) => [i.dateKey, asciiSafe(kindLabel(i.kind)), asciiSafe(i.description), asciiSafe(i.reference ?? ''), fmt(i.amount)]),
            columnStyles: { 4: { halign: 'right' } },
        });
        if (r.bankOnlyLines.length) {
            autoTable(doc, {
                startY: next(), margin: { left: margin, right: margin }, theme: 'striped', headStyles: { fillColor: [30, 64, 175] },
                head: [['Fecha', 'Referencia', 'Solo en banco', 'Monto']],
                body: r.bankOnlyLines.map((l) => [l.date, asciiSafe(l.reference ?? ''), asciiSafe(l.description), fmt(l.amount)]),
                columnStyles: { 3: { halign: 'right' } },
            });
        }
        return Buffer.from(doc.output('arraybuffer'));
    }
}

interface MatchedGroupView {
    group: string; mode: string; bankLine: BankLineSnapshot | null; voucher: string | null; note: string | null;
    matchedAt: Date; matchedBy: string | null; systemAmount: number; bankAmount: number; difference: number;
    items: Array<{ key: string; source: SystemSource; id: number; dateKey: string; amount: number; reference: string | null; description: string; kind: string }>;
}

const sourceOf = (entityType: string): SystemSource | null =>
    (Object.keys(MATCH_ENTITY) as SystemSource[]).find((s) => MATCH_ENTITY[s] === entityType) ?? null;

/** Detalle de partidas (en tránsito y conciliadas) del reporte, acotado para la instantánea de cierre. */
export function reportDetail(
    ws: { pending: Array<{ dateKey: string; kind: string; description: string; reference: string | null; amount: number; carriedOver: boolean }>; matched: MatchedGroupView[] },
    maxPending: number,
    maxMatched: number,
): SnapshotDetail {
    return {
        pending: ws.pending.slice(0, maxPending).map((i) => ({
            dateKey: i.dateKey, kind: i.kind, description: i.description.slice(0, 200), reference: i.reference, amount: i.amount, carriedOver: i.carriedOver,
        })),
        matched: ws.matched.slice(0, maxMatched).map((g) => ({
            bankDate: g.bankLine?.date ?? '',
            bankRef: g.bankLine?.reference || g.voucher || '',
            items: g.items.map((i) => `${i.description} (${i.dateKey})`).join('; ').slice(0, 500),
            itemsCount: g.items.length,
            systemAmount: g.systemAmount, bankAmount: g.bankAmount, difference: g.difference,
            mode: g.mode, matchedBy: g.matchedBy, note: g.note,
        })),
        truncated: ws.pending.length > maxPending || ws.matched.length > maxMatched,
    };
}

export interface CloseSnapshot {
    bankAccount: string;
    period: string;
    branchId: number | null;
    bankTotal: number | null;
    bankBalance: number | null;
    notes: string | null;
    summary: WorkspaceSummary;
    bankOnlyLines: StatementLine[];
    /** true si las partidas solo-banco vienen detalladas de un estado de cuenta importado. */
    statementImported?: boolean;
    matchedGroups: number;
    /** Detalle de partidas al cierre (ausente en cierres anteriores a este cambio). */
    detail?: SnapshotDetail;
}

type ReportSummary = CloseSnapshot['summary'];
export interface WorkspaceSummary {
    systemTotal: number; systemCount: number; matchedSystem: number; matchedBank: number; matchDifferences: number;
    inTransit: number; inTransitCount: number; carriedOverPending: number; carriedOverMatched: number;
    matchedElsewhere: number; matchedOtherPeriod?: number; matchedCount: number; pendingCount: number; reconciledPercent: number;
    byKind: Array<{ kind: 'CARD' | 'BANK_TRANSFER' | 'DEPOSIT'; system: number; pending: number }>;
}

/**
 * Totales del resumen. Identidad usada:
 *   banco − sistema = (−) en tránsito (−) conciliadas en otro período (+) conciliadas de períodos anteriores
 *                     (+) solo en banco (±) diferencias de emparejamiento (+) sin explicar.
 * "Solo en banco" sólo está detallado si se importó el estado de cuenta (líneas
 * sin conciliar); con un total escrito a mano es un residuo y no hay "sin explicar".
 *
 * Saldo conciliado (lo que el sistema debería mostrar al cierre del período):
 *   saldo según banco (+) partidas en tránsito (del período, arrastradas y las
 *   acreditadas en un período posterior) (−) solo en banco (−) diferencias de
 *   emparejamiento. Sólo con estado de cuenta importado (solo-banco detallado).
 */
export function computeTotals(summary: ReportSummary, bankTotal: number | null, bankOnlyLines: StatementLine[], statementImported: boolean, bankBalance: number | null = null) {
    const matchedOtherPeriod = summary.matchedOtherPeriod ?? 0;
    const bankOnly = statementImported
        ? sumCents(bankOnlyLines.map((l) => l.amount))
        : bankTotal === null ? 0 : round2(bankTotal - summary.matchedBank);
    const difference = bankTotal === null ? null : round2(bankTotal - summary.systemTotal);
    const explained = round2(-summary.inTransit - matchedOtherPeriod + summary.carriedOverMatched + bankOnly + summary.matchDifferences);
    const unexplained = difference === null || !statementImported ? null : round2(difference - explained);
    const transitForBalance = round2(summary.inTransit + summary.carriedOverPending + matchedOtherPeriod);
    const adjustedBalance = bankBalance === null || !statementImported ? null : round2(bankBalance + transitForBalance - bankOnly - summary.matchDifferences);
    return { bankOnly, bankOnlyDetailed: statementImported, difference, explained, unexplained, adjustedBalance };
}

function reportSummaryRows(r: { summary: ReportSummary; bankTotal: number | null; bankBalance: number | null; totals: ReturnType<typeof computeTotals> }): Array<[string, number | string]> {
    const s = r.summary;
    return [
        ['Saldo final según estado de cuenta', r.bankBalance ?? 'No informado'],
        ['Total movimientos según banco (período)', r.bankTotal ?? 'No informado'],
        ['Movimientos bancarizables según sistema (período)', s.systemTotal],
        ['Diferencia banco − sistema', r.totals.difference ?? 'Sin total del banco'],
        ['(−) Partidas en tránsito del período', s.inTransit],
        ['(−) Conciliadas en otro período', s.matchedOtherPeriod ?? 0],
        ['(+) Conciliadas de períodos anteriores', s.carriedOverMatched],
        [r.totals.bankOnlyDetailed ? '(+) Partidas solo en banco' : '(+) Solo en banco (sin detallar, estado de cuenta no importado)', r.totals.bankOnly],
        ['(±) Diferencias en emparejamientos (comisiones)', s.matchDifferences],
        ['Diferencia sin explicar', r.totals.unexplained ?? (r.bankTotal === null ? 'Sin total del banco' : 'Requiere estado de cuenta importado')],
        ['Saldo conciliado (banco + en tránsito − solo en banco − comisiones)', r.totals.adjustedBalance ?? (r.bankBalance === null ? 'Sin saldo del banco' : 'Requiere estado de cuenta importado')],
        ['Porcentaje conciliado (partidas)', `${s.reconciledPercent}%`],
        ['Partidas conciliadas / pendientes', `${s.matchedCount} / ${s.pendingCount}`],
        ['Pendientes arrastradas de períodos anteriores', s.carriedOverPending],
    ];
}

/**
 * Clave de fecha de un depósito: el formulario envía la fecha como medianoche
 * UTC (fecha sin hora); en ese caso se usa la fecha UTC para no correrla un día
 * hacia atrás en zonas negativas. Con hora real se usa la zona de la empresa.
 */
export function depositDateKey(date: Date, timeZone: string): string {
    const isDateOnly = date.getUTCHours() === 0 && date.getUTCMinutes() === 0 && date.getUTCSeconds() === 0 && date.getUTCMilliseconds() === 0;
    return isDateOnly ? date.toISOString().slice(0, 10) : zonedDateKey(date, timeZone);
}

function kindLabel(kind: string) {
    return kind === 'CARD' ? 'Tarjeta' : kind === 'BANK_TRANSFER' ? 'Transferencia' : 'Depósito de caja';
}

function asciiSafe(s: string) {
    return s.normalize('NFD').replace(/[̀-ͯ]/g, '').replace(/[−–—]/g, '-').replace(/[^\x20-\x7E]/g, '');
}

function optionalMoney(value: unknown, label: string): number | null {
    if (value === null || value === undefined || value === '') return null;
    const n = Number(value);
    if (!Number.isFinite(n) || Math.abs(n) > 1e12) throw new Error(`${label} inválido`);
    return toCents(n) / 100;
}

export function sanitizeLine(line: Partial<BankLineSnapshot>): BankLineSnapshot {
    const date = String(line?.date ?? '');
    if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) throw new Error('Fecha de línea bancaria inválida');
    const amount = Number(line?.amount);
    if (!Number.isFinite(amount) || toCents(amount) === 0) throw new Error('Monto de línea bancaria inválido');
    return {
        date,
        amount: toCents(amount) / 100,
        reference: line?.reference ? String(line.reference).slice(0, 100) : null,
        description: String(line?.description ?? '').slice(0, 200),
    };
}

export function sanitizeLines(lines: StatementLine[]): StatementLine[] {
    if (!Array.isArray(lines)) return [];
    if (lines.length > 2000) throw new Error('Máximo 2000 líneas de estado de cuenta');
    return lines.map((l, i) => ({ id: String(l?.id ?? `L${i + 1}`).slice(0, 20), ...sanitizeLine(l) }));
}

export async function parseStatementFile(fileName: unknown, contentBase64: unknown): Promise<ParsedStatement> {
    const name = String(fileName ?? '').toLowerCase();
    if (typeof contentBase64 !== 'string' || !contentBase64) throw new Error('Archivo vacío');
    const buffer = Buffer.from(contentBase64.replace(/^data:[^,]*,/, ''), 'base64');
    if (buffer.length === 0) throw new Error('Archivo vacío');
    if (name.endsWith('.csv') || name.endsWith('.txt')) {
        // Muchos bancos exportan CSV en Windows-1252/Latin-1: si UTF-8 no decodifica, se reintenta.
        let text = buffer.toString('utf8');
        if (text.includes(String.fromCharCode(0xfffd))) text = buffer.toString('latin1');
        return rowsToStatementLines(parseCsv(text));
    }
    if (name.endsWith('.xlsx')) {
        const wb = new ExcelJS.Workbook();
        await wb.xlsx.load(buffer as unknown as ArrayBuffer);
        const sheet = wb.worksheets[0];
        if (!sheet) throw new Error('El libro no tiene hojas');
        const rows: unknown[][] = [];
        sheet.eachRow({ includeEmpty: false }, (row) => {
            const values = Array.isArray(row.values) ? row.values.slice(1) : [];
            rows.push(values as unknown[]);
        });
        return rowsToStatementLines(rows);
    }
    throw new Error('Formato no soportado: use CSV o Excel (.xlsx)');
}
