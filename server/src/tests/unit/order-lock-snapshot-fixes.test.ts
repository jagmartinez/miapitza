import type { NextFunction, Request, Response } from 'express';
import { afterEach, describe, expect, it, jest } from '@jest/globals';
import prisma from '../../utils/prisma';
import { OrderService } from '../../services/order.service';
import { OrderController } from '../../controllers/order.controller';
import { DynamicPricingService } from '../../services/dynamic-pricing.service';
import { KitchenNotificationService } from '../../services/kitchen-notification.service';
import { WebSocketService } from '../../services/websocket.service';
import { BranchScopeError } from '../../utils/branch-scope';

afterEach(() => {
    jest.restoreAllMocks();
});

type Row = Record<string, unknown>;

function useTx<T extends object>(tx: T) {
    jest.spyOn(prisma, '$transaction').mockImplementation(
        (async (callback: (db: T) => unknown) => callback(tx)) as never
    );
}

// -- updateItem / removeItem: the Order lock must precede every plain read ---
function lineTx(itemOrderId = 41) {
    const order = {
        id: itemOrderId, companyId: 1, branchId: 3, status: 'OPEN', invoiceNumber: null, preInvoicedAt: null,
        discount: 0, discountCode: null, tipAmount: 0, payments: [],
    };
    const item = {
        id: 10, orderId: itemOrderId, menuItemId: 3, quantity: 3, price: 10, subtotal: 30, notes: null,
        sentAt: null, voidedAt: null, order,
    };
    return {
        $queryRaw: jest.fn(async () => []),
        orderItem: {
            findFirst: jest.fn(async (_a: unknown) => ({ orderId: 41 })),
            findUnique: jest.fn(async (_a: unknown) => item),
            update: jest.fn(async (args: { data: Row }) => ({ ...item, ...args.data })),
            delete: jest.fn(async (_a: unknown) => ({})),
            findMany: jest.fn(async () => [{ subtotal: 20 }]),
        },
        order: { update: jest.fn(async (_a: unknown) => ({})) },
        kitchenBatch: { count: jest.fn(async () => 0) },
        setting: { findMany: jest.fn(async () => []), findUnique: jest.fn(async () => null) },
        promotion: { findFirst: jest.fn(async () => null) },
        menuItem: { findFirst: jest.fn(async () => ({ id: 3 })) },
    };
}

const lineActions = [
    ['updateItem', () => OrderService.updateItem(10, 1, 3, { quantity: 2 })],
    ['removeItem', () => OrderService.removeItem(10, 1, 3)],
] as const;

describe('line edits lock the Order before the first snapshot read', () => {
    it.each(lineActions)('%s: no plain read inside the tx precedes the Order FOR UPDATE', async (_n, run) => {
        const lookup = jest.spyOn(prisma.orderItem, 'findFirst').mockResolvedValue({ orderId: 41 } as never);
        const tx = lineTx();
        useTx(tx);

        await run();

        // The scoped orderId lookup runs outside the transaction.
        expect(lookup).toHaveBeenCalledWith(expect.objectContaining({
            where: { id: 10, order: { companyId: 1, branchId: 3 } },
        }));
        expect(tx.orderItem.findFirst).not.toHaveBeenCalled();
        const lockOrder = tx.$queryRaw.mock.invocationCallOrder[0];
        expect(lockOrder).toBeLessThan(tx.orderItem.findUnique.mock.invocationCallOrder[0]);
    });

    it.each(lineActions)('%s: a line that moved to another order meanwhile is not touched', async (_n, run) => {
        jest.spyOn(prisma.orderItem, 'findFirst').mockResolvedValue({ orderId: 41 } as never);
        const tx = lineTx(99);
        useTx(tx);

        await expect(run()).rejects.toThrow(/no encontrada/i);
        expect(tx.orderItem.update).not.toHaveBeenCalled();
        expect(tx.orderItem.delete).not.toHaveBeenCalled();
        expect(tx.order.update).not.toHaveBeenCalled();
    });

    it.each(lineActions)('%s: unknown / out-of-scope line is not found and opens no transaction', async (_n, run) => {
        jest.spyOn(prisma.orderItem, 'findFirst').mockResolvedValue(null as never);
        const tx = lineTx();
        useTx(tx);

        await expect(run()).rejects.toThrow(/no encontrada/i);
        expect(tx.$queryRaw).not.toHaveBeenCalled();
    });
});

