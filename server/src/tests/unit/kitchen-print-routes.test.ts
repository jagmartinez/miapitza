import fs from 'node:fs';
import path from 'node:path';
import type { NextFunction, Request, Response } from 'express';
import { afterEach, describe, expect, it, jest } from '@jest/globals';
import prisma from '../../utils/prisma';
import { OrderController } from '../../controllers/order.controller';
import { TableController } from '../../controllers/table.controller';
import { InvoiceController } from '../../controllers/invoice.controller';
import { OrderService } from '../../services/order.service';
import { TableService } from '../../services/table.service';
import { TableAccountService } from '../../services/table-account.service';
import { InvoiceCancellationService } from '../../services/invoice-cancellation.service';
import { KitchenPrintEmptyError, KitchenPrintService } from '../../services/kitchen-print.service';
import { WebSocketService } from '../../services/websocket.service';
import { BranchScopeError } from '../../utils/branch-scope';

afterEach(() => {
    jest.restoreAllMocks();
});

const KITCHEN_ROLES = ['COCINA', 'CHEF', 'ADMIN', 'SUPERADMIN'];

type ReqParts = { params?: Record<string, string>; query?: Record<string, string>; body?: Record<string, unknown>; user?: Record<string, unknown> };

const COOK = { userId: 5, companyId: 1, branchId: 3, role: 'COCINA', roles: ['COCINA'] };
const ADMIN = { userId: 2, companyId: 1, branchId: null, role: 'ADMIN', roles: ['ADMIN'] };

function req(parts: ReqParts): Request {
    return {
        params: parts.params ?? {},
        query: parts.query ?? {},
        body: parts.body ?? {},
        headers: {},
        user: parts.user ?? COOK
    } as unknown as Request;
}

function call(handler: (r: Request, s: Response, n: NextFunction) => Promise<unknown>, request: Request) {
    const res = { json: jest.fn(), status: jest.fn() } as unknown as Response & { json: jest.Mock; status: jest.Mock };
    (res.status as jest.Mock).mockReturnValue(res);
    const next = jest.fn();
    return handler(request, res, next as unknown as NextFunction).then(() => ({ res, next }));
}

describe('kitchen print routes: contract', () => {
    const routes = fs.readFileSync(path.resolve(__dirname, '../../routes/order.routes.ts'), 'utf8');
    const kds = "requirePermission('kds.view', 'SUPERADMIN', 'ADMIN', 'COCINA', 'CHEF')";

    it.each([
        ["router.get('/kitchen/print-jobs/pending'", kds],
        ["router.post('/kitchen/print-jobs/:id/claim'", kds],
        ["router.post('/kitchen/print-jobs/:id/printed'", kds],
        ["router.post('/kitchen/print-jobs/:id/release'", kds],
        ["router.post('/kitchen/batches/:batchId/reprint'", kds],
        ["router.post('/kitchen/print-settings/enable'", "requirePermission('printers.manage', 'SUPERADMIN', 'ADMIN')"]
    ])('%s is guarded by %s and declared before /:id', (route, guard) => {
        const line = routes.split('\n').find((candidate) => candidate.includes(route));
        expect(line).toBeDefined();
        expect(line).toContain(guard);
        expect(routes.indexOf(route)).toBeLessThan(routes.indexOf("router.get('/:id'"));
    });
});

