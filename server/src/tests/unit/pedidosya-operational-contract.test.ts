import { afterEach, describe, expect, it, jest } from '@jest/globals';

import prisma from '../../utils/prisma';
import { PedidosYaService } from '../../services/pedidosya.service';
import { OrderService } from '../../services/order.service';
import { AuditLogService } from '../../services/audit-log.service';
import { KitchenPrintService } from '../../services/kitchen-print.service';
import { WebSocketService } from '../../services/websocket.service';

const originalTimeout = process.env.PEDIDOSYA_HTTP_TIMEOUT_MS;

afterEach(() => {
    jest.restoreAllMocks();
    if (originalTimeout === undefined) delete process.env.PEDIDOSYA_HTTP_TIMEOUT_MS;
    else process.env.PEDIDOSYA_HTTP_TIMEOUT_MS = originalTimeout;
});

describe('PedidosYa outbound operational contract', () => {
    it('uses sandbox plus an abortable deadline and persists only a successful token', async () => {
        process.env.PEDIDOSYA_HTTP_TIMEOUT_MS = '750';
        jest.spyOn(prisma.pedidosYaConfig, 'findFirst').mockResolvedValue({
            id: 3,
            companyId: 1,
            branchId: null,
            active: true,
            environment: 'sandbox',
            clientId: 'sandbox-client',
            clientSecret: 'sandbox-secret',
            refreshToken: null
        } as never);
        const update = jest.spyOn(prisma.pedidosYaConfig, 'update').mockResolvedValue({} as never);
        const network = jest.spyOn(global, 'fetch').mockResolvedValue({
            ok: true,
            json: async () => ({ access_token: 'ephemeral-token', expires_in: 60 })
        } as Response);

        await expect(PedidosYaService.refreshAccessToken(1, null)).resolves.toBe('ephemeral-token');

        expect(network).toHaveBeenCalledWith(
            'https://api-sandbox.pedidosya.com/oauth/token',
            expect.objectContaining({ method: 'POST', signal: expect.any(AbortSignal) })
        );
        expect(update).toHaveBeenCalledTimes(1);
    });

    it('does not open a network request with an invalid timeout configuration', async () => {
        process.env.PEDIDOSYA_HTTP_TIMEOUT_MS = 'infinite';
        jest.spyOn(prisma.pedidosYaConfig, 'findFirst').mockResolvedValue({
            id: 3,
            companyId: 1,
            branchId: null,
            active: true,
            environment: 'sandbox',
            clientId: 'sandbox-client',
            clientSecret: 'sandbox-secret'
        } as never);
        const network = jest.spyOn(global, 'fetch');

        await expect(PedidosYaService.refreshAccessToken(1, null)).rejects.toThrow(/250 y 60000/);

        expect(network).not.toHaveBeenCalled();
    });

    it('acknowledges a replayed NEW_ORDER without creating a duplicate local order', async () => {
        jest.spyOn(prisma.pedidosYaWebhookLog, 'create').mockResolvedValue({ id: 20 } as never);
        const logUpdate = jest.spyOn(prisma.pedidosYaWebhookLog, 'update').mockResolvedValue({} as never);
        jest.spyOn(prisma.pedidosYaOrderSync, 'findFirst').mockResolvedValue({ id: 4, orderId: 9 } as never);
        const orderCreate = jest.spyOn(prisma.order, 'create');

        await expect(PedidosYaService.processWebhook(1, 'NEW_ORDER', { id: 'PY-100' }))
            .resolves.toEqual({ status: 'PROCESSED', logId: 20 });

        expect(orderCreate).not.toHaveBeenCalled();
        expect(logUpdate).toHaveBeenCalledWith(expect.objectContaining({
            where: { id: 20 },
            data: expect.objectContaining({ status: 'PROCESSED' })
        }));
    });

    it('treats an already-cancelled provider replay as idempotent and reconciles the sync row', async () => {
        jest.spyOn(prisma.pedidosYaWebhookLog, 'create').mockResolvedValue({ id: 21 } as never);
        jest.spyOn(prisma.pedidosYaWebhookLog, 'update').mockResolvedValue({} as never);
        jest.spyOn(prisma.pedidosYaOrderSync, 'findFirst').mockResolvedValue({
            id: 4, orderId: 9, externalId: 'PY-100'
        } as never);
        jest.spyOn(prisma.pedidosYaConfig, 'findMany').mockResolvedValue([{
            id: 2, companyId: 1, branchId: null, active: true, defaultWarehouseId: 5
        }] as never);
        jest.spyOn(prisma.user, 'findFirst').mockResolvedValue({ id: 7 } as never);
        jest.spyOn(OrderService, 'cancel').mockRejectedValue(new Error('La orden ya está cancelada'));
        const syncUpdate = jest.spyOn(prisma.pedidosYaOrderSync, 'update').mockResolvedValue({} as never);

        await expect(PedidosYaService.processWebhook(1, 'ORDER_CANCELLED', { id: 'PY-100' }))
            .resolves.toEqual({ status: 'PROCESSED', logId: 21 });

        expect(syncUpdate).toHaveBeenCalledWith(expect.objectContaining({
            where: { id: 4 },
            data: expect.objectContaining({ externalStatus: 'CANCELLED', internalStatus: 'CANCELLED' })
        }));
    });

    function arrangeCancel() {
        jest.spyOn(prisma.pedidosYaWebhookLog, 'create').mockResolvedValue({ id: 23 } as never);
        jest.spyOn(prisma.pedidosYaWebhookLog, 'update').mockResolvedValue({} as never);
        jest.spyOn(prisma.pedidosYaOrderSync, 'findFirst').mockResolvedValue({
            id: 4, orderId: 9, externalId: 'PY-100'
        } as never);
        jest.spyOn(prisma.pedidosYaConfig, 'findMany').mockResolvedValue([{
            id: 2, companyId: 1, branchId: null, active: true, defaultWarehouseId: 5
        }] as never);
        jest.spyOn(prisma.user, 'findFirst').mockResolvedValue({ id: 7 } as never);
        jest.spyOn(prisma.pedidosYaOrderSync, 'update').mockResolvedValue({} as never);
    }

    it('announces KITCHEN_PRINT_JOB after a channel cancellation commits (possible CANCELACION)', async () => {
        arrangeCancel();
        const cancel = jest.spyOn(OrderService, 'cancel').mockResolvedValue({ id: 9, branchId: 3 } as never);
        const event = jest.spyOn(WebSocketService, 'broadcastKitchenPrintJob').mockImplementation(() => undefined);

        await expect(PedidosYaService.processWebhook(1, 'ORDER_CANCELLED', { id: 'PY-100' }))
            .resolves.toEqual({ status: 'PROCESSED', logId: 23 });

        expect(event).toHaveBeenCalledWith({ companyId: 1, branchId: 3, roles: ['COCINA', 'CHEF', 'ADMIN', 'SUPERADMIN'] });
        expect(event.mock.invocationCallOrder[0]).toBeGreaterThan(cancel.mock.invocationCallOrder[0]);
    });

    it('an already-cancelled replay announces nothing', async () => {
        arrangeCancel();
        jest.spyOn(OrderService, 'cancel').mockRejectedValue(new Error('La orden ya está cancelada'));
        const event = jest.spyOn(WebSocketService, 'broadcastKitchenPrintJob').mockImplementation(() => undefined);

        await PedidosYaService.processWebhook(1, 'ORDER_CANCELLED', { id: 'PY-100' });

        expect(event).not.toHaveBeenCalled();
    });

    it('rejects an unmapped NEW_ORDER before opening the order transaction', async () => {
        jest.spyOn(prisma.pedidosYaWebhookLog, 'create').mockResolvedValue({ id: 22 } as never);
        const logUpdate = jest.spyOn(prisma.pedidosYaWebhookLog, 'update').mockResolvedValue({} as never);
        jest.spyOn(prisma.pedidosYaOrderSync, 'findFirst').mockResolvedValue(null);
        jest.spyOn(prisma.pedidosYaConfig, 'findMany').mockResolvedValue([{
            id: 2, companyId: 1, branchId: 3, active: true, autoAcceptOrders: false
        }] as never);
        jest.spyOn(prisma.branch, 'findFirst').mockResolvedValue({ id: 3 } as never);
        jest.spyOn(prisma.salesChannelConfig, 'findUnique').mockResolvedValue(null);
        jest.spyOn(
            PedidosYaService as unknown as { mapOrderItems: (...args: unknown[]) => Promise<unknown> },
            'mapOrderItems'
        ).mockResolvedValue({ mapped: [], unmapped: ['Producto externo'] });
        const transaction = jest.spyOn(prisma, '$transaction');

        await expect(PedidosYaService.processWebhook(1, 'NEW_ORDER', {
            id: 'PY-UNMAPPED',
            items: [{ id: 'ext-1', name: 'Producto externo', quantity: 1, price: 10 }]
        })).rejects.toThrow(/sin mapeo/i);

        expect(transaction).not.toHaveBeenCalled();
        expect(logUpdate).toHaveBeenLastCalledWith(expect.objectContaining({
            where: { id: 22 },
            data: expect.objectContaining({ status: 'FAILED', errorMessage: expect.stringMatching(/sin mapeo/i) })
        }));
    });
});