// -- create merge path keeps fiscal data the request did not send ------------
describe('OrderService.create merge into the open table order', () => {
    function mergeTx(existing: Row) {
        return {
            branch: { findFirst: jest.fn(async () => ({ id: 3 })) },
            $queryRaw: jest.fn(async () => []),
            table: { findFirst: jest.fn(async () => ({ id: 9, branchId: 3, status: 'OCCUPIED', activeTableGroupId: null })) },
            menuItem: { findFirst: jest.fn(async () => ({ id: 7, price: 10, modifierGroups: [], _count: { recipes: 1 } })) },
            orderItem: {
                create: jest.fn(async (_a: unknown) => ({})),
                findMany: jest.fn(async () => [{ subtotal: 10 }]),
            },
            setting: { findMany: jest.fn(async () => []), findUnique: jest.fn(async () => null) },
            promotion: { findFirst: jest.fn(async () => null) },
            order: {
                findFirst: jest.fn(async () => existing),
                update: jest.fn(async (_a: unknown) => ({})),
                findUnique: jest.fn(async () => ({ id: 55 })),
            },
        };
    }
    const existing = () => ({
        id: 55, branchId: 3, status: 'OPEN', invoiceNumber: null, preInvoicedAt: null, items: [], payments: [],
        discount: 0, discountCode: null, tipAmount: 0, customerName: 'Ana', customerEmail: 'ana@x.com',
    });
    const updateData = (tx: ReturnType<typeof mergeTx>) =>
        (tx.order.update.mock.calls[0][0] as { data: Row }).data;

    it('omitted fiscal fields are not nulled on the existing order', async () => {
        jest.spyOn(DynamicPricingService, 'getPrice').mockResolvedValue(10 as never);
        const tx = mergeTx(existing());
        useTx(tx);

        await OrderService.create(1, { branchId: 3, tableId: 9, userId: 5, items: [{ menuItemId: 7, quantity: 1 }] } as never);

        const data = updateData(tx);
        expect(Object.keys(data).filter((k) => k.startsWith('customer'))).toEqual([]);
    });

    it('only the fiscal fields the request sent are written', async () => {
        jest.spyOn(DynamicPricingService, 'getPrice').mockResolvedValue(10 as never);
        const tx = mergeTx(existing());
        useTx(tx);

        await OrderService.create(1, {
            branchId: 3, tableId: 9, userId: 5, customerEmail: ' b@y.com ', items: [{ menuItemId: 7, quantity: 1 }],
        } as never);

        const data = updateData(tx);
        expect(Object.keys(data).filter((k) => k.startsWith('customer'))).toEqual(['customerEmail']);
        expect(data.customerEmail).toBe('b@y.com');
    });

    it('a new order still stores every fiscal field (null when omitted)', async () => {
        const tx = {
            ...mergeTx(existing()),
            order: {
                findFirst: jest.fn(async () => null),
                create: jest.fn(async (_a: unknown) => ({ id: 70, branchId: 3, total: 0, discount: 0, tipAmount: 0 })),
                update: jest.fn(async (_a: unknown) => ({})),
                findUnique: jest.fn(async () => ({ id: 70 })),
            },
        };
        useTx(tx);

        await OrderService.create(1, { branchId: 3, userId: 5 } as never);

        const data = (tx.order.create.mock.calls[0][0] as { data: Row }).data;
        expect(data).toMatchObject({ customerName: null, customerEmail: null, customerTaxId: null });
    });
});

// -- controller: post-commit notifications are best effort -------------------
function kitchenRequest(): Request {
    return {
        params: { id: '41' },
        body: { kitchenBatchId: 7 },
        user: { userId: 5, companyId: 1, branchId: 3, role: 'COCINA', roles: ['COCINA'] },
    } as unknown as Request;
}

