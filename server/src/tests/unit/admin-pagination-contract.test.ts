import { beforeEach, describe, expect, it, jest } from '@jest/globals';
import type { NextFunction, Request, Response } from 'express';

import { UserController } from '../../controllers/user.controller';
import { PedidosYaController } from '../../controllers/pedidosya.controller';
import { ReportExtendedController } from '../../controllers/report-extended.controller';
import { UserService } from '../../services/user.service';
import { PedidosYaService } from '../../services/pedidosya.service';
import { ReportExtendedService } from '../../services/report-extended.service';

describe('admin list pagination contract (opt-in)', () => {
    const json = jest.fn();
    const res = { json } as unknown as Response;
    const next = jest.fn() as unknown as NextFunction;
    const user = { userId: 1, companyId: 4, role: 'ADMIN', roles: ['ADMIN'], timezone: 'UTC' };

    beforeEach(() => {
        jest.restoreAllMocks();
        json.mockClear();
    });

    it('GET /users keeps the legacy shape without page/limit', async () => {
        jest.spyOn(UserService, 'getAll').mockResolvedValue([{ id: 1 }] as never);
        await UserController.getAll({ user, query: {} } as unknown as Request, res, next);
        expect(json).toHaveBeenCalledWith({ success: true, data: [{ id: 1 }] });
    });

    it('GET /users paginates with counts when page is present', async () => {
        const getPage = jest.spyOn(UserService, 'getPage').mockResolvedValue({
            items: [{ id: 1 }], total: 51, counts: { all: 51, ACTIVE: 50, INACTIVE: 1 },
        } as never);
        await UserController.getAll({ user, query: { page: '2', limit: '25', q: 'ana', role: 'ADMIN' } } as unknown as Request, res, next);
        expect(getPage).toHaveBeenCalledWith(4, { q: 'ana', role: 'ADMIN', status: undefined }, expect.objectContaining({ skip: 25, take: 25 }));
        expect(json).toHaveBeenCalledWith({
            success: true,
            data: [{ id: 1 }],
            pagination: { page: 2, limit: 25, pageSize: 25, total: 51, totalPages: 3 },
            counts: { all: 51, ACTIVE: 50, INACTIVE: 1 },
        });
    });

    it('GET /reports/audit paginates and returns the whole-filter summary as a sibling', async () => {
        const summary = { totalEvents: 900, uniqueUsers: 3, actionBreakdown: { CREATE: 900 } };
        const svc = jest.spyOn(ReportExtendedService, 'getAuditReport').mockResolvedValue({ items: [{ id: 9 }], summary, total: 900 } as never);
        await ReportExtendedController.getAuditReport({ user, query: { page: '1', limit: '50' } } as unknown as Request, res, next);
        expect(svc).toHaveBeenCalledWith(4, {}, { skip: 0, take: 50 });
        expect(json).toHaveBeenCalledWith({
            success: true, data: [{ id: 9 }], summary,
            pagination: { page: 1, limit: 50, pageSize: 50, total: 900, totalPages: 18 },
        });
    });

    it('GET /pedidosya/webhook-logs keeps legacy shape and paginates with status counts', async () => {
        jest.spyOn(PedidosYaService, 'getWebhookLogs').mockResolvedValue([{ id: 1 }] as never);
        await PedidosYaController.getWebhookLogs({ user, query: {} } as unknown as Request, res, next);
        expect(json).toHaveBeenLastCalledWith({ success: true, data: [{ id: 1 }] });

        jest.spyOn(PedidosYaService, 'getWebhookLogsPage').mockResolvedValue({ items: [{ id: 2 }], total: 1, counts: { all: 4, FAILED: 1 } } as never);
        await PedidosYaController.getWebhookLogs({ user, query: { page: '1', status: 'FAILED' } } as unknown as Request, res, next);
        expect(json).toHaveBeenLastCalledWith({
            success: true, data: [{ id: 2 }], counts: { all: 4, FAILED: 1 },
            pagination: { page: 1, limit: 25, pageSize: 25, total: 1, totalPages: 1 },
        });
    });

    it('GET /reports/audit allows up to 500 rows per page', async () => {
        const svc = jest.spyOn(ReportExtendedService, 'getAuditReport').mockResolvedValue({ items: [], summary: {}, total: 0 } as never);
        await ReportExtendedController.getAuditReport({ user, query: { page: '1', limit: '1000' } } as unknown as Request, res, next);
        expect(svc).toHaveBeenCalledWith(4, {}, { skip: 0, take: 500 });
    });
});
