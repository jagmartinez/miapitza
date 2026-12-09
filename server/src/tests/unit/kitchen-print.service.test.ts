import { afterEach, beforeEach, describe, expect, it, jest } from '@jest/globals';
import prisma from '../../utils/prisma';
import { OrderService } from '../../services/order.service';
import { KITCHEN_PRINT_CLAIM_LEASE_MS, KitchenPrintEmptyError, KitchenPrintService } from '../../services/kitchen-print.service';
import type { KitchenNotice, KitchenTicket } from '../../types/kitchen-print';

afterEach(() => {
    jest.restoreAllMocks();
});

type Row = Record<string, unknown>;

const SINCE = new Date('2026-12-08T10:00:00Z');
const CREATED = new Date('2026-12-08T12:00:00Z');

function job(overrides: Row = {}): Row {
    return {
        id: 50,
        companyId: 1,
        branchId: 3,
        orderId: 41,
        kitchenBatchId: 7,
        kind: 'COMANDA',
        status: 'PENDING',
        payload: null,
        ticketSnapshot: null,
        printClaimToken: null,
        printClaimedAt: null,
        printedAt: null,
        createdAt: CREATED,
        ...overrides
    };
}

const snapshotTicket: KitchenTicket = {
    orderNumber: '000041',
    table: '5',
    waiter: 'Ana',
    time: '2026-12-08T11:58:00.000Z',
    batchSequence: 1,
    items: [{ quantity: 2, name: 'Pizza', modifiers: [], notes: null, originTableNumber: null }],
    notes: null
};

/** Order #41 (table #12 "5", branch 3), batch #7 (sequence 2) with one live line. */
function fakeTx(options: {
    jobs?: Row[];
    orderStatus?: string;
    orderBranchId?: number;
    batchStatus?: string;
    batchOrderId?: number;
    batchItems?: Row[];
    since?: Date | null;
    openBatches?: number;
    lockedRows?: Row[];
} = {}) {
    const jobs = options.jobs ?? [job()];
    const items = options.batchItems ?? [{
        quantity: 2,
        notes: '',
        originTableId: null,
        menuItem: { name: 'Pizza Margarita' },
        modifiers: [{ name: 'Sin cebolla' }]
    }];
    const since = options.since === undefined ? SINCE : options.since;
    return {
        // The COMANDA lock of an order answers with the current rows (hasSnapshot as MySQL 0/1).
        $queryRaw: jest.fn(async (strings: TemplateStringsArray, ..._values: unknown[]) => (
            strings.join('?').includes('hasSnapshot')
                ? options.lockedRows ?? jobs.map((j) => ({
                    id: j.id, companyId: j.companyId, kitchenBatchId: j.kitchenBatchId, status: j.status,
                    hasSnapshot: j.ticketSnapshot != null ? 1n : 0n
                }))
                : []
        )),
        kitchenPrintJob: {
            create: jest.fn(async (args: { data: Row }) => ({ id: 77, ...args.data })),
            findFirst: jest.fn(async (args: { where: { id: number } }) => jobs.find((j) => j.id === args.where.id) ?? null),
            findUnique: jest.fn(async (args: { where: { id: number } }) => jobs.find((j) => j.id === args.where.id) ?? null),
            findMany: jest.fn(async () => jobs),
            update: jest.fn(async (args: unknown) => args),
            updateMany: jest.fn(async (_args: unknown) => ({ count: 1 }))
        },
        order: {
            findFirst: jest.fn(async () => ({
                id: 41,
                branchId: options.orderBranchId ?? 3,
                status: options.orderStatus ?? 'IN_PREPARATION',
                table: { number: '5' }
            }))
        },
        kitchenBatch: {
            findFirst: jest.fn(async () => ({
                id: 7, orderId: options.batchOrderId ?? 41, branchId: 3, status: options.batchStatus ?? 'IN_PREPARATION'
            })),
            findUnique: jest.fn(async () => ({
                sequence: 2,
                sentAt: new Date('2026-12-08T12:30:00Z'),
                order: {
                    id: 41,
                    tableId: 12,
                    createdAt: new Date('2026-12-08T11:58:00Z'),
                    customerName: null,
                    table: { number: '5' },
                    user: { name: 'Ana' }
                },
                items
            })),
            count: jest.fn(async (_args: unknown) => options.openBatches ?? 1)
        },
        table: {
            findMany: jest.fn(async () => [{ id: 9, number: '3' }]),
            findFirst: jest.fn(async (_args: unknown) => ({ number: '3' }))
        },
        branchSettingOverride: {
            findFirst: jest.fn(async () => (since ? { value: since.toISOString() } : null))
        },
        user: { findUnique: jest.fn(async () => ({ name: 'Luis' })) }
    };
}

type FakeTx = ReturnType<typeof fakeTx>;

function useTx(tx: FakeTx) {
    jest.spyOn(prisma, '$transaction').mockImplementation(
        (async (callback: (db: FakeTx) => unknown) => callback(tx)) as never
    );
}

function sqlOf(tx: FakeTx, call: number): string {
    const calls = tx.$queryRaw.mock.calls as unknown as Array<[TemplateStringsArray]>;
    return calls[call][0].join('?');
}