describe('kitchen ready / release survive a failed notification', () => {
    it('ready: notifyReady failure still answers success and still broadcasts', async () => {
        jest.spyOn(console, 'error').mockImplementation(() => undefined);
        jest.spyOn(OrderService, 'getById').mockResolvedValue({ id: 41, branchId: 3 } as never);
        jest.spyOn(OrderService, 'markKitchenBatchReady').mockResolvedValue({
            changed: true, branchId: 3, kitchenBatchId: 7, order: { id: 41, branchId: 3 },
        } as never);
        jest.spyOn(KitchenNotificationService, 'notifyReady').mockRejectedValue(new Error('push down'));
        const ready = jest.spyOn(WebSocketService, 'broadcastOrderReady').mockImplementation(() => undefined as never);
        const update = jest.spyOn(WebSocketService, 'broadcastOrderUpdate').mockImplementation(() => undefined as never);
        const res = { json: jest.fn() } as unknown as Response;
        const next = jest.fn();

        await OrderController.markKitchenReady(kitchenRequest(), res, next as unknown as NextFunction);

        expect(next).not.toHaveBeenCalled();
        expect(res.json).toHaveBeenCalledWith(expect.objectContaining({ success: true }));
        expect(ready).toHaveBeenCalledTimes(1);
        expect(update).toHaveBeenCalledWith(41, 'KITCHEN_READY', expect.anything(), expect.anything());
    });

    it('ready: a throwing broadcast does not turn the committed ready into an error', async () => {
        jest.spyOn(console, 'error').mockImplementation(() => undefined);
        jest.spyOn(OrderService, 'getById').mockResolvedValue({ id: 41, branchId: 3 } as never);
        jest.spyOn(OrderService, 'markKitchenBatchReady').mockResolvedValue({
            changed: true, branchId: 3, kitchenBatchId: 7, order: { id: 41, branchId: 3 },
        } as never);
        jest.spyOn(KitchenNotificationService, 'notifyReady').mockResolvedValue(undefined as never);
        jest.spyOn(WebSocketService, 'broadcastOrderReady').mockImplementation(() => { throw new Error('ws'); });
        jest.spyOn(WebSocketService, 'broadcastOrderUpdate').mockImplementation(() => undefined as never);
        const res = { json: jest.fn() } as unknown as Response;
        const next = jest.fn();

        await OrderController.markKitchenReady(kitchenRequest(), res, next as unknown as NextFunction);

        expect(next).not.toHaveBeenCalled();
        expect(res.json).toHaveBeenCalledTimes(1);
    });

    it('release: notifyReleased failure still answers success and still broadcasts', async () => {
        jest.spyOn(console, 'error').mockImplementation(() => undefined);
        jest.spyOn(OrderService, 'getById').mockResolvedValue({ id: 41, branchId: 3 } as never);
        jest.spyOn(OrderService, 'releaseFromKitchen').mockResolvedValue({
            changed: true, branchId: 3, kitchenBatchId: 7, autoDelivered: false, order: { id: 41, branchId: 3 },
        } as never);
        jest.spyOn(KitchenNotificationService, 'notifyReleased').mockRejectedValue(new Error('push down'));
        const update = jest.spyOn(WebSocketService, 'broadcastOrderUpdate').mockImplementation(() => undefined as never);
        const res = { json: jest.fn() } as unknown as Response;
        const next = jest.fn();

        await OrderController.releaseKitchenOrder(kitchenRequest(), res, next as unknown as NextFunction);

        expect(next).not.toHaveBeenCalled();
        expect(res.json).toHaveBeenCalledWith(expect.objectContaining({ success: true }));
        expect(update).toHaveBeenCalledWith(41, 'KITCHEN_RELEASED', expect.anything(), expect.anything());
    });
});

// -- controller: removeItem forwards BranchScopeError (403) ------------------
describe('OrderController.removeItem branch scope', () => {
    it('forwards a BranchScopeError untouched', async () => {
        const error = new BranchScopeError('sin sucursal');
        jest.spyOn(OrderService, 'removeItem').mockRejectedValue(error);
        const next = jest.fn();
        const req = {
            params: { itemId: '10' },
            user: { userId: 5, companyId: 1, branchId: 3, role: 'MESERO', roles: ['MESERO'] },
        } as unknown as Request;

        await OrderController.removeItem(req, { json: jest.fn() } as unknown as Response, next as unknown as NextFunction);

        expect(next).toHaveBeenCalledWith(error);
    });
});
