import { afterEach, beforeEach, describe, expect, it, jest } from '@jest/globals';
import { Prisma } from '@prisma/client';

/* eslint-disable @typescript-eslint/no-explicit-any */
const prisma = require('../../../utils/prisma').default as any;
const { dotNovedades } = require('../../../dot-connector/novedades/ganchos') as typeof import('../../../dot-connector/novedades/ganchos');
const { OvertimeService, LeaveRequestService } = require('../../../services/hr-workforce.service') as typeof import('../../../services/hr-workforce.service');
const { SurveyService } = require('../../../services/survey.service') as typeof import('../../../services/survey.service');
const { SessionService } = require('../../../services/session.service') as typeof import('../../../services/session.service');

afterEach(() => { jest.restoreAllMocks(); });

const creado = { id: 77, userId: 11, user: { id: 11, name: 'x', username: 'x' }, dailySummaryId: 5, date: new Date('2026-12-09T00:00:00Z'), candidateMinutes: 60, requestedMinutes: 30, approvedMinutes: null, reason: 'r', status: 'PENDING', requestedById: 11, decisionReason: null, createdAt: new Date(), decidedAt: null, cancelledAt: null };

function mockOvertime() {
    jest.spyOn(prisma.user, 'findFirst').mockResolvedValue({ id: 11, name: 'x', username: 'x', branchId: 2 } as never);
    jest.spyOn(prisma.attendancePeriod, 'findFirst').mockResolvedValue(null as never);
    jest.spyOn(prisma.attendanceDailySummary, 'findFirst').mockResolvedValue({ id: 5, candidateOvertimeMinutes: 60, sourceRevision: 1 } as never);
    jest.spyOn(prisma.overtimeRequest, 'aggregate').mockResolvedValue({ _sum: { approvedMinutes: 0 } } as never);
    jest.spyOn(prisma.workforceIdempotencyRecord, 'findUnique').mockResolvedValue(null as never);
    const tx = {
        workforceIdempotencyRecord: { create: jest.fn().mockResolvedValue({ id: 1 } as never), update: jest.fn().mockResolvedValue({} as never) },
        attendancePeriod: { findFirst: jest.fn().mockResolvedValue(null as never) },
        overtimeRequest: {
            findFirst: jest.fn().mockResolvedValue(null as never),
            aggregate: jest.fn().mockResolvedValue({ _sum: { approvedMinutes: 0 } } as never),
            create: jest.fn().mockResolvedValue(creado as never),
        },
        auditLog: { create: jest.fn().mockResolvedValue({} as never) },
    };
    const order: string[] = [];
    jest.spyOn(prisma, '$transaction').mockImplementation((async (cb: any) => { const r = await cb(tx); order.push('commit'); return r; }) as never);
    return order;
}
const body = { dailySummaryId: 5, date: '2026-12-09', requestedMinutes: 30, reason: 'r' };

describe('OvertimeService.create', () => {
    it('llama solicitudRh(companyId, HORAS_EXTRA, id) después de idempotent', async () => {
        const order = mockOvertime();
        const spy = jest.spyOn(dotNovedades, 'solicitudRh').mockImplementation(() => { order.push('gancho'); });
        const value = await OvertimeService.create(4, 11, body, 'k-1');
        expect(value.id).toBe(77);
        expect(spy).toHaveBeenCalledWith(4, 'HORAS_EXTRA', 77);
        expect(order).toEqual(['commit', 'gancho']);
    });

    it('si solicitudRh lanza síncronamente, create devuelve el mismo valor', async () => {
        mockOvertime();
        jest.spyOn(dotNovedades, 'solicitudRh').mockImplementation(() => { throw new Error('bandeja'); });
        const value = await OvertimeService.create(4, 11, body, 'k-2');
        expect(value).toMatchObject({ id: 77, requestedMinutes: 30, status: 'PENDING' });
    });

    it('un error de negocio no llama al gancho', async () => {
        mockOvertime();
        const spy = jest.spyOn(dotNovedades, 'solicitudRh').mockImplementation(() => undefined);
        await expect(OvertimeService.create(4, 11, { ...body, requestedMinutes: 90 }, 'k-3')).rejects.toMatchObject({ code: 'HR_OVERTIME_EXCEEDS_CANDIDATE' });
        expect(spy).not.toHaveBeenCalled();
    });
});