function allTxCallOrders(tx: FakeTx): number[] {
    const orders: number[] = [];
    for (const model of Object.values(tx)) {
        if (typeof model === 'function') {
            orders.push(...(model as unknown as { mock: { invocationCallOrder: number[] } }).mock.invocationCallOrder);
            continue;
        }
        for (const fn of Object.values(model as Record<string, { mock: { invocationCallOrder: number[] } }>)) {
            orders.push(...fn.mock.invocationCallOrder);
        }
    }
    return orders;
}

beforeEach(() => {
    jest.spyOn(OrderService, 'readOrderTableIdOutsideTransaction').mockResolvedValue(12);
    jest.spyOn(prisma.kitchenPrintJob, 'findFirst').mockResolvedValue({ orderId: 41 } as never);
});

describe('KitchenPrintService.createComandaJob', () => {
    it('creates a PENDING COMANDA job tied to its batch', async () => {
        const tx = fakeTx();
        await KitchenPrintService.createComandaJob(tx as never, { companyId: 1, branchId: 3, orderId: 41, kitchenBatchId: 7 });
        expect(tx.kitchenPrintJob.create).toHaveBeenCalledWith({
            data: { companyId: 1, branchId: 3, orderId: 41, kitchenBatchId: 7, kind: 'COMANDA', status: 'PENDING' }
        });
    });
});

