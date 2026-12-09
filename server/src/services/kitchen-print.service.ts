import crypto from 'node:crypto';
import { KitchenPrintJob, KitchenPrintJobStatus, OrderStatus, Prisma } from '@prisma/client';
import prisma from '../utils/prisma';
import { transactionWithP2034Retry } from '../utils/transaction-retry';
// Only referenced inside method bodies: order.service will import this module
// too (Tasks 5/6), and a top-level use would break on the import cycle.
import { OrderService } from './order.service';
import type {
    KitchenNotice,
    KitchenNoticeKind,
    KitchenNoticeLine,
    KitchenPrintPayload,
    KitchenTicket
} from '../types/kitchen-print';

/** A claim older than this may be taken over by another tablet (spec §5.5). */
export const KITCHEN_PRINT_CLAIM_LEASE_MS = 120_000;
/** BranchSettingOverride name holding the ISO instant auto-print was enabled. */
export const KITCHEN_AUTO_PRINT_SINCE_SETTING = 'kitchen.autoPrintSince';

export type KitchenPrintClaimResult =
    | { claimed: true; token: string; payload: KitchenPrintPayload }
    | { claimed: false };

/** COMANDA job as seen by the locking read itself (current read, never a stale snapshot). */
export interface LockedComandaJob {
    id: number;
    companyId: number;
    kitchenBatchId: number | null;
    status: KitchenPrintJobStatus;
    hasSnapshot: boolean;
}

/** The batch has no live lines left: nothing to print (routes map it to 409). */
export class KitchenPrintEmptyError extends Error {
    constructor() {
        super('La tanda no tiene líneas para imprimir');
        this.name = 'KitchenPrintEmptyError';
    }
}

const NOT_CLAIMED: KitchenPrintClaimResult = { claimed: false };
const TAKEAWAY_TABLE = 'PARA LLEVAR';
const SKIPPED_ORDER_STATUSES: OrderStatus[] = ['CANCELLED', 'DELIVERED'];

type SettingReader = Pick<Prisma.TransactionClient, 'branchSettingOverride'>;

function newClaimToken(): string {
    return crypto.randomBytes(24).toString('hex');
}

function orderNumber(orderId: number): string {
    return orderId.toString().padStart(6, '0');
}

function asJson(value: KitchenTicket | KitchenNotice): Prisma.InputJsonValue {
    return value as unknown as Prisma.InputJsonValue;
}