describe('kitchen print routes: branch scope', () => {
    it('a company-wide user without branchId gets 400 "Indique la sucursal"', async () => {
        const pending = jest.spyOn(KitchenPrintService, 'pending').mockResolvedValue([]);
        const { next } = await call(OrderController.getKitchenPrintJobsPending, req({ user: ADMIN }));
        expect(next).toHaveBeenCalledWith({ statusCode: 400, message: 'Indique la sucursal' });
        expect(pending).not.toHaveBeenCalled();
    });

    it('a branch user without branchId also gets 400 (branchId is always explicit)', async () => {
        const claim = jest.spyOn(KitchenPrintService, 'claim').mockResolvedValue({ claimed: false });
        const { next } = await call(OrderController.claimKitchenPrintJob, req({ params: { id: '9' } }));
        expect(next).toHaveBeenCalledWith({ statusCode: 400, message: 'Indique la sucursal' });
        expect(claim).not.toHaveBeenCalled();
    });

    it.each([
        ['pending', () => OrderController.getKitchenPrintJobsPending, req({ query: { branchId: '4' } })],
        ['claim', () => OrderController.claimKitchenPrintJob, req({ params: { id: '9' }, body: { branchId: 4 } })],
        ['reprint', () => OrderController.reprintKitchenBatch, req({ params: { batchId: '7' }, body: { branchId: 4 } })],
        ['enable', () => OrderController.enableKitchenAutoPrint, req({ body: { branchId: 4 } })]
    ])('%s with another branch is a scope error for a branch user', async (_name, handler, request) => {
        const services = [
            jest.spyOn(KitchenPrintService, 'pending').mockResolvedValue([]),
            jest.spyOn(KitchenPrintService, 'claim').mockResolvedValue({ claimed: false }),
            jest.spyOn(KitchenPrintService, 'reprintBatch').mockResolvedValue({} as never),
            jest.spyOn(KitchenPrintService, 'enableAutoPrint').mockResolvedValue(new Date())
        ];
        const { next } = await call(handler(), request);
        expect(next).toHaveBeenCalledWith(expect.any(BranchScopeError));
        for (const service of services) expect(service).not.toHaveBeenCalled();
    });

    it('a company-wide user may name any branch of its company', async () => {
        const pending = jest.spyOn(KitchenPrintService, 'pending').mockResolvedValue([]);
        const { res } = await call(OrderController.getKitchenPrintJobsPending, req({ user: ADMIN, query: { branchId: '4' } }));
        expect(pending).toHaveBeenCalledWith(1, 4);
        expect(res.json).toHaveBeenCalledWith({ success: true, data: [] });
    });
});

describe('kitchen print routes: responses', () => {
    it('pending returns { data: { id, createdAt }[] }', async () => {
        const createdAt = new Date('2026-12-08T12:00:00Z');
        jest.spyOn(KitchenPrintService, 'pending').mockResolvedValue([{ id: 11, createdAt }]);
        const { res } = await call(OrderController.getKitchenPrintJobsPending, req({ query: { branchId: '3' } }));
        expect(res.json).toHaveBeenCalledWith({ success: true, data: [{ id: 11, createdAt }] });
    });

    it('claim returns { data: { claimed, token, payload } } and passes company, branch, job', async () => {
        const payload = { kind: 'CANCELACION', notice: { kind: 'CANCELACION' } } as never;
        const claim = jest.spyOn(KitchenPrintService, 'claim').mockResolvedValue({ claimed: true, token: 'tok', payload });
        const { res } = await call(OrderController.claimKitchenPrintJob, req({ params: { id: '9' }, body: { branchId: 3 } }));
        expect(claim).toHaveBeenCalledWith(1, 3, 9);
        expect(res.json).toHaveBeenCalledWith({ success: true, data: { claimed: true, token: 'tok', payload } });
    });

    it('claim not won returns { data: { claimed: false } }', async () => {
        jest.spyOn(KitchenPrintService, 'claim').mockResolvedValue({ claimed: false });
        const { res } = await call(OrderController.claimKitchenPrintJob, req({ params: { id: '9' }, body: { branchId: 3 } }));
        expect(res.json).toHaveBeenCalledWith({ success: true, data: { claimed: false } });
    });

    it('printed returns { data: { ok } } with the token', async () => {
        const confirm = jest.spyOn(KitchenPrintService, 'confirm').mockResolvedValue(true);
        const { res } = await call(OrderController.confirmKitchenPrintJob, req({ params: { id: '9' }, body: { token: 'tok' } }));
        expect(confirm).toHaveBeenCalledWith(1, 9, 'tok');
        expect(res.json).toHaveBeenCalledWith({ success: true, data: { ok: true } });
    });

    it('release returns { data: { ok } } with company, job and token', async () => {
        const release = jest.spyOn(KitchenPrintService, 'release').mockResolvedValue(true);
        const { res } = await call(OrderController.releaseKitchenPrintJob, req({ params: { id: '9' }, body: { token: 'tok' } }));
        expect(release).toHaveBeenCalledWith(1, 9, 'tok');
        expect(res.json).toHaveBeenCalledWith({ success: true, data: { ok: true } });
    });

    it('reprint returns { data: { jobId, payload, token } }', async () => {
        const payload = { kind: 'COMANDA', ticket: { items: [] } } as never;
        const reprint = jest.spyOn(KitchenPrintService, 'reprintBatch').mockResolvedValue({ jobId: 12, payload, token: null });
        const { res } = await call(OrderController.reprintKitchenBatch, req({ params: { batchId: '7' }, body: { branchId: 3 } }));
        expect(reprint).toHaveBeenCalledWith(1, 3, 7);
        expect(res.json).toHaveBeenCalledWith({ success: true, data: { jobId: 12, payload, token: null } });
    });

    it('reprint of a batch with no live lines is 409 with the service message', async () => {
        jest.spyOn(KitchenPrintService, 'reprintBatch').mockRejectedValue(new KitchenPrintEmptyError());
        const { next } = await call(OrderController.reprintKitchenBatch, req({ params: { batchId: '7' }, body: { branchId: 3 } }));
        expect(next).toHaveBeenCalledWith({ statusCode: 409, message: 'La tanda no tiene líneas para imprimir' });
    });

    it('reprint of an unknown batch is 404', async () => {
        jest.spyOn(KitchenPrintService, 'reprintBatch').mockRejectedValue(new Error('Tanda de cocina no encontrada'));
        const { next } = await call(OrderController.reprintKitchenBatch, req({ params: { batchId: '7' }, body: { branchId: 3 } }));
        expect(next).toHaveBeenCalledWith({ statusCode: 404, message: 'Tanda de cocina no encontrada' });
    });

    it('enable returns { data: { since } } and records the acting user', async () => {
        const since = new Date('2026-12-08T12:00:00Z');
        const enable = jest.spyOn(KitchenPrintService, 'enableAutoPrint').mockResolvedValue(since);
        const { res } = await call(OrderController.enableKitchenAutoPrint, req({ user: ADMIN, body: { branchId: 3 } }));
        expect(enable).toHaveBeenCalledWith(1, 3, 2, { reset: false });
        expect(res.json).toHaveBeenCalledWith({ success: true, data: { since, reset: false } });
    });

    it('enable with reset:true passes it through and reports the move', async () => {
        const since = new Date('2026-12-08T12:00:00Z');
        const enable = jest.spyOn(KitchenPrintService, 'enableAutoPrint').mockResolvedValue(since);
        const { res } = await call(OrderController.enableKitchenAutoPrint, req({ user: ADMIN, body: { branchId: 3, reset: true } }));
        expect(enable).toHaveBeenCalledWith(1, 3, 2, { reset: true });
        expect(res.json).toHaveBeenCalledWith({ success: true, data: { since, reset: true } });
    });
});