describe('KitchenPrintService.claim', () => {
    it('locks Table -> Order as the first tx statements, then the job, and freezes the batch ticket', async () => {
        const tx = fakeTx();
        useTx(tx);

        const result = await KitchenPrintService.claim(1, 3, 50);

        expect(sqlOf(tx, 0)).toContain('FROM `Table`');
        expect(sqlOf(tx, 1)).toContain('FROM `Order`');
        expect(sqlOf(tx, 2)).toContain('FROM `KitchenPrintJob`');
        expect(sqlOf(tx, 2)).toContain('FOR UPDATE');
        const firstLock = tx.$queryRaw.mock.invocationCallOrder[0];
        expect(Math.min(...allTxCallOrders(tx))).toBe(firstLock);
        // Every plain read through tx happens after the job lock.
        const jobLock = tx.$queryRaw.mock.invocationCallOrder[2];
        const plainReads = allTxCallOrders(tx).filter((order) => !tx.$queryRaw.mock.invocationCallOrder.includes(order));
        expect(Math.min(...plainReads)).toBeGreaterThan(jobLock);

        expect(result.claimed).toBe(true);
        if (!result.claimed) throw new Error('unreachable');
        expect(result.token).toMatch(/^[0-9a-f]{48}$/);
        expect(result.payload).toEqual({
            kind: 'COMANDA',
            ticket: {
                orderNumber: '000041',
                table: '5',
                waiter: 'Ana',
                time: '2026-12-08T12:30:00.000Z',
                batchSequence: 2,
                items: [{ quantity: 2, name: 'Pizza Margarita', modifiers: ['Sin cebolla'], notes: null, originTableNumber: null, seat: null }],
                notes: null
            }
        });
        const update = tx.kitchenPrintJob.update.mock.calls[0][0] as { where: Row; data: Row };
        expect(update.where).toEqual({ id: 50 });
        expect(update.data.printClaimToken).toBe(result.token);
        expect(update.data.printClaimedAt).toBeInstanceOf(Date);
        expect(update.data.ticketSnapshot).toEqual((result.payload as { ticket: unknown }).ticket);
    });

    it('the frozen comanda carries each line\'s seat (R1)', async () => {
        const tx = fakeTx({
            batchItems: [
                { quantity: 1, notes: '', seat: 2, originTableId: null, menuItem: { name: 'Pizza' }, modifiers: [] },
                { quantity: 1, notes: '', seat: 1, originTableId: 9, menuItem: { name: 'Pasta' }, modifiers: [] },
                { quantity: 1, notes: '', seat: null, originTableId: null, menuItem: { name: 'Agua' }, modifiers: [] }
            ]
        });
        useTx(tx);
        const result = await KitchenPrintService.claim(1, 3, 50);
        if (!result.claimed || result.payload.kind !== 'COMANDA') throw new Error('expected a comanda');
        expect(result.payload.ticket.items.map((item) => [item.seat, item.originTableNumber])).toEqual([[2, null], [1, '3'], [null, null]]);
        const select = (tx.kitchenBatch.findUnique.mock.calls[0] as unknown as [{ select: { items: { select: Row } } }])[0].select.items.select;
        expect(select.seat).toBe(true);
    });

    it('does not claim while another tablet holds a live lease', async () => {
        const tx = fakeTx({ jobs: [job({ printClaimToken: 'other', printClaimedAt: new Date(Date.now() - 60_000) })] });
        useTx(tx);
        await expect(KitchenPrintService.claim(1, 3, 50)).resolves.toEqual({ claimed: false });
        expect(tx.kitchenPrintJob.update).not.toHaveBeenCalled();
    });

    it('takes over an expired lease (> 2 min)', async () => {
        const tx = fakeTx({
            jobs: [job({ printClaimToken: 'other', printClaimedAt: new Date(Date.now() - KITCHEN_PRINT_CLAIM_LEASE_MS - 1_000) })]
        });
        useTx(tx);
        const result = await KitchenPrintService.claim(1, 3, 50);
        expect(result.claimed).toBe(true);
        if (result.claimed) expect(result.token).not.toBe('other');
    });

    it('does not claim jobs created before kitchenAutoPrintSince', async () => {
        const tx = fakeTx({ since: new Date(CREATED.getTime() + 1) });
        useTx(tx);
        await expect(KitchenPrintService.claim(1, 3, 50)).resolves.toEqual({ claimed: false });
        expect(tx.kitchenPrintJob.update).not.toHaveBeenCalled();
    });

    it('does not claim when auto-print is not enabled for the branch', async () => {
        const tx = fakeTx({ since: null });
        useTx(tx);
        await expect(KitchenPrintService.claim(1, 3, 50)).resolves.toEqual({ claimed: false });
    });

    it('does not claim when the order belongs to another branch', async () => {
        const tx = fakeTx({ orderBranchId: 4 });
        useTx(tx);
        await expect(KitchenPrintService.claim(1, 3, 50)).resolves.toEqual({ claimed: false });
        expect(tx.kitchenPrintJob.update).not.toHaveBeenCalled();
    });

    it('does not claim when the job orderId changed after the preflight read', async () => {
        const tx = fakeTx({ jobs: [job({ orderId: 42 })] });
        useTx(tx);
        await expect(KitchenPrintService.claim(1, 3, 50)).resolves.toEqual({ claimed: false });
        expect(tx.kitchenPrintJob.update).not.toHaveBeenCalled();
    });

    it('returns not claimed without a transaction when the job is unknown to the branch', async () => {
        jest.spyOn(prisma.kitchenPrintJob, 'findFirst').mockResolvedValue(null);
        const transaction = jest.spyOn(prisma, '$transaction');
        await expect(KitchenPrintService.claim(1, 3, 999)).resolves.toEqual({ claimed: false });
        expect(transaction).not.toHaveBeenCalled();
    });

    it.each([
        ['the order is CANCELLED', { orderStatus: 'CANCELLED' }],
        ['the order is DELIVERED', { orderStatus: 'DELIVERED' }],
        ['the batch is RELEASED', { batchStatus: 'RELEASED' }],
        ['the batch has no live lines', { batchItems: [] }]
    ])('skips an unprinted COMANDA when %s', async (_label, options) => {
        const tx = fakeTx(options);
        useTx(tx);
        await expect(KitchenPrintService.claim(1, 3, 50)).resolves.toEqual({ claimed: false });
        expect(tx.kitchenPrintJob.update).toHaveBeenCalledWith({ where: { id: 50 }, data: { status: 'SKIPPED' } });
    });

    it('a second claim returns the same frozen snapshot, even if the batch changed', async () => {
        const tx = fakeTx({
            jobs: [job({ ticketSnapshot: snapshotTicket, printClaimToken: 'old', printClaimedAt: new Date(Date.now() - 600_000) })],
            batchItems: []
        });
        useTx(tx);
        const result = await KitchenPrintService.claim(1, 3, 50);
        expect(result).toEqual({ claimed: true, token: expect.any(String), payload: { kind: 'COMANDA', ticket: snapshotTicket } });
        const update = tx.kitchenPrintJob.update.mock.calls[0][0] as { data: Row };
        expect(update.data).not.toHaveProperty('ticketSnapshot');
        expect(tx.kitchenBatch.findUnique).not.toHaveBeenCalled();
    });

    it.each([
        ['the order is CANCELLED', { orderStatus: 'CANCELLED' }],
        ['the order is DELIVERED', { orderStatus: 'DELIVERED' }],
        ['the batch is RELEASED', { batchStatus: 'RELEASED' }]
    ])('re-claiming a frozen COMANDA after a printer outage skips it when %s', async (_label, options) => {
        const tx = fakeTx({
            jobs: [job({ ticketSnapshot: snapshotTicket, printClaimToken: 'old', printClaimedAt: new Date(Date.now() - 600_000) })],
            ...options
        });
        useTx(tx);
        await expect(KitchenPrintService.claim(1, 3, 50)).resolves.toEqual({ claimed: false });
        expect(tx.kitchenPrintJob.update).toHaveBeenCalledTimes(1);
        expect(tx.kitchenPrintJob.update).toHaveBeenCalledWith({ where: { id: 50 }, data: { status: 'SKIPPED' } });
    });

    it('skips a frozen COMANDA whose batch no longer belongs to the order', async () => {
        const tx = fakeTx({ jobs: [job({ ticketSnapshot: snapshotTicket, printClaimedAt: new Date(Date.now() - 600_000) })] });
        tx.kitchenBatch.findFirst.mockResolvedValue(null as never);
        useTx(tx);
        await expect(KitchenPrintService.claim(1, 3, 50)).resolves.toEqual({ claimed: false });
        expect(tx.kitchenPrintJob.update).toHaveBeenCalledWith({ where: { id: 50 }, data: { status: 'SKIPPED' } });
    });

    it.each(['PENDING', 'IN_PREPARATION', 'READY'])('re-claims a frozen COMANDA whose batch is %s (food still to be served)', async (batchStatus) => {
        const tx = fakeTx({
            jobs: [job({ ticketSnapshot: snapshotTicket, printClaimToken: 'old', printClaimedAt: new Date(Date.now() - 600_000) })],
            orderStatus: 'READY',
            batchStatus
        });
        useTx(tx);
        const result = await KitchenPrintService.claim(1, 3, 50);
        expect(result).toEqual({ claimed: true, token: expect.any(String), payload: { kind: 'COMANDA', ticket: snapshotTicket } });
        expect(tx.kitchenPrintJob.update).not.toHaveBeenCalledWith(expect.objectContaining({ data: { status: 'SKIPPED' } }));
    });

    it('a notice is still claimed after a printer outage even when the order is CANCELLED', async () => {
        const notice: KitchenNotice = {
            kind: 'ANULACION', orderNumber: '000041', table: '5', at: '2026-12-08T12:00:00.000Z', actor: 'Luis', reason: null, lines: []
        };
        const tx = fakeTx({
            jobs: [job({ kind: 'ANULACION', kitchenBatchId: null, payload: notice, printClaimToken: 'old', printClaimedAt: new Date(Date.now() - 600_000) })],
            orderStatus: 'CANCELLED',
            batchStatus: 'RELEASED'
        });
        useTx(tx);
        const result = await KitchenPrintService.claim(1, 3, 50);
        expect(result).toEqual({ claimed: true, token: expect.any(String), payload: { kind: 'ANULACION', notice } });
    });

    it('claims a notice with its stored payload', async () => {
        const notice: KitchenNotice = {
            kind: 'CANCELACION', orderNumber: '000041', table: '5', at: '2026-12-08T12:00:00.000Z', actor: 'Luis', reason: null, lines: []
        };
        const tx = fakeTx({ jobs: [job({ kind: 'CANCELACION', kitchenBatchId: null, payload: notice })], orderStatus: 'CANCELLED' });
        useTx(tx);
        const result = await KitchenPrintService.claim(1, 3, 50);
        expect(result).toEqual({ claimed: true, token: expect.any(String), payload: { kind: 'CANCELACION', notice } });
    });

    it('prints the origin table of lines moved from another table', async () => {
        const tx = fakeTx({
            batchItems: [{ quantity: 1, notes: 'Bien cocida', originTableId: 9, menuItem: { name: 'Ensalada' }, modifiers: [] }]
        });
        useTx(tx);
        const result = await KitchenPrintService.claim(1, 3, 50);
        if (!result.claimed || result.payload.kind !== 'COMANDA') throw new Error('expected a COMANDA claim');
        expect(result.payload.ticket.items).toEqual([
            { quantity: 1, name: 'Ensalada', modifiers: [], notes: 'Bien cocida', originTableNumber: '3', seat: null }
        ]);
    });
});

