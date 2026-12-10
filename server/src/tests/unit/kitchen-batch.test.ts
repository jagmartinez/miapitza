import { describe, expect, it, jest } from '@jest/globals';
import prisma from '../../utils/prisma';
import { selectLatestKitchenBatch } from '../../services/kitchen-batch';
import { OrderService } from '../../services/order.service';
import { KitchenPrintService } from '../../services/kitchen-print.service';

describe('sequential kitchen batch projection', () => {
    it('keeps only the latest sent wave and its products', () => {
        const items = [
            { id: 1, sentAt: new Date('2026-07-29T12:00:00.000Z'), status: 'DONE' },
            { id: 2, sentAt: new Date('2026-07-29T12:30:00.000Z'), status: 'PENDING' },
            { id: 3, sentAt: new Date('2026-07-29T12:30:00.000Z'), status: 'PENDING' },
        ];

        expect(selectLatestKitchenBatch(items).map((item) => item.id)).toEqual([2, 3]);
    });

    it('keeps an active sent wave visible instead of replacing it with unsent drafts', () => {
        const items = [
            { id: 1, sentAt: new Date('2026-07-29T12:00:00.000Z'), status: 'IN_PROGRESS' },
            { id: 2, sentAt: null, status: 'PENDING' },
        ];

        expect(selectLatestKitchenBatch(items).map((item) => item.id)).toEqual([1]);
    });

    it('fails visible for legacy records without persisted send timestamps', () => {
        const items = [{ id: 1, sentAt: null }, { id: 2, sentAt: null }];
        expect(selectLatestKitchenBatch(items)).toEqual(items);
    });
});

describe('sendToKitchen creates the batch COMANDA print job in the same transaction', () => {
    function sendTx(unsent: boolean) {
        const sentAt = new Date('2026-12-08T12:00:00.000Z');
        const batch = {
            id: 81, companyId: 1, branchId: 2, orderId: 41, sequence: 2, status: 'PENDING', sentAt,
            startedAt: null, readyAt: null, releasedAt: null, startedById: null, releasedById: null,
            createdAt: sentAt, updatedAt: sentAt,
            order: {
                id: 41, companyId: 1, branchId: 2, tableId: 7, userId: 9, status: 'SENT_TO_KITCHEN',
                financialStatus: 'UNPAID', total: 20, createdAt: sentAt,
                table: { id: 7, number: '7' }, user: { id: 9, name: 'Ana', color: '#123456' }
            },
            items: []
        };
        return {
            $queryRaw: jest.fn(async () => []),
            order: {
                findFirst: jest.fn(async () => ({
                    id: 41, branchId: 2, status: 'SENT_TO_KITCHEN',
                    items: [{ id: 12, sentAt: unsent ? null : sentAt, status: 'PENDING' }]
                })),
                findUnique: jest.fn(async () => ({
                    id: 41, status: 'SENT_TO_KITCHEN', kitchenReleasedAt: null, items: [],
                    kitchenBatches: [{ status: 'PENDING', startedAt: null, startedById: null, releasedAt: null, releasedById: null }]
                })),
                update: jest.fn(async (_args: unknown) => ({}))
            },
            kitchenBatch: {
                aggregate: jest.fn(async () => ({ _max: { sequence: 1 } })),
                create: jest.fn(async (_args: unknown) => ({ id: 81 })),
                findUnique: jest.fn(async () => batch),
                findFirst: jest.fn(async () => batch)
            },
            orderItem: { updateMany: jest.fn(async (_args: unknown) => ({ count: 1 })) },
            kitchenPrintJob: { create: jest.fn(async (_args: unknown) => ({ id: 500 })) }
        };
    }

    it('creates one COMANDA job for the newly created batch through the same tx', async () => {
        const tx = sendTx(true);
        jest.spyOn(prisma, '$transaction')
            .mockImplementation((async (callback: (db: typeof tx) => unknown) => callback(tx)) as never);
        const create = jest.spyOn(KitchenPrintService, 'createComandaJob');

        await OrderService.sendToKitchen(41, 1);

        expect(create).toHaveBeenCalledTimes(1);
        expect(create).toHaveBeenCalledWith(tx as never, { companyId: 1, branchId: 2, orderId: 41, kitchenBatchId: 81 });
        expect(tx.kitchenPrintJob.create).toHaveBeenCalledWith({
            data: expect.objectContaining({ orderId: 41, kitchenBatchId: 81, kind: 'COMANDA', status: 'PENDING' })
        });
        expect(create.mock.invocationCallOrder[0]).toBeGreaterThan(tx.kitchenBatch.create.mock.invocationCallOrder[0]);
    });

    it('creates no job on an idempotent retry with nothing unsent', async () => {
        const tx = sendTx(false);
        jest.spyOn(prisma, '$transaction')
            .mockImplementation((async (callback: (db: typeof tx) => unknown) => callback(tx)) as never);
        const create = jest.spyOn(KitchenPrintService, 'createComandaJob');

        await OrderService.sendToKitchen(41, 1);

        expect(create).not.toHaveBeenCalled();
        expect(tx.kitchenPrintJob.create).not.toHaveBeenCalled();
    });

    it('replays the whole send after a lock deadlock (transactionWithLockRetry)', async () => {
        const tx = sendTx(true);
        const deadlock = Object.assign(new Error('Deadlock found when trying to get lock'), {
            code: 'P2010', meta: { code: '1213' }
        });
        const transaction = jest.spyOn(prisma, '$transaction')
            .mockRejectedValueOnce(deadlock as never)
            .mockImplementation((async (callback: (db: typeof tx) => unknown) => callback(tx)) as never);

        const result = await OrderService.sendToKitchen(41, 1);

        expect(transaction).toHaveBeenCalledTimes(2);
        expect(result.kitchenBatchSent).toBe(true);
    });
});