describe('KITCHEN_PRINT_JOB event', () => {
    it('broadcastKitchenPrintJob sends a KITCHEN_PRINT_JOB message with the given criteria', () => {
        const broadcast = jest.spyOn(WebSocketService, 'broadcast').mockImplementation(() => undefined);
        const criteria = { companyId: 1, branchId: 3, roles: KITCHEN_ROLES };
        WebSocketService.broadcastKitchenPrintJob(criteria);
        expect(broadcast).toHaveBeenCalledWith(
            expect.objectContaining({ type: 'KITCHEN_PRINT_JOB' }),
            criteria
        );
    });

    function stubEvents() {
        jest.spyOn(WebSocketService, 'broadcast').mockImplementation(() => undefined);
        return jest.spyOn(WebSocketService, 'broadcastKitchenPrintJob');
    }

    it('send to kitchen announces the new comanda only when a batch was sent', async () => {
        const event = stubEvents();
        jest.spyOn(OrderService, 'getById').mockResolvedValue({ id: 41, branchId: 3 } as never);
        const send = jest.spyOn(OrderService, 'sendToKitchen').mockResolvedValue({ id: 41, branchId: 3, kitchenBatchSent: true } as never);
        await call(OrderController.sendToKitchen, req({ params: { id: '41' } }));
        expect(event).toHaveBeenCalledWith({ companyId: 1, branchId: 3, roles: KITCHEN_ROLES });

        event.mockClear();
        send.mockResolvedValue({ id: 41, branchId: 3, kitchenBatchSent: false } as never);
        await call(OrderController.sendToKitchen, req({ params: { id: '41' } }));
        expect(event).not.toHaveBeenCalled();
    });

    it('a line void announces a possible ANULACION (not on idempotent replay)', async () => {
        const event = stubEvents();
        jest.spyOn(OrderService, 'getById').mockResolvedValue({ id: 41, branchId: 3 } as never);
        const voidItem = jest.spyOn(OrderService, 'voidKitchenItem').mockResolvedValue({
            replayed: false, order: { id: 41 }, branchId: 3, voidItemId: 99, voidedQuantity: 1, kitchenBatchId: 7, promotionRemoved: null
        } as never);
        const request = { ...req({ params: { id: '41', itemId: '10' }, body: { reason: 'Error de mesero' } }), headers: { 'x-idempotency-key': 'void-41-10-xyz' } } as unknown as Request;
        await call(OrderController.voidItem, request);
        expect(event).toHaveBeenCalledWith({ companyId: 1, branchId: 3, roles: KITCHEN_ROLES });

        event.mockClear();
        voidItem.mockResolvedValue({
            replayed: true, order: { id: 41 }, branchId: 3, voidItemId: 99, voidedQuantity: 1, kitchenBatchId: 7, promotionRemoved: null
        } as never);
        await call(OrderController.voidItem, request);
        expect(event).not.toHaveBeenCalled();
    });

    it('an order cancel announces a possible CANCELACION', async () => {
        const event = stubEvents();
        jest.spyOn(OrderService, 'getById').mockResolvedValue({ id: 41, branchId: 3, items: [] } as never);
        jest.spyOn(OrderService, 'cancel').mockResolvedValue({ id: 41, branchId: 3 } as never);
        await call(OrderController.cancel, req({ params: { id: '41' }, user: ADMIN }));
        expect(event).toHaveBeenCalledWith({ companyId: 1, branchId: 3, roles: KITCHEN_ROLES });
    });

    it('a fiscal invoice cancellation announces a possible CANCELACION', async () => {
        const event = stubEvents();
        jest.spyOn(OrderService, 'getById').mockResolvedValue({ id: 41, branchId: 3 } as never);
        jest.spyOn(InvoiceCancellationService, 'cancel').mockResolvedValue({ orderId: 41 } as never);
        await call(InvoiceController.cancelInvoice, req({ params: { id: '41' }, user: ADMIN }));
        expect(event).toHaveBeenCalledWith({ companyId: 1, branchId: 3, roles: KITCHEN_ROLES });
    });

    it('a table transfer announces a possible CAMBIO_MESA', async () => {
        const event = stubEvents();
        jest.spyOn(TableService, 'getById').mockResolvedValue({ id: 1, branchId: 3 } as never);
        jest.spyOn(TableAccountService, 'transfer').mockResolvedValue({
            sourceOrder: null, destinationOrder: { id: 41, branchId: 3 }, mode: 'FULL'
        } as never);
        await call(TableController.transfer, req({ body: { sourceTableId: 1, destinationTableId: 2 } }));
        expect(event).toHaveBeenCalledWith({ companyId: 1, branchId: 3, roles: KITCHEN_ROLES });
    });
});