describe('KitchenPrintService.confirm', () => {
    it('confirms with the right token even after the lease expired', async () => {
        const updateMany = jest.spyOn(prisma.kitchenPrintJob, 'updateMany').mockResolvedValue({ count: 1 });
        await expect(KitchenPrintService.confirm(1, 50, 'tok')).resolves.toBe(true);
        const args = updateMany.mock.calls[0][0] as { where: Row; data: Row };
        expect(args.where).toEqual({ id: 50, companyId: 1, printClaimToken: 'tok', status: 'PENDING' });
        expect(args.data.status).toBe('PRINTED');
        expect(args.data.printedAt).toBeInstanceOf(Date);
    });

    it('rejects a foreign token', async () => {
        jest.spyOn(prisma.kitchenPrintJob, 'updateMany').mockResolvedValue({ count: 0 });
        await expect(KitchenPrintService.confirm(1, 50, 'ajeno')).resolves.toBe(false);
    });

    it('rejects an empty token without touching the database', async () => {
        const updateMany = jest.spyOn(prisma.kitchenPrintJob, 'updateMany');
        await expect(KitchenPrintService.confirm(1, 50, '')).resolves.toBe(false);
        expect(updateMany).not.toHaveBeenCalled();
    });
});

describe('KitchenPrintService.release', () => {
    it('ends the lease now with the right token and keeps the token (late confirm still works)', async () => {
        const updateMany = jest.spyOn(prisma.kitchenPrintJob, 'updateMany').mockResolvedValue({ count: 1 });
        await expect(KitchenPrintService.release(1, 50, 'tok')).resolves.toBe(true);
        const args = updateMany.mock.calls[0][0] as { where: Row; data: Row };
        expect(args.where).toEqual({ id: 50, companyId: 1, printClaimToken: 'tok', status: 'PENDING' });
        expect(args.data).toEqual({ printClaimedAt: null });
    });

    it('is idempotent: a second release with the same token answers the same', async () => {
        jest.spyOn(prisma.kitchenPrintJob, 'updateMany').mockResolvedValue({ count: 1 });
        await expect(KitchenPrintService.release(1, 50, 'tok')).resolves.toBe(true);
        await expect(KitchenPrintService.release(1, 50, 'tok')).resolves.toBe(true);
    });

    it('a foreign or taken-over token releases nothing', async () => {
        jest.spyOn(prisma.kitchenPrintJob, 'updateMany').mockResolvedValue({ count: 0 });
        await expect(KitchenPrintService.release(1, 50, 'ajeno')).resolves.toBe(false);
    });

    it('rejects an empty token without touching the database', async () => {
        const updateMany = jest.spyOn(prisma.kitchenPrintJob, 'updateMany');
        await expect(KitchenPrintService.release(1, 50, '')).resolves.toBe(false);
        expect(updateMany).not.toHaveBeenCalled();
    });

    it('a released job (printClaimedAt null) can be claimed at once by another device', async () => {
        const tx = fakeTx({ jobs: [job({ printClaimToken: 'old', printClaimedAt: null })] });
        useTx(tx);
        const result = await KitchenPrintService.claim(1, 3, 50);
        expect(result.claimed).toBe(true);
    });
});