describe('PedidosYa auto-accepted NEW_ORDER kitchen print job', () => {
    function arrange(autoAcceptOrders: boolean) {
        jest.spyOn(prisma.pedidosYaWebhookLog, 'create').mockResolvedValue({ id: 30 } as never);
        jest.spyOn(prisma.pedidosYaWebhookLog, 'update').mockResolvedValue({} as never);
        jest.spyOn(prisma.pedidosYaOrderSync, 'findFirst').mockResolvedValue(null);
        jest.spyOn(prisma.pedidosYaConfig, 'findMany').mockResolvedValue([{
            id: 2, companyId: 1, branchId: 3, active: true, autoAcceptOrders
        }] as never);
        jest.spyOn(prisma.branch, 'findFirst').mockResolvedValue({ id: 3 } as never);
        jest.spyOn(prisma.salesChannelConfig, 'findUnique').mockResolvedValue(null);
        jest.spyOn(prisma.user, 'findFirst').mockResolvedValue({ id: 7 } as never);
        jest.spyOn(AuditLogService, 'log').mockResolvedValue(undefined as never);
        jest.spyOn(
            PedidosYaService as unknown as { mapOrderItems: (...args: unknown[]) => Promise<unknown> },
            'mapOrderItems'
        ).mockResolvedValue({ mapped: [{ menuItemId: 5, quantity: 2, price: 10, notes: null }], unmapped: [] });
        const tx = {
            pedidosYaOrderSync: {
                findUnique: jest.fn(async () => null),
                create: jest.fn(async (_args: unknown) => ({ id: 1 }))
            },
            order: { create: jest.fn(async (_args: unknown) => ({ id: 41 })) },
            kitchenBatch: { create: jest.fn(async (_args: unknown) => ({ id: 81 })) },
            orderItem: { updateMany: jest.fn(async (_args: unknown) => ({ count: 1 })) },
            kitchenPrintJob: { create: jest.fn(async (_args: unknown) => ({ id: 500 })) }
        };
        jest.spyOn(prisma, '$transaction')
            .mockImplementation((async (callback: (db: typeof tx) => unknown) => callback(tx)) as never);
        const createJob = jest.spyOn(KitchenPrintService, 'createComandaJob');
        return { tx, createJob };
    }

    const payload = { id: 'PY-200', items: [{ id: 'ext-1', name: 'Pizza', quantity: 2, price: 10 }] };

    it('creates the COMANDA job for the first batch inside the same transaction', async () => {
        const { tx, createJob } = arrange(true);

        await expect(PedidosYaService.processWebhook(1, 'NEW_ORDER', payload))
            .resolves.toEqual({ status: 'PROCESSED', logId: 30 });

        expect(createJob).toHaveBeenCalledTimes(1);
        expect(createJob).toHaveBeenCalledWith(tx as never, { companyId: 1, branchId: 3, orderId: 41, kitchenBatchId: 81 });
        expect(tx.kitchenPrintJob.create).toHaveBeenCalledWith({
            data: expect.objectContaining({ kitchenBatchId: 81, kind: 'COMANDA', status: 'PENDING' })
        });
        expect(createJob.mock.invocationCallOrder[0]).toBeGreaterThan(tx.kitchenBatch.create.mock.invocationCallOrder[0]);
    });

    it('creates no job when the order waits for manual acceptance', async () => {
        const { tx, createJob } = arrange(false);
        const event = jest.spyOn(WebSocketService, 'broadcastKitchenPrintJob').mockImplementation(() => undefined);

        await PedidosYaService.processWebhook(1, 'NEW_ORDER', payload);

        expect(tx.kitchenBatch.create).not.toHaveBeenCalled();
        expect(createJob).not.toHaveBeenCalled();
        expect(event).not.toHaveBeenCalled();
    });

    it('announces KITCHEN_PRINT_JOB to the kitchen after the auto-accepted order commits', async () => {
        const { tx } = arrange(true);
        const event = jest.spyOn(WebSocketService, 'broadcastKitchenPrintJob').mockImplementation(() => undefined);

        await PedidosYaService.processWebhook(1, 'NEW_ORDER', payload);

        expect(event).toHaveBeenCalledWith({ companyId: 1, branchId: 3, roles: ['COCINA', 'CHEF', 'ADMIN', 'SUPERADMIN'] });
        expect(event.mock.invocationCallOrder[0]).toBeGreaterThan(tx.pedidosYaOrderSync.create.mock.invocationCallOrder[0]);
    });

    it('a failing event never fails the processed webhook', async () => {
        arrange(true);
        jest.spyOn(WebSocketService, 'broadcastKitchenPrintJob').mockImplementation(() => { throw new Error('ws down'); });

        await expect(PedidosYaService.processWebhook(1, 'NEW_ORDER', payload))
            .resolves.toEqual({ status: 'PROCESSED', logId: 30 });
    });
});
