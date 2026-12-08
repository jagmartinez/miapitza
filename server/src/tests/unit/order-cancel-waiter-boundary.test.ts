import type { NextFunction, Request, Response } from 'express';
import { afterEach, describe, expect, it, jest } from '@jest/globals';
import prisma from '../../utils/prisma';
import { OrderController } from '../../controllers/order.controller';
import { OrderService } from '../../services/order.service';
import { WebSocketService } from '../../services/websocket.service';
import { KitchenPrintService } from '../../services/kitchen-print.service';
import { InventoryConsumptionService } from '../../services/inventory-consumption.service';
import { InvoiceCancellationService } from '../../services/invoice-cancellation.service';

afterEach(() => {
    jest.restoreAllMocks();
});

function requestFor(roles: string[]): Request {
    return {
        params: { id: '41' },
        body: { cancelReason: 'Solicitado por cliente' },
        user: {
            userId: 7,
            companyId: 1,
            branchId: 2,
            role: roles[0] ?? 'MESERO',
            roles,
            timezone: 'America/Managua',
        },
    } as unknown as Request;
}

describe('waiter order cancellation boundary', () => {
    it('denies a waiter after any product was sent to kitchen', async () => {
        jest.spyOn(OrderService, 'getById').mockResolvedValue({
            id: 41,
            branchId: 2,
            items: [{ id: 1, sentAt: new Date('2026-07-29T12:00:00.000Z') }],
        } as never);
        const cancel = jest.spyOn(OrderService, 'cancel');
        const next = jest.fn() as unknown as NextFunction;

        await OrderController.cancel(
            requestFor(['MESERO']),
            { json: jest.fn() } as unknown as Response,
            next,
        );

        expect(cancel).not.toHaveBeenCalled();
        expect(next).toHaveBeenCalledWith(expect.objectContaining({
            statusCode: 403,
            message: expect.stringMatching(/mesero.*después.*cocina/i),
        }));
    });

    it('preserves the administrative cancellation and waste counterflow', async () => {
        const sentOrder = {
            id: 41,
            branchId: 2,
            items: [{ id: 1, sentAt: new Date('2026-07-29T12:00:00.000Z') }],
        };
        jest.spyOn(OrderService, 'getById').mockResolvedValue(sentOrder as never);
        const cancel = jest.spyOn(OrderService, 'cancel').mockResolvedValue({
            ...sentOrder,
            status: 'CANCELLED',
        } as never);
        jest.spyOn(WebSocketService, 'broadcastOrderUpdate').mockImplementation(() => undefined);
        const json = jest.fn();
        const next = jest.fn() as unknown as NextFunction;

        await OrderController.cancel(
            requestFor(['MESERO', 'ADMIN']),
            { json } as unknown as Response,
            next,
        );

        expect(cancel).toHaveBeenCalledWith(
            41,
            1,
            7,
            'Solicitado por cliente',
            { wasteWarehouseId: undefined },
        );
        expect(json).toHaveBeenCalledWith(expect.objectContaining({ success: true }));
        expect(next).not.toHaveBeenCalled();
    });
});