const voidedLine = { name: 'Pizza Margarita', modifiers: ['Sin cebolla'], notes: 'Bien cocida', voidedQuantity: 1, remainingQuantity: 1 };

describe('KitchenPrintService.recordVoid', () => {
    it('creates no notice while the comanda has not gone out (the snapshot will exclude the line)', async () => {
        const tx = fakeTx();
        await KitchenPrintService.recordVoid(tx as never, {
            companyId: 1, orderId: 41, kitchenBatchId: 7, line: voidedLine, actorName: 'Luis', reason: 'Error'
        });
        expect(sqlOf(tx, 0)).toContain('FROM `KitchenPrintJob`');
        expect(sqlOf(tx, 0)).toContain('FOR UPDATE');
        expect(tx.kitchenPrintJob.create).not.toHaveBeenCalled();
    });

    it('aviso de anulación parcial lleva snapshot completo', async () => {
        const tx = fakeTx({ jobs: [job({ ticketSnapshot: snapshotTicket, status: 'PRINTED' })] });
        await KitchenPrintService.recordVoid(tx as never, {
            companyId: 1, orderId: 41, kitchenBatchId: 7, line: voidedLine, actorName: 'Luis', reason: 'Error'
        });
        const data = (tx.kitchenPrintJob.create.mock.calls[0][0] as { data: Row }).data;
        expect(data).toMatchObject({ companyId: 1, branchId: 3, orderId: 41, kind: 'ANULACION', status: 'PENDING' });
        const payload = data.payload as KitchenNotice;
        expect(payload).toMatchObject({ kind: 'ANULACION', orderNumber: '000041', table: '5', actor: 'Luis', reason: 'Error' });
        expect(payload.lines[0]).toEqual(voidedLine);
        expect(Number.isNaN(Date.parse(payload.at))).toBe(false);
    });

    it('a seat line from another table gets the number of that table on the notice, read only when the notice is written', async () => {
        const seatLine = { ...voidedLine, seat: 2, originTableNumber: null };
        const quiet = fakeTx();
        await KitchenPrintService.recordVoid(quiet as never, {
            companyId: 1, orderId: 41, kitchenBatchId: 7, line: seatLine, actorName: 'Luis', reason: null, seatOriginTableId: 9
        });
        expect(quiet.table.findFirst).not.toHaveBeenCalled();

        const tx = fakeTx({ jobs: [job({ ticketSnapshot: snapshotTicket, status: 'PRINTED' })] });
        await KitchenPrintService.recordVoid(tx as never, {
            companyId: 1, orderId: 41, kitchenBatchId: 7, line: seatLine, actorName: 'Luis', reason: null, seatOriginTableId: 9
        });
        expect(tx.table.findFirst).toHaveBeenCalledWith({ where: { id: 9, companyId: 1 }, select: { number: true } });
        const payload = (tx.kitchenPrintJob.create.mock.calls[0][0] as { data: Row }).data.payload as KitchenNotice;
        expect(payload.lines[0]).toEqual({ ...voidedLine, seat: 2, originTableNumber: '3' });
    });

    it('ignores the paper of another batch of the same order', async () => {
        const tx = fakeTx({ jobs: [job({ kitchenBatchId: 8, ticketSnapshot: snapshotTicket })] });
        await KitchenPrintService.recordVoid(tx as never, {
            companyId: 1, orderId: 41, kitchenBatchId: 7, line: voidedLine, actorName: 'Luis', reason: null
        });
        expect(tx.kitchenPrintJob.create).not.toHaveBeenCalled();
    });
});