describe('LeaveRequestService.submit', () => {
    function mockSubmit() {
        const current = {
            id: 7, companyId: 4, userId: 11, status: 'DRAFT', revision: 0, branchId: 2,
            startDate: new Date('2026-12-20T00:00:00Z'), endDate: new Date('2026-12-20T00:00:00Z'),
            startTime: null, endTime: null, fraction: 'FULL', leaveType: { requiresAttachment: false },
        };
        const tx = {
            user: { findFirst: jest.fn().mockResolvedValue({ id: 11, branchId: 2 } as never) },
            attendancePeriod: { findFirst: jest.fn().mockResolvedValue(null as never) },
            leaveRequest: {
                findFirst: jest.fn().mockResolvedValue(current as never),
                findMany: jest.fn().mockResolvedValue([] as never),
                updateMany: jest.fn().mockResolvedValue({ count: 1 } as never),
                findUniqueOrThrow: jest.fn().mockResolvedValue({ ...current, status: 'PENDING', leaveType: { id: 1 }, user: { id: 11, name: 'x', username: 'x' }, attachments: [], approvals: [] } as never),
            },
            auditLog: { create: jest.fn().mockResolvedValue({} as never) },
        };
        jest.spyOn(prisma, '$transaction').mockImplementation((async (cb: any) => cb(tx)) as never);
    }

    it('llama solicitudRh(companyId, PERMISO, id) y devuelve el resultado', async () => {
        mockSubmit();
        const spy = jest.spyOn(dotNovedades, 'solicitudRh').mockImplementation(() => undefined);
        const r = await LeaveRequestService.submit(7, 4, 11, true);
        expect(spy).toHaveBeenCalledWith(4, 'PERMISO', 7);
        expect(r).toMatchObject({ id: 7 });
    });

    it('si el gancho lanza, submit devuelve igual', async () => {
        mockSubmit();
        jest.spyOn(dotNovedades, 'solicitudRh').mockImplementation(() => { throw new Error('x'); });
        await expect(LeaveRequestService.submit(7, 4, 11, true)).resolves.toMatchObject({ id: 7 });
    });

    it('un borrador inexistente no llama al gancho', async () => {
        jest.spyOn(prisma, '$transaction').mockImplementation((async (cb: any) => cb({ leaveRequest: { findFirst: async () => null } })) as never);
        const spy = jest.spyOn(dotNovedades, 'solicitudRh').mockImplementation(() => undefined);
        await expect(LeaveRequestService.submit(7, 4, 11, true)).rejects.toMatchObject({ statusCode: 404 });
        expect(spy).not.toHaveBeenCalled();
    });
});

describe('SurveyService.submit', () => {
    const actor = { userId: 99, companyId: 5, branchId: 1, role: 'CAJERO', roles: ['CAJERO'], permissions: [] } as any;
    function setup(over: { existing?: unknown; createRejects?: unknown } = {}) {
        jest.spyOn(SessionService, 'deviceOf').mockResolvedValue('op-device:7' as never);
        jest.spyOn(prisma.operationalDevice, 'findUnique').mockResolvedValue({ id: 7, companyId: 5, branchId: 1, type: 'SERVICE_TABLET', status: 'ACTIVE' } as never);
        jest.spyOn(prisma.order, 'findFirst').mockResolvedValue({ id: 40, branchId: 1, userId: 21, financialStatus: 'PAID', closedAt: null } as never);
        const find = jest.spyOn(prisma.surveyResponse, 'findUnique').mockResolvedValue((over.existing ?? null) as never);
        const create = jest.spyOn(prisma.surveyResponse, 'create');
        if (over.createRejects) create.mockRejectedValue(over.createRejects as never); else create.mockResolvedValue({ id: 3 } as never);
        return { find, create };
    }

    it('creada: llama clienteInconforme(companyId, id, branchId, nps)', async () => {
        setup();
        const spy = jest.spyOn(dotNovedades, 'clienteInconforme').mockImplementation(() => undefined);
        const r = await SurveyService.submit(actor, 'tok', { orderId: 40, nps: 3 });
        expect(r).toEqual({ id: 3, orderId: 40, created: true });
        expect(spy).toHaveBeenCalledWith(5, 3, 1, 3);
    });

    it('el gancho lanza un P2002 → sigue devolviendo created:true', async () => {
        setup();
        jest.spyOn(dotNovedades, 'clienteInconforme').mockImplementation(() => {
            throw new Prisma.PrismaClientKnownRequestError('dup', { code: 'P2002', clientVersion: 'x' });
        });
        const r = await SurveyService.submit(actor, 'tok', { orderId: 40, nps: 3 });
        expect(r).toEqual({ id: 3, orderId: 40, created: true });
    });

    it('existente (created=false) no llama clienteInconforme', async () => {
        setup({ existing: { id: 11 } });
        const spy = jest.spyOn(dotNovedades, 'clienteInconforme').mockImplementation(() => undefined);
        expect(await SurveyService.submit(actor, 'tok', { orderId: 40, nps: 3 })).toEqual({ id: 11, orderId: 40, created: false });
        expect(spy).not.toHaveBeenCalled();
    });

    it('carrera P2002 al crear (created=false) no llama clienteInconforme', async () => {
        const { find } = setup({ createRejects: new Prisma.PrismaClientKnownRequestError('dup', { code: 'P2002', clientVersion: 'x' }) });
        find.mockResolvedValueOnce(null as never).mockResolvedValueOnce({ id: 12 } as never);
        const spy = jest.spyOn(dotNovedades, 'clienteInconforme').mockImplementation(() => undefined);
        expect(await SurveyService.submit(actor, 'tok', { orderId: 40, nps: 3 })).toEqual({ id: 12, orderId: 40, created: false });
        expect(spy).not.toHaveBeenCalled();
    });
});