function isObject(value: unknown): value is Record<string, unknown> {
    return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/**
 * Kitchen print jobs (spec §5.5): one COMANDA per KitchenBatch plus notices
 * (ANULACION / CANCELACION / CAMBIO_MESA), claimed by the kitchen tablet with
 * an expiring lease and confirmed with the claim token.
 *
 * Lock order everywhere: Table -> Order -> KitchenPrintJob. The `record*`
 * helpers run inside the caller's business transaction, which must already
 * hold the Order lock (taken as its first statement); they then lock the
 * order's COMANDA jobs. "The comanda went out" == the job has ticketSnapshot.
 */
export class KitchenPrintService {
    static async createComandaJob(
        tx: Prisma.TransactionClient,
        a: { companyId: number; branchId: number; orderId: number; kitchenBatchId: number }
    ): Promise<void> {
        await tx.kitchenPrintJob.create({
            data: {
                companyId: a.companyId,
                branchId: a.branchId,
                orderId: a.orderId,
                kitchenBatchId: a.kitchenBatchId,
                kind: 'COMANDA',
                status: 'PENDING'
            }
        });
    }

    /**
     * Locks the order's COMANDA jobs and returns what callers decide on from
     * the locking read itself: InnoDB answers FOR UPDATE with the latest
     * committed row, so `hasSnapshot` is current even if the caller's
     * REPEATABLE READ view was created earlier in its transaction.
     */
    static async lockOrderJobs(tx: Prisma.TransactionClient, orderId: number): Promise<LockedComandaJob[]> {
        const rows = await tx.$queryRaw<Array<{
            id: unknown; companyId: unknown; kitchenBatchId: unknown; status: unknown; hasSnapshot: unknown;
        }>>`SELECT id, companyId, kitchenBatchId, status, (ticketSnapshot IS NOT NULL) AS hasSnapshot FROM \`KitchenPrintJob\` WHERE orderId = ${orderId} AND kind = 'COMANDA' ORDER BY id FOR UPDATE`;
        return (Array.isArray(rows) ? rows : []).map((row) => ({
            id: Number(row.id),
            companyId: Number(row.companyId),
            kitchenBatchId: row.kitchenBatchId == null ? null : Number(row.kitchenBatchId),
            status: String(row.status) as KitchenPrintJobStatus,
            hasSnapshot: Number(row.hasSnapshot) === 1
        }));
    }

    static hasPaperOut(job: Pick<KitchenPrintJob, 'ticketSnapshot'> | Pick<LockedComandaJob, 'hasSnapshot'>): boolean {
        return 'hasSnapshot' in job ? job.hasSnapshot : job.ticketSnapshot != null;
    }

    /** ANULACION notice, only when the line's COMANDA already went out (otherwise its snapshot will exclude the line). */
    static async recordVoid(
        tx: Prisma.TransactionClient,
        a: {
            companyId: number;
            orderId: number;
            kitchenBatchId: number;
            line: KitchenNoticeLine;
            actorName: string;
            reason: string | null;
            /** Line with a seat that came from another table: its number is read only when a notice is written. */
            seatOriginTableId?: number | null;
        }
    ): Promise<void> {
        const jobs = await this.companyJobs(tx, a.companyId, a.orderId);
        const comanda = jobs.find((job) => job.kitchenBatchId === a.kitchenBatchId);
        if (!comanda || !this.hasPaperOut(comanda)) return;
        let line = a.line;
        if (a.seatOriginTableId != null) {
            const origin = await tx.table.findFirst({ where: { id: a.seatOriginTableId, companyId: a.companyId }, select: { number: true } });
            line = { ...line, originTableNumber: origin?.number ?? null };
        }
        await this.createNotice(tx, a.companyId, a.orderId, 'ANULACION', {
            actor: a.actorName,
            reason: a.reason,
            lines: [line]
        });
    }

    /**
     * Unprinted COMANDA jobs become SKIPPED. The kitchen is told only if some
     * comanda already went out and some batch is not RELEASED yet. Must run
     * before the caller changes the order's batches.
     */
    static async recordCancel(
        tx: Prisma.TransactionClient,
        a: { companyId: number; orderId: number; actorName: string; reason: string | null }
    ): Promise<void> {
        const jobs = await this.companyJobs(tx, a.companyId, a.orderId);
        const unsentIds = jobs
            .filter((job) => job.status === 'PENDING' && !this.hasPaperOut(job))
            .map((job) => job.id);
        if (unsentIds.length > 0) {
            await tx.kitchenPrintJob.updateMany({
                where: { id: { in: unsentIds }, status: 'PENDING' },
                data: { status: 'SKIPPED' }
            });
        }
        if (!jobs.some((job) => this.hasPaperOut(job))) return;
        const openBatches = await tx.kitchenBatch.count({ where: { orderId: a.orderId, status: { not: 'RELEASED' } } });
        if (openBatches === 0) return;
        await this.createNotice(tx, a.companyId, a.orderId, 'CANCELACION', {
            actor: a.actorName,
            reason: a.reason,
            lines: []
        });
    }

    /** CAMBIO_MESA notice for a full transfer once any comanda of the order went out. Tables are display numbers. */
    static async recordFullTransfer(
        tx: Prisma.TransactionClient,
        a: { companyId: number; orderId: number; fromTable: string; toTable: string; actorName: string }
    ): Promise<void> {
        const jobs = await this.companyJobs(tx, a.companyId, a.orderId);
        if (!jobs.some((job) => this.hasPaperOut(job))) return;
        await this.createNotice(tx, a.companyId, a.orderId, 'CAMBIO_MESA', {
            table: a.toTable,
            fromTable: a.fromTable,
            toTable: a.toTable,
            actor: a.actorName,
            reason: null,
            lines: []
        });
    }

    /** PENDING jobs since kitchenAutoPrintSince, oldest first; empty while auto-print is off. */
    static async pending(companyId: number, branchId: number): Promise<{ id: number; createdAt: Date }[]> {
        const since = await this.autoPrintSince(companyId, branchId);
        if (!since) return [];
        return prisma.kitchenPrintJob.findMany({
            where: { companyId, branchId, status: 'PENDING', createdAt: { gte: since } },
            orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
            select: { id: true, createdAt: true }
        });
    }

    /**
     * `testHooks.afterLock` is for concurrency tests only (never passed by the
     * API): it runs while the Table -> Order -> job locks are held, before any
     * read, so a test can hold the locks open deterministically. It may run
     * again if the transaction is replayed after a deadlock.
     */
    static async claim(
        companyId: number,
        branchId: number,
        jobId: number,
        testHooks?: { afterLock?: () => Promise<void> }
    ): Promise<KitchenPrintClaimResult> {
        // Order id read with the global client, outside the transaction (same
        // reason as OrderService.readOrderTableIdOutsideTransaction): the first
        // statement through tx must be a locking read.
        const preflight = await prisma.kitchenPrintJob.findFirst({
            where: { id: jobId, companyId, branchId },
            select: { orderId: true }
        });
        if (!preflight) return NOT_CLAIMED;
        const orderId = preflight.orderId;

        return transactionWithP2034Retry(async (tx) => {
            await OrderService.lockTableThenOrder(tx, companyId, orderId);
            await tx.$queryRaw`SELECT id FROM \`KitchenPrintJob\` WHERE id = ${jobId} AND companyId = ${companyId} FOR UPDATE`;
            if (testHooks?.afterLock) await testHooks.afterLock();

            const job = await tx.kitchenPrintJob.findFirst({ where: { id: jobId, companyId } });
            if (!job || job.orderId !== orderId || job.branchId !== branchId || job.status !== 'PENDING') {
                return NOT_CLAIMED;
            }
            const order = await tx.order.findFirst({
                where: { id: orderId, companyId },
                select: { branchId: true, status: true }
            });
            if (!order || order.branchId !== branchId) return NOT_CLAIMED;
            const since = await this.readAutoPrintSince(tx, companyId, branchId);
            if (!since || job.createdAt.getTime() < since.getTime()) return NOT_CLAIMED;
            const now = new Date();
            if (job.printClaimedAt && now.getTime() - job.printClaimedAt.getTime() <= KITCHEN_PRINT_CLAIM_LEASE_MS) {
                return NOT_CLAIMED;
            }

            let payload: KitchenPrintPayload;
            let freshSnapshot: KitchenTicket | null = null;
            if (job.kind === 'COMANDA') {
                if (this.hasPaperOut(job)) {
                    // Re-claim after a failed/hung print: same snapshot, but never for
                    // food already served or cancelled (first-claim rules, minus content).
                    if (!(await this.comandaStillLive(tx, job, order.status))) {
                        await tx.kitchenPrintJob.update({ where: { id: job.id }, data: { status: 'SKIPPED' } });
                        return NOT_CLAIMED;
                    }
                    payload = { kind: 'COMANDA', ticket: job.ticketSnapshot as unknown as KitchenTicket };
                } else {
                    const ticket = await this.comandaTicketOrNull(tx, job, order.status);
                    if (!ticket) {
                        await tx.kitchenPrintJob.update({ where: { id: job.id }, data: { status: 'SKIPPED' } });
                        return NOT_CLAIMED;
                    }
                    freshSnapshot = ticket;
                    payload = { kind: 'COMANDA', ticket };
                }
            } else {
                if (!isObject(job.payload)) {
                    // A notice without payload can never be printed.
                    await tx.kitchenPrintJob.update({ where: { id: job.id }, data: { status: 'SKIPPED' } });
                    return NOT_CLAIMED;
                }
                payload = { kind: job.kind, notice: job.payload as unknown as KitchenNotice };
            }

            const token = newClaimToken();
            await tx.kitchenPrintJob.update({
                where: { id: job.id },
                data: {
                    printClaimToken: token,
                    printClaimedAt: now,
                    ...(freshSnapshot ? { ticketSnapshot: asJson(freshSnapshot) } : {})
                }
            });
            return { claimed: true as const, token, payload };
        });
    }

    /**
     * The claimant could not print: its lease ends now so another device can
     * claim the job at once instead of waiting 2 minutes. Token-gated and
     * idempotent; the token is kept, so a late confirm from the same device
     * still works until someone else claims the job.
     */
    static async release(companyId: number, jobId: number, token: string): Promise<boolean> {
        if (!token) return false;
        const result = await prisma.kitchenPrintJob.updateMany({
            where: { id: jobId, companyId, printClaimToken: token, status: 'PENDING' },
            data: { printClaimedAt: null }
        });
        return result.count === 1;
    }

    /** PRINTED when the token matches and the job is still PENDING, even after the lease expired. */
    static async confirm(companyId: number, jobId: number, token: string): Promise<boolean> {
        if (!token) return false;
        const result = await prisma.kitchenPrintJob.updateMany({
            where: { id: jobId, companyId, printClaimToken: token, status: 'PENDING' },
            data: { status: 'PRINTED', printedAt: new Date() }
        });
        return result.count === 1;
    }

    /**
     * Reprint of a batch's comanda (same lock order as claim). Batches from
     * before the migration get a PRINTED job; the first reprint freezes the
     * snapshot; a still PENDING job is claimed regardless of its lease so the
     * tablet can confirm it and the automatic cycle does not print it again.
     * PRINTED and SKIPPED jobs return token null. A batch with no live lines
     * throws KitchenPrintEmptyError (a PENDING job is SKIPPED first) and never
     * gets an empty snapshot.
     */
    static async reprintBatch(
        companyId: number,
        branchId: number,
        batchId: number
    ): Promise<{ jobId: number; payload: KitchenPrintPayload; token: string | null }> {
        const preflight = await prisma.kitchenBatch.findFirst({
            where: { id: batchId, companyId, branchId },
            select: { orderId: true }
        });
        if (!preflight) throw new Error('Tanda de cocina no encontrada');
        const orderId = preflight.orderId;

        const result = await transactionWithP2034Retry(async (tx) => {
            await OrderService.lockTableThenOrder(tx, companyId, orderId);
            const jobs = await this.lockOrderJobs(tx, orderId);
            const batch = await tx.kitchenBatch.findFirst({
                where: { id: batchId, companyId },
                select: { orderId: true, branchId: true }
            });
            if (!batch || batch.branchId !== branchId) throw new Error('Tanda de cocina no encontrada');
            if (batch.orderId !== orderId) {
                throw new Prisma.PrismaClientKnownRequestError(
                    'La tanda cambió de orden mientras se procesaba; reintente la operación',
                    { code: 'P2034', clientVersion: Prisma.prismaVersion.client }
                );
            }

            const now = new Date();
            const locked = jobs.find((candidate) => candidate.kitchenBatchId === batchId && candidate.companyId === companyId);
            if (!locked) {
                const ticket = await this.kitchenTicketForBatch(tx, batchId);
                if (ticket.items.length === 0) return { empty: true as const };
                const created = await tx.kitchenPrintJob.create({
                    data: {
                        companyId,
                        branchId,
                        orderId,
                        kitchenBatchId: batchId,
                        kind: 'COMANDA',
                        status: 'PRINTED',
                        ticketSnapshot: asJson(ticket),
                        printedAt: now
                    },
                    select: { id: true }
                });
                return { empty: false as const, jobId: created.id, payload: { kind: 'COMANDA' as const, ticket }, token: null };
            }

            let ticket: KitchenTicket | null = null;
            if (locked.hasSnapshot) {
                const stored = await tx.kitchenPrintJob.findUnique({ where: { id: locked.id }, select: { ticketSnapshot: true } });
                ticket = (stored?.ticketSnapshot ?? null) as unknown as KitchenTicket | null;
            }
            const data: Prisma.KitchenPrintJobUpdateInput = {};
            if (!ticket) {
                ticket = await this.kitchenTicketForBatch(tx, batchId);
                if (ticket.items.length === 0) {
                    // Nothing left to print: never freeze an empty comanda.
                    if (locked.status === 'PENDING') {
                        await tx.kitchenPrintJob.update({ where: { id: locked.id }, data: { status: 'SKIPPED' } });
                    }
                    return { empty: true as const };
                }
                data.ticketSnapshot = asJson(ticket);
            }
            let token: string | null = null;
            if (locked.status === 'PENDING') {
                token = newClaimToken();
                data.printClaimToken = token;
                data.printClaimedAt = now;
            }
            if (Object.keys(data).length > 0) {
                await tx.kitchenPrintJob.update({ where: { id: locked.id }, data });
            }
            return { empty: false as const, jobId: locked.id, payload: { kind: 'COMANDA' as const, ticket }, token };
        });
        // Thrown after commit so the SKIPPED write is kept.
        if (result.empty) throw new KitchenPrintEmptyError();
        return { jobId: result.jobId, payload: result.payload, token: result.token };
    }

    static async autoPrintSince(companyId: number, branchId: number): Promise<Date | null> {
        return this.readAutoPrintSince(prisma, companyId, branchId);
    }

    /**
     * Enables auto-print. An existing kitchen.autoPrintSince is kept (no write, no audit) so comandas still
     * PENDING are not dropped; only opts.reset moves it to now (jobs created before then stop printing).
     */
    static async enableAutoPrint(companyId: number, branchId: number, userId: number, opts?: { reset?: boolean }): Promise<Date> {
        const branch = await prisma.branch.findFirst({ where: { id: branchId, companyId }, select: { id: true } });
        if (!branch) throw new Error('Sucursal no encontrada');
        const since = new Date();
        const value = since.toISOString();
        let kept: Date | null = null;
        await prisma.$transaction(async (tx) => {
            const existing = await tx.branchSettingOverride.findUnique({
                where: { branchId_name: { branchId, name: KITCHEN_AUTO_PRINT_SINCE_SETTING } },
                select: { value: true }
            });
            if (existing && opts?.reset !== true) {
                const current = new Date(existing.value);
                if (!Number.isNaN(current.getTime())) {
                    kept = current;
                    return;
                }
            }
            await tx.branchSettingOverride.upsert({
                where: { branchId_name: { branchId, name: KITCHEN_AUTO_PRINT_SINCE_SETTING } },
                update: { value, updatedById: userId },
                create: { companyId, branchId, name: KITCHEN_AUTO_PRINT_SINCE_SETTING, value, updatedById: userId }
            });
            await tx.settingAudit.create({
                data: {
                    companyId,
                    branchId,
                    name: KITCHEN_AUTO_PRINT_SINCE_SETTING,
                    oldValue: existing?.value ?? null,
                    newValue: value,
                    userId
                }
            });
        });
        return kept ?? since;
    }

    /** Ticket of one batch: its live lines (quantity > 0, not voided), same sources as generateKitchenTicket; time = batch sentAt. */
    static async kitchenTicketForBatch(tx: Prisma.TransactionClient, batchId: number): Promise<KitchenTicket> {
        const batch = await tx.kitchenBatch.findUnique({
            where: { id: batchId },
            select: {
                sequence: true,
                sentAt: true,
                order: {
                    select: {
                        id: true,
                        tableId: true,
                        customerName: true,
                        table: { select: { number: true } },
                        user: { select: { name: true } }
                    }
                },
                items: {
                    where: { quantity: { gt: 0 }, voidedAt: null },
                    orderBy: { id: 'asc' },
                    select: {
                        quantity: true,
                        notes: true,
                        seat: true,
                        originTableId: true,
                        menuItem: { select: { name: true } },
                        modifiers: { orderBy: { id: 'asc' }, select: { name: true } }
                    }
                }
            }
        });
        if (!batch) throw new Error('Tanda de cocina no encontrada');
        const { order } = batch;

        const originIds = [...new Set(batch.items
            .map((item) => item.originTableId)
            .filter((id): id is number => id != null && id !== order.tableId))];
        const originTables = originIds.length > 0
            ? await tx.table.findMany({ where: { id: { in: originIds } }, select: { id: true, number: true } })
            : [];
        const tableNumbers = new Map(originTables.map((table) => [table.id, table.number]));

        return {
            orderNumber: orderNumber(order.id),
            table: order.table?.number || TAKEAWAY_TABLE,
            waiter: order.user?.name || '',
            time: batch.sentAt.toISOString(),
            batchSequence: batch.sequence,
            items: batch.items.map((item) => ({
                quantity: item.quantity,
                name: item.menuItem.name,
                modifiers: item.modifiers.map((modifier) => modifier.name),
                notes: item.notes || null,
                originTableNumber: item.originTableId != null && item.originTableId !== order.tableId
                    ? tableNumbers.get(item.originTableId) ?? null
                    : null,
                seat: item.seat ?? null
            })),
            notes: order.customerName ? `Cliente: ${order.customerName}` : null
        };
    }

    static async actorName(tx: Prisma.TransactionClient, userId?: number): Promise<string> {
        if (!userId) return 'Sistema';
        const user = await tx.user.findUnique({ where: { id: userId }, select: { name: true } });
        return user?.name || 'Sistema';
    }

    private static async companyJobs(tx: Prisma.TransactionClient, companyId: number, orderId: number) {
        const jobs = await this.lockOrderJobs(tx, orderId);
        return jobs.filter((job) => job.companyId === companyId);
    }

    /** Snapshot for an unprinted COMANDA, or null when it must be SKIPPED. */
    private static async comandaTicketOrNull(
        tx: Prisma.TransactionClient,
        job: KitchenPrintJob,
        orderStatus: OrderStatus
    ): Promise<KitchenTicket | null> {
        if (job.kitchenBatchId == null || !(await this.comandaStillLive(tx, job, orderStatus))) return null;
        const ticket = await this.kitchenTicketForBatch(tx, job.kitchenBatchId);
        return ticket.items.length > 0 ? ticket : null;
    }

    /** A COMANDA may still print: order not CANCELLED/DELIVERED and its batch exists and is not RELEASED. */
    private static async comandaStillLive(
        tx: Prisma.TransactionClient,
        job: KitchenPrintJob,
        orderStatus: OrderStatus
    ): Promise<boolean> {
        if (SKIPPED_ORDER_STATUSES.includes(orderStatus) || job.kitchenBatchId == null) return false;
        const batch = await tx.kitchenBatch.findFirst({
            where: { id: job.kitchenBatchId, orderId: job.orderId },
            select: { status: true }
        });
        return batch != null && batch.status !== 'RELEASED';
    }

    private static async readAutoPrintSince(db: SettingReader, companyId: number, branchId: number): Promise<Date | null> {
        const row = await db.branchSettingOverride.findFirst({
            where: { companyId, branchId, name: KITCHEN_AUTO_PRINT_SINCE_SETTING },
            select: { value: true }
        });
        if (!row) return null;
        const since = new Date(row.value);
        return Number.isNaN(since.getTime()) ? null : since;
    }

    private static async createNotice(
        tx: Prisma.TransactionClient,
        companyId: number,
        orderId: number,
        kind: KitchenNoticeKind,
        fields: Pick<KitchenNotice, 'actor' | 'reason' | 'lines'> & Partial<Pick<KitchenNotice, 'table' | 'fromTable' | 'toTable'>>
    ): Promise<void> {
        const order = await tx.order.findFirst({
            where: { id: orderId, companyId },
            select: { id: true, branchId: true, table: { select: { number: true } } }
        });
        if (!order) throw new Error('Orden no encontrada');
        const notice: KitchenNotice = {
            kind,
            orderNumber: orderNumber(order.id),
            table: fields.table ?? (order.table?.number || TAKEAWAY_TABLE),
            ...(fields.fromTable !== undefined ? { fromTable: fields.fromTable } : {}),
            ...(fields.toTable !== undefined ? { toTable: fields.toTable } : {}),
            at: new Date().toISOString(),
            actor: fields.actor,
            reason: fields.reason,
            lines: fields.lines
        };
        await tx.kitchenPrintJob.create({
            data: {
                companyId,
                branchId: order.branchId,
                orderId: order.id,
                kind,
                status: 'PENDING',
                payload: asJson(notice)
            }
        });
    }
}