describe('KitchenPrintService record* decide on the locked row', () => {
    it('lockOrderJobs reads hasSnapshot in the FOR UPDATE statement and never re-reads with a plain query', async () => {
        const tx = fakeTx({ lockedRows: [{ id: 50, companyId: 1, kitchenBatchId: 7, status: 'PENDING', hasSnapshot: 1n }] });
        const jobs = await KitchenPrintService.lockOrderJobs(tx as never, 41);
        expect(jobs).toEqual([{ id: 50, companyId: 1, kitchenBatchId: 7, status: 'PENDING', hasSnapshot: true }]);
        expect(sqlOf(tx, 0)).toContain('(ticketSnapshot IS NOT NULL) AS hasSnapshot');
        expect(sqlOf(tx, 0)).toContain('FOR UPDATE');
        expect(tx.kitchenPrintJob.findMany).not.toHaveBeenCalled();
    });

    it('recordVoid notifies when only the locked (current) row shows the snapshot', async () => {
        // A stale plain read would still see no snapshot.
        const tx = fakeTx({ lockedRows: [{ id: 50, companyId: 1, kitchenBatchId: 7, status: 'PENDING', hasSnapshot: 1 }] });
        await KitchenPrintService.recordVoid(tx as never, {
            companyId: 1, orderId: 41, kitchenBatchId: 7, line: voidedLine, actorName: 'Luis', reason: null
        });
        expect((tx.kitchenPrintJob.create.mock.calls[0][0] as { data: Row }).data.kind).toBe('ANULACION');
    });

    it('recordCancel does not skip a comanda the locked row shows as printed', async () => {
        const tx = fakeTx({ lockedRows: [{ id: 50, companyId: 1, kitchenBatchId: 7, status: 'PENDING', hasSnapshot: 1n }] });
        await KitchenPrintService.recordCancel(tx as never, { companyId: 1, orderId: 41, actorName: 'Luis', reason: null });
        expect(tx.kitchenPrintJob.updateMany).not.toHaveBeenCalled();
        expect((tx.kitchenPrintJob.create.mock.calls[0][0] as { data: Row }).data.kind).toBe('CANCELACION');
    });

    it('recordFullTransfer ignores rows of another company', async () => {
        const tx = fakeTx({ lockedRows: [{ id: 50, companyId: 2, kitchenBatchId: 7, status: 'PRINTED', hasSnapshot: 1n }] });
        await KitchenPrintService.recordFullTransfer(tx as never, { companyId: 1, orderId: 41, fromTable: '5', toTable: '8', actorName: 'Luis' });
        expect(tx.kitchenPrintJob.create).not.toHaveBeenCalled();
    });
});

describe('KitchenPrintService.recordCancel', () => {
    it('skips every unprinted comanda and creates no notice', async () => {
        const tx = fakeTx({ jobs: [job({ id: 50 }), job({ id: 51, kitchenBatchId: 8 })] });
        await KitchenPrintService.recordCancel(tx as never, { companyId: 1, orderId: 41, actorName: 'Luis', reason: 'Cliente se fue' });
        expect(tx.kitchenPrintJob.updateMany).toHaveBeenCalledWith({
            where: { id: { in: [50, 51] }, status: 'PENDING' },
            data: { status: 'SKIPPED' }
        });
        expect(tx.kitchenPrintJob.create).not.toHaveBeenCalled();
    });

    it('notifies the kitchen when a comanda went out and a batch is not RELEASED', async () => {
        const tx = fakeTx({ jobs: [job({ id: 50, ticketSnapshot: snapshotTicket, status: 'PRINTED' }), job({ id: 51, kitchenBatchId: 8 })] });
        await KitchenPrintService.recordCancel(tx as never, { companyId: 1, orderId: 41, actorName: 'Luis', reason: 'Cliente se fue' });
        expect(tx.kitchenPrintJob.updateMany).toHaveBeenCalledWith({
            where: { id: { in: [51] }, status: 'PENDING' },
            data: { status: 'SKIPPED' }
        });
        const data = (tx.kitchenPrintJob.create.mock.calls[0][0] as { data: Row }).data;
        expect(data.kind).toBe('CANCELACION');
        expect(data.payload).toMatchObject({ kind: 'CANCELACION', orderNumber: '000041', table: '5', actor: 'Luis', reason: 'Cliente se fue', lines: [] });
        expect(tx.kitchenBatch.count).toHaveBeenCalledWith({ where: { orderId: 41, status: { not: 'RELEASED' } } });
    });

    it('creates no notice when every batch was already RELEASED', async () => {
        const tx = fakeTx({ jobs: [job({ ticketSnapshot: snapshotTicket, status: 'PRINTED' })], openBatches: 0 });
        await KitchenPrintService.recordCancel(tx as never, { companyId: 1, orderId: 41, actorName: 'Luis', reason: null });
        expect(tx.kitchenPrintJob.create).not.toHaveBeenCalled();
        expect(tx.kitchenPrintJob.updateMany).not.toHaveBeenCalled();
    });
});

describe('KitchenPrintService.recordFullTransfer', () => {
    it('creates a CAMBIO_MESA notice with origin and destination once a comanda went out', async () => {
        const tx = fakeTx({ jobs: [job({ ticketSnapshot: snapshotTicket, status: 'PRINTED' })] });
        await KitchenPrintService.recordFullTransfer(tx as never, { companyId: 1, orderId: 41, fromTable: '5', toTable: '8', actorName: 'Luis' });
        const data = (tx.kitchenPrintJob.create.mock.calls[0][0] as { data: Row }).data;
        expect(data).toMatchObject({ kind: 'CAMBIO_MESA', status: 'PENDING', orderId: 41, branchId: 3 });
        expect(data.payload).toMatchObject({
            kind: 'CAMBIO_MESA', orderNumber: '000041', table: '8', fromTable: '5', toTable: '8', actor: 'Luis', reason: null, lines: []
        });
    });

    it('creates no notice when nothing went out yet', async () => {
        const tx = fakeTx();
        await KitchenPrintService.recordFullTransfer(tx as never, { companyId: 1, orderId: 41, fromTable: '5', toTable: '8', actorName: 'Luis' });
        expect(tx.kitchenPrintJob.create).not.toHaveBeenCalled();
    });
});