describe('kitchen queue print fields', () => {
    it('each row carries printJobId and printedAt of its COMANDA', async () => {
        const printedAt = new Date('2026-12-08T12:01:00Z');
        const findMany = jest.spyOn(prisma.kitchenBatch, 'findMany').mockResolvedValue([
            { id: 7, sequence: 1, status: 'PENDING', sentAt: new Date(), startedAt: null, releasedAt: null, readyAt: null, order: { id: 41 }, items: [], kitchenPrintJobs: [{ id: 500, printedAt }] },
            { id: 8, sequence: 2, status: 'PENDING', sentAt: new Date(), startedAt: null, releasedAt: null, readyAt: null, order: { id: 41 }, items: [], kitchenPrintJobs: [{ id: 501, printedAt: null }] },
            { id: 9, sequence: 3, status: 'PENDING', sentAt: new Date(), startedAt: null, releasedAt: null, readyAt: null, order: { id: 41 }, items: [], kitchenPrintJobs: [] }
        ] as never);

        const rows = await OrderService.getKitchenQueue(1, 3) as unknown as Array<{ printJobId: number | null; printedAt: string | null; kitchenPrintJobs?: unknown }>;

        expect(rows.map((row) => [row.printJobId, row.printedAt])).toEqual([
            [500, printedAt.toISOString()],
            [501, null],
            [null, null]
        ]);
        expect(rows[0]).not.toHaveProperty('kitchenPrintJobs');
        const args = findMany.mock.calls[0][0] as unknown as { include: { kitchenPrintJobs: unknown } };
        expect(args.include.kitchenPrintJobs).toEqual({
            where: { kind: 'COMANDA' },
            orderBy: { id: 'asc' },
            take: 1,
            select: { id: true, printedAt: true }
        });
    });
});