describe('order cancellation kitchen CANCELACION notice', () => {
    const preparedOrder = {
        id: 41, branchId: 3, userId: 5, status: 'SENT_TO_KITCHEN', financialStatus: 'UNPAID',
        invoiceNumber: null, discountCode: null, tableId: null, closedAt: null,
        payments: [], fiscalCreditNotes: [],
        items: [{ id: 10, quantity: 1, subtotal: 10, sentAt: new Date('2026-12-08T12:00:00Z'), menuItem: { recipes: [] } }]
    };

    function cancelTx(order: Record<string, unknown> = preparedOrder) {
        return {
            $queryRaw: jest.fn(async (_strings: TemplateStringsArray) => [] as unknown[]),
            order: {
                findFirst: jest.fn(async () => order),
                update: jest.fn(async (args: { data: Record<string, unknown> }) => ({ ...order, ...args.data }))
            },
            orderItem: { updateMany: jest.fn(async (_args: unknown) => ({ count: 1 })) },
            user: {
                findFirst: jest.fn(async () => ({ id: 8 })),
                findUnique: jest.fn(async (_args: unknown) => ({ name: 'Gerente Luis' }))
            },
            warehouse: { findFirst: jest.fn(async () => ({ id: 2 })) },
            kitchenBatch: { count: jest.fn(async () => 1) },
            kitchenPrintJob: {
                updateMany: jest.fn(async (_args: unknown) => ({ count: 1 })),
                create: jest.fn(async (_args: unknown) => ({ id: 700 }))
            },
            auditLog: { create: jest.fn(async () => ({})) }
        };
    }

    function arrange() {
        jest.spyOn(OrderService, 'readOrderTableIdOutsideTransaction').mockResolvedValue(null);
        const consume = jest.spyOn(InventoryConsumptionService, 'consumeForOrder')
            .mockResolvedValue({ consumed: true, negativeProductIds: [] });
        const lockOrder = jest.spyOn(OrderService, 'lockTableThenOrder');
        return { consume, lockOrder };
    }

    it('records the cancellation after the Table -> Order lock and before the waste and status changes', async () => {
        const { consume, lockOrder } = arrange();
        const tx = cancelTx();
        const recordCancel = jest.spyOn(KitchenPrintService, 'recordCancel').mockResolvedValue();

        await OrderService.cancelWithTransaction(tx as never, 41, 1, 8, 'Cliente se fue', { wasteWarehouseId: 2 });

        expect(recordCancel).toHaveBeenCalledTimes(1);
        expect(recordCancel).toHaveBeenCalledWith(tx as never, {
            companyId: 1, orderId: 41, actorName: 'Gerente Luis', reason: 'Cliente se fue'
        });
        const at = recordCancel.mock.invocationCallOrder[0];
        expect(at).toBeGreaterThan(lockOrder.mock.invocationCallOrder[0]);
        expect(at).toBeLessThan(consume.mock.invocationCallOrder[0]);
        expect(at).toBeLessThan(tx.order.update.mock.invocationCallOrder[0]);
        expect(tx.user.findUnique).toHaveBeenCalledWith({ where: { id: 8 }, select: { name: true } });
    });

    it('creates the CANCELACION job and skips unprinted comandas through the same tx', async () => {
        arrange();
        const tx = cancelTx();
        tx.$queryRaw.mockImplementation(async (strings: TemplateStringsArray) => (
            /FROM `KitchenPrintJob`/.test(strings.join('?'))
                ? [
                    { id: 500, companyId: 1, kitchenBatchId: 7, status: 'PRINTED', hasSnapshot: 1 },
                    { id: 501, companyId: 1, kitchenBatchId: 8, status: 'PENDING', hasSnapshot: 0 }
                ]
                : []
        ));

        await OrderService.cancelWithTransaction(tx as never, 41, 1, 8, 'Cliente se fue', { wasteWarehouseId: 2 });

        expect(tx.kitchenPrintJob.updateMany).toHaveBeenCalledWith({
            where: { id: { in: [501] }, status: 'PENDING' },
            data: { status: 'SKIPPED' }
        });
        expect(tx.kitchenPrintJob.create).toHaveBeenCalledWith({
            data: expect.objectContaining({
                kind: 'CANCELACION',
                payload: expect.objectContaining({ actor: 'Gerente Luis', reason: 'Cliente se fue' })
            })
        });
    });

    it('records nothing when the order is already cancelled', async () => {
        arrange();
        const tx = cancelTx({ ...preparedOrder, status: 'CANCELLED' });
        const recordCancel = jest.spyOn(KitchenPrintService, 'recordCancel').mockResolvedValue();

        await expect(OrderService.cancelWithTransaction(tx as never, 41, 1, 8, 'x')).rejects.toThrow();

        expect(recordCancel).not.toHaveBeenCalled();
    });

    it('a failure recording the notice fails the cancellation', async () => {
        arrange();
        const tx = cancelTx();
        jest.spyOn(KitchenPrintService, 'recordCancel').mockRejectedValue(new Error('notice insert failed'));

        await expect(OrderService.cancelWithTransaction(tx as never, 41, 1, 8, 'Cliente se fue', { wasteWarehouseId: 2 }))
            .rejects.toThrow('notice insert failed');
        expect(tx.order.update).not.toHaveBeenCalled();
    });

    it('the fiscal invoice cancellation takes the Order lock before any plain read in its tx', async () => {
        jest.spyOn(OrderService, 'readOrderTableIdOutsideTransaction').mockResolvedValue(null);
        const tx = cancelTx();
        tx.order.findFirst.mockResolvedValue(null as never);
        const sql: string[] = [];
        tx.$queryRaw.mockImplementation(async (strings: TemplateStringsArray) => {
            sql.push(strings.join('?'));
            return [];
        });
        jest.spyOn(prisma, '$transaction')
            .mockImplementation((async (callback: (db: typeof tx) => unknown) => callback(tx)) as never);

        await expect(InvoiceCancellationService.cancel(41, 1, 8, {
            idempotencyKey: 'cancel-41-0001', reason: 'Factura con error'
        })).rejects.toThrow(/not found/i);

        expect(sql[0]).toMatch(/FROM `Order`.*FOR UPDATE/);
        expect(tx.$queryRaw.mock.invocationCallOrder[0]).toBeLessThan(tx.order.findFirst.mock.invocationCallOrder[0]);
    });
});