describe('KitchenPrintService.reprintBatch', () => {
    beforeEach(() => {
        jest.spyOn(prisma.kitchenBatch, 'findFirst').mockResolvedValue({ orderId: 41 } as never);
    });

    it('creates a PRINTED job with the snapshot for a batch without job and returns token null', async () => {
        const tx = fakeTx({ jobs: [] });
        useTx(tx);
        const result = await KitchenPrintService.reprintBatch(1, 3, 7);
        expect(sqlOf(tx, 0)).toContain('FROM `Table`');
        expect(sqlOf(tx, 1)).toContain('FROM `Order`');
        expect(sqlOf(tx, 2)).toContain('FROM `KitchenPrintJob`');
        expect(Math.min(...allTxCallOrders(tx))).toBe(tx.$queryRaw.mock.invocationCallOrder[0]);
        const data = (tx.kitchenPrintJob.create.mock.calls[0][0] as { data: Row }).data;
        expect(data).toMatchObject({ companyId: 1, branchId: 3, orderId: 41, kitchenBatchId: 7, kind: 'COMANDA', status: 'PRINTED' });
        expect(data.printedAt).toBeInstanceOf(Date);
        expect(data.ticketSnapshot).toEqual(result.payload.kind === 'COMANDA' ? result.payload.ticket : undefined);
        expect(result.jobId).toBe(77);
        expect(result.token).toBeNull();
    });

    it('takes over the claim of a PENDING comanda regardless of the lease', async () => {
        const tx = fakeTx({ jobs: [job({ printClaimToken: 'other', printClaimedAt: new Date() })] });
        useTx(tx);
        const result = await KitchenPrintService.reprintBatch(1, 3, 7);
        expect(result.jobId).toBe(50);
        expect(result.token).toMatch(/^[0-9a-f]{48}$/);
        const update = tx.kitchenPrintJob.update.mock.calls[0][0] as { data: Row };
        expect(update.data.printClaimToken).toBe(result.token);
        expect(update.data.ticketSnapshot).toBeDefined();
    });

    it('a PENDING comanda whose lines were all voided becomes SKIPPED, gets no snapshot and throws KitchenPrintEmptyError', async () => {
        const tx = fakeTx({ jobs: [job()], batchItems: [] });
        useTx(tx);
        const error = await KitchenPrintService.reprintBatch(1, 3, 7).catch((e: unknown) => e);
        expect(error).toBeInstanceOf(KitchenPrintEmptyError);
        expect((error as Error).message).toBe('La tanda no tiene líneas para imprimir');
        expect(tx.kitchenPrintJob.update).toHaveBeenCalledTimes(1);
        expect(tx.kitchenPrintJob.update).toHaveBeenCalledWith({ where: { id: 50 }, data: { status: 'SKIPPED' } });
        expect(tx.kitchenPrintJob.create).not.toHaveBeenCalled();
    });

    it('a legacy batch (no job) with no live lines throws and writes no job or snapshot', async () => {
        const tx = fakeTx({ jobs: [], batchItems: [] });
        useTx(tx);
        await expect(KitchenPrintService.reprintBatch(1, 3, 7)).rejects.toBeInstanceOf(KitchenPrintEmptyError);
        expect(tx.kitchenPrintJob.create).not.toHaveBeenCalled();
        expect(tx.kitchenPrintJob.update).not.toHaveBeenCalled();
    });

    it('a PRINTED comanda without snapshot and no live lines throws without writing', async () => {
        const tx = fakeTx({ jobs: [job({ status: 'PRINTED' })], batchItems: [] });
        useTx(tx);
        await expect(KitchenPrintService.reprintBatch(1, 3, 7)).rejects.toBeInstanceOf(KitchenPrintEmptyError);
        expect(tx.kitchenPrintJob.update).not.toHaveBeenCalled();
    });

    it('returns the frozen snapshot and token null for a PRINTED comanda', async () => {
        const tx = fakeTx({ jobs: [job({ status: 'PRINTED', ticketSnapshot: snapshotTicket })] });
        useTx(tx);
        const result = await KitchenPrintService.reprintBatch(1, 3, 7);
        expect(result).toEqual({ jobId: 50, payload: { kind: 'COMANDA', ticket: snapshotTicket }, token: null });
        expect(tx.kitchenPrintJob.update).not.toHaveBeenCalled();
    });
});

describe('KitchenPrintService auto-print setting and helpers', () => {
    it('reads kitchen.autoPrintSince as a date, null when absent', async () => {
        const findFirst = jest.spyOn(prisma.branchSettingOverride, 'findFirst')
            .mockResolvedValueOnce({ value: SINCE.toISOString() } as never)
            .mockResolvedValueOnce(null);
        await expect(KitchenPrintService.autoPrintSince(1, 3)).resolves.toEqual(SINCE);
        await expect(KitchenPrintService.autoPrintSince(1, 3)).resolves.toBeNull();
        expect((findFirst.mock.calls[0][0] as { where: Row }).where).toEqual({ companyId: 1, branchId: 3, name: 'kitchen.autoPrintSince' });
    });

    it('enableAutoPrint stores now as ISO and returns it', async () => {
        jest.spyOn(prisma.branch, 'findFirst').mockResolvedValue({ id: 3 } as never);
        const tx = {
            branchSettingOverride: {
                findUnique: jest.fn(async () => null),
                upsert: jest.fn(async (args: unknown) => args)
            },
            settingAudit: { create: jest.fn(async (args: unknown) => args) }
        };
        jest.spyOn(prisma, '$transaction').mockImplementation(
            (async (callback: (db: typeof tx) => unknown) => callback(tx)) as never
        );
        const since = await KitchenPrintService.enableAutoPrint(1, 3, 5);
        expect(since).toBeInstanceOf(Date);
        const upsert = tx.branchSettingOverride.upsert.mock.calls[0][0] as { where: Row; update: Row; create: Row };
        expect(upsert.where).toEqual({ branchId_name: { branchId: 3, name: 'kitchen.autoPrintSince' } });
        expect(upsert.update).toEqual({ value: since.toISOString(), updatedById: 5 });
        expect(upsert.create).toEqual({ companyId: 1, branchId: 3, name: 'kitchen.autoPrintSince', value: since.toISOString(), updatedById: 5 });
    });

    function enableTx(existing: { value: string } | null) {
        jest.spyOn(prisma.branch, 'findFirst').mockResolvedValue({ id: 3 } as never);
        const tx = {
            branchSettingOverride: {
                findUnique: jest.fn(async () => existing),
                upsert: jest.fn(async (args: unknown) => args)
            },
            settingAudit: { create: jest.fn(async (args: unknown) => args) }
        };
        jest.spyOn(prisma, '$transaction').mockImplementation(
            (async (callback: (db: typeof tx) => unknown) => callback(tx)) as never
        );
        return tx;
    }

    it('enableAutoPrint keeps an existing value without writing or auditing', async () => {
        const tx = enableTx({ value: SINCE.toISOString() });
        await expect(KitchenPrintService.enableAutoPrint(1, 3, 5)).resolves.toEqual(SINCE);
        expect(tx.branchSettingOverride.upsert).not.toHaveBeenCalled();
        expect(tx.settingAudit.create).not.toHaveBeenCalled();
    });

    it('enableAutoPrint with reset moves an existing value to now and audits it', async () => {
        const tx = enableTx({ value: SINCE.toISOString() });
        const since = await KitchenPrintService.enableAutoPrint(1, 3, 5, { reset: true });
        expect(since.getTime()).toBeGreaterThan(SINCE.getTime());
        expect(tx.branchSettingOverride.upsert).toHaveBeenCalledTimes(1);
        const audit = tx.settingAudit.create.mock.calls[0][0] as { data: Row };
        expect(audit.data.oldValue).toBe(SINCE.toISOString());
        expect(audit.data.newValue).toBe(since.toISOString());
    });

    it('enableAutoPrint rejects a branch of another company', async () => {
        jest.spyOn(prisma.branch, 'findFirst').mockResolvedValue(null);
        await expect(KitchenPrintService.enableAutoPrint(1, 99, 5)).rejects.toThrow('Sucursal no encontrada');
    });

    it('pending lists PENDING jobs since kitchenAutoPrintSince in createdAt order', async () => {
        jest.spyOn(prisma.branchSettingOverride, 'findFirst').mockResolvedValue({ value: SINCE.toISOString() } as never);
        const findMany = jest.spyOn(prisma.kitchenPrintJob, 'findMany').mockResolvedValue([{ id: 50, createdAt: CREATED }] as never);
        await expect(KitchenPrintService.pending(1, 3)).resolves.toEqual([{ id: 50, createdAt: CREATED }]);
        expect(findMany).toHaveBeenCalledWith({
            where: { companyId: 1, branchId: 3, status: 'PENDING', createdAt: { gte: SINCE } },
            orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
            select: { id: true, createdAt: true }
        });
    });

    it('pending is empty when auto-print is not enabled', async () => {
        jest.spyOn(prisma.branchSettingOverride, 'findFirst').mockResolvedValue(null);
        const findMany = jest.spyOn(prisma.kitchenPrintJob, 'findMany');
        await expect(KitchenPrintService.pending(1, 3)).resolves.toEqual([]);
        expect(findMany).not.toHaveBeenCalled();
    });

    it('actorName resolves the user name, Sistema without user', async () => {
        const tx = fakeTx();
        await expect(KitchenPrintService.actorName(tx as never, 5)).resolves.toBe('Luis');
        await expect(KitchenPrintService.actorName(tx as never)).resolves.toBe('Sistema');
    });

    it('hasPaperOut is true only with a ticket snapshot', () => {
        expect(KitchenPrintService.hasPaperOut(job() as never)).toBe(false);
        expect(KitchenPrintService.hasPaperOut(job({ ticketSnapshot: snapshotTicket }) as never)).toBe(true);
    });
});
