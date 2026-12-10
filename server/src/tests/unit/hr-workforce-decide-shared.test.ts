import { afterEach, describe, expect, it, jest } from '@jest/globals';
import type { Request, Response } from 'express';
import prisma from '../../utils/prisma';
import {
    applyLeaveDecision,
    applyOvertimeDecision,
    HrWorkforceController,
    requireCompanyOwnerOf,
    type DecisionUser,
} from '../../controllers/hr-workforce.controller';
import { HR_DECIDE_PERMISSION, LEAVE_DECIDE_BODY, OVERTIME_DECIDE_BODY } from '../../constants/hr-decide-rules';
import * as hrRoutes from '../../routes/hr-workforce.routes';
import { LeaveRequestService, OvertimeService } from '../../services/hr-workforce.service';

const OWNER = { userId: 11, companyId: 4, role: 'SUPERADMIN', roles: ['SUPERADMIN'], accountType: 'INTERNAL' } as unknown as DecisionUser;
const BRANCH = { userId: 12, companyId: 4, role: 'GERENTE', roles: ['GERENTE'], accountType: 'INTERNAL', branchId: 2 } as unknown as DecisionUser;

afterEach(() => { jest.restoreAllMocks(); });

describe('requireCompanyOwnerOf', () => {
    it('usuario de sucursal → 403 HR_OWNER_SCOPE_REQUIRED; el dueño pasa', () => {
        expect(() => requireCompanyOwnerOf(BRANCH)).toThrow(expect.objectContaining({ statusCode: 403, code: 'HR_OWNER_SCOPE_REQUIRED' }));
        expect(() => requireCompanyOwnerOf(OWNER)).not.toThrow();
    });
});

describe('applyOvertimeDecision / applyLeaveDecision', () => {
    it('applyOvertimeDecision con usuario de sucursal → 403 y el servicio no se llama', async () => {
        const decide = jest.spyOn(OvertimeService, 'decide');
        await expect(applyOvertimeDecision(BRANCH, 5, { decision: 'APPROVED', reason: 'Cumple' }, 'k'))
            .rejects.toMatchObject({ statusCode: 403, code: 'HR_OWNER_SCOPE_REQUIRED' });
        expect(decide).not.toHaveBeenCalled();
    });

    it('applyLeaveDecision con usuario de sucursal → 403 y el servicio no se llama', async () => {
        const decide = jest.spyOn(LeaveRequestService, 'decide');
        await expect(applyLeaveDecision(BRANCH, 5, { decision: 'APPROVED', reason: 'Cumple' }))
            .rejects.toMatchObject({ code: 'HR_OWNER_SCOPE_REQUIRED' });
        expect(decide).not.toHaveBeenCalled();
    });

    it('applyOvertimeDecision → OvertimeService.decide(id, companyId, userId, body, key, auditExtra)', async () => {
        const decide = jest.spyOn(OvertimeService, 'decide').mockResolvedValue({ id: 5 } as never);
        const body = { decision: 'APPROVED' as const, approvedMinutes: 30, reason: 'Cumple' };
        const r = await applyOvertimeDecision(OWNER, 5, body, 'dot:abc', { via: 'dot', proposalId: 9 });
        expect(r).toEqual({ id: 5 });
        expect(decide).toHaveBeenCalledWith(5, 4, 11, body, 'dot:abc', { via: 'dot', proposalId: 9 });
    });

    it('applyLeaveDecision → LeaveRequestService.decide(id, companyId, userId, decision, reason, auditExtra)', async () => {
        const decide = jest.spyOn(LeaveRequestService, 'decide').mockResolvedValue({ id: 6 } as never);
        const r = await applyLeaveDecision(OWNER, 6, { decision: 'REJECTED', reason: 'No procede' }, { via: 'dot', proposalId: 3 });
        expect(r).toEqual({ id: 6 });
        expect(decide).toHaveBeenCalledWith(6, 4, 11, 'REJECTED', 'No procede', { via: 'dot', proposalId: 3 });
    });
});

describe('auditExtra en el servicio', () => {
    function overtimeTx() {
        const current = { id: 5, companyId: 4, userId: 99, status: 'PENDING', revision: 0, date: new Date('2026-07-20T00:00:00Z'), requestedMinutes: 60, dailySummaryId: null };
        const audit = jest.fn().mockResolvedValue({} as never);
        const created: Array<Record<string, unknown>> = [];
        const tx = {
            attendancePeriod: { findFirst: jest.fn().mockResolvedValue(null as never) },
            overtimeRequest: {
                findFirst: jest.fn().mockResolvedValue(current as never),
                updateMany: jest.fn().mockResolvedValue({ count: 1 } as never),
                findUniqueOrThrow: jest.fn().mockResolvedValue({ ...current, status: 'REJECTED', approvedMinutes: null, user: { id: 99, name: 'E', username: 'e' } } as never),
            },
            workforceIdempotencyRecord: {
                create: jest.fn(async (args: { data: Record<string, unknown> }) => { created.push(args.data); return { id: 1 }; }),
                update: jest.fn().mockResolvedValue({} as never),
            },
            auditLog: { create: audit },
        };
        jest.spyOn(prisma, '$transaction').mockImplementation((async (cb: (c: typeof tx) => Promise<unknown>) => cb(tx)) as never);
        return { tx, audit, created };
    }

    const body = { decision: 'REJECTED', reason: 'No procede' };

    it('con auditExtra { via, proposalId } → details del UPDATE los incluyen', async () => {
        const { audit } = overtimeTx();
        jest.spyOn(prisma.workforceIdempotencyRecord, 'findUnique').mockResolvedValue(null as never);
        await OvertimeService.decide(5, 4, 11, body, 'k1', { via: 'dot', proposalId: 9 });
        expect((audit.mock.calls[0][0] as { data: { details: unknown } }).data.details)
            .toEqual({ transition: 'PENDING->REJECTED', approvedMinutes: null, reason: 'No procede', via: 'dot', proposalId: 9 });
    });

    it('sin auditExtra → details igual que hoy', async () => {
        const { audit } = overtimeTx();
        jest.spyOn(prisma.workforceIdempotencyRecord, 'findUnique').mockResolvedValue(null as never);
        await OvertimeService.decide(5, 4, 11, body, 'k2');
        expect((audit.mock.calls[0][0] as { data: { details: unknown } }).data.details)
            .toEqual({ transition: 'PENDING->REJECTED', approvedMinutes: null, reason: 'No procede' });
    });

    it('permisos: details con y sin auditExtra', async () => {
        const current = {
            id: 7, companyId: 4, userId: 99, status: 'PENDING', revision: 0, leaveType: { balanceTracked: false },
            startDate: new Date('2026-07-20T00:00:00Z'), endDate: new Date('2026-07-20T00:00:00Z'),
        };
        const audit = jest.fn().mockResolvedValue({} as never);
        const tx = {
            attendancePeriod: { findFirst: jest.fn().mockResolvedValue(null as never) },
            leaveRequest: {
                findFirst: jest.fn().mockResolvedValue(current as never),
                updateMany: jest.fn().mockResolvedValue({ count: 1 } as never),
                findUniqueOrThrow: jest.fn().mockResolvedValue({ ...current, status: 'REJECTED', requestedAmount: 1, user: { id: 99, name: 'E', username: 'e' }, leaveType: { id: 1, name: 'x' } } as never),
            },
            auditLog: { create: audit },
        };
        jest.spyOn(prisma, '$transaction').mockImplementation((async (cb: (c: typeof tx) => Promise<unknown>) => cb(tx)) as never);
        await LeaveRequestService.decide(7, 4, 11, 'REJECTED', 'No procede', { via: 'dot', proposalId: 2 }).catch(() => undefined);
        await LeaveRequestService.decide(7, 4, 11, 'REJECTED', 'No procede').catch(() => undefined);
        const details = audit.mock.calls.map(c => (c[0] as { data: { details: unknown } }).data.details);
        expect(details[0]).toEqual({ transition: 'PENDING->REJECTED', reason: 'No procede', via: 'dot', proposalId: 2 });
        expect(details[1]).toEqual({ transition: 'PENDING->REJECTED', reason: 'No procede' });
    });

    it('idempotencia de horas extra: misma clave con y sin auditExtra → replay, no IDEMPOTENCY_CONFLICT', async () => {
        const { created } = overtimeTx();
        jest.spyOn(prisma.workforceIdempotencyRecord, 'findUnique').mockResolvedValue(null as never);
        await OvertimeService.decide(5, 4, 11, body, 'k3', { via: 'dot', proposalId: 9 });
        const stored = created[0];
        jest.spyOn(prisma.workforceIdempotencyRecord, 'findUnique').mockResolvedValue({
            operation: stored.operation, requestHash: stored.requestHash, response: { id: 5, replayed: true }, entityId: 5,
        } as never);
        await expect(OvertimeService.decide(5, 4, 11, body, 'k3')).resolves.toEqual({ id: 5, replayed: true });
        await expect(OvertimeService.decide(5, 4, 11, body, 'k3', { via: 'dot', proposalId: 10 })).resolves.toEqual({ id: 5, replayed: true });
    });
});

describe('controladores de la web', () => {
    function res() {
        const r = { json: jest.fn(), status: jest.fn() } as unknown as Response & { json: jest.Mock };
        return r;
    }

    it('decideOvertime responde igual que antes y no pasa auditExtra', async () => {
        const decide = jest.spyOn(OvertimeService, 'decide').mockResolvedValue({ id: 5 } as never);
        const r = res();
        const next = jest.fn();
        const req = { user: OWNER, params: { id: '5' }, body: { decision: 'APPROVED', reason: 'Cumple' }, get: () => 'key-1' } as unknown as Request;
        await HrWorkforceController.decideOvertime(req, r, next);
        expect(decide).toHaveBeenCalledWith(5, 4, 11, req.body, 'key-1', undefined);
        expect(r.json).toHaveBeenCalledWith({ success: true, data: { id: 5 }, message: 'Solicitud de horas extra decidida' });
        expect(next).not.toHaveBeenCalled();
    });

    it('decideLeaveRequest responde igual que antes', async () => {
        const decide = jest.spyOn(LeaveRequestService, 'decide').mockResolvedValue({ id: 6 } as never);
        const r = res();
        const req = { user: OWNER, params: { id: '6' }, body: { decision: 'REJECTED', reason: 'No procede' } } as unknown as Request;
        await HrWorkforceController.decideLeaveRequest(req, r, jest.fn());
        expect(decide).toHaveBeenCalledWith(6, 4, 11, 'REJECTED', 'No procede', undefined);
        expect(r.json).toHaveBeenCalledWith({ success: true, data: { id: 6 }, message: 'Solicitud de ausencia decidida' });
    });

    it('un usuario de sucursal recibe 403 HR_OWNER_SCOPE_REQUIRED por la ruta web', async () => {
        const decide = jest.spyOn(OvertimeService, 'decide');
        const status = jest.fn().mockReturnThis();
        const json = jest.fn();
        const req = { user: BRANCH, params: { id: '5' }, body: {}, get: () => 'k' } as unknown as Request;
        await HrWorkforceController.decideOvertime(req, { status, json } as unknown as Response, jest.fn());
        expect(status).toHaveBeenCalledWith(403);
        expect(decide).not.toHaveBeenCalled();
    });
});

describe('reglas de la hoja', () => {
    it('OVERTIME_DECIDE_BODY: decision enum, approvedMinutes 1..10080 entero opcional, reason 3..2000', () => {
        expect(OVERTIME_DECIDE_BODY).toEqual({
            decision: { type: 'string', required: true, enum: ['APPROVED', 'REJECTED'] },
            approvedMinutes: { type: 'number', integer: true, min: 1, max: 10080 },
            reason: { type: 'string', required: true, min: 3, max: 2000 },
        });
    });

    it('LEAVE_DECIDE_BODY: decision enum y reason 3..2000', () => {
        expect(LEAVE_DECIDE_BODY).toEqual({
            decision: { type: 'string', required: true, enum: ['APPROVED', 'REJECTED'] },
            reason: { type: 'string', required: true, min: 3, max: 2000 },
        });
    });

    it('HR_DECIDE_PERMISSION', () => {
        expect(HR_DECIDE_PERMISSION).toBe('hr.workforce.approve');
    });

    it('las reglas re-exportadas por hr-workforce.routes son el mismo objeto que las de la hoja', () => {
        expect(hrRoutes.OVERTIME_DECIDE_BODY).toBe(OVERTIME_DECIDE_BODY);
        expect(hrRoutes.LEAVE_DECIDE_BODY).toBe(LEAVE_DECIDE_BODY);
        expect(hrRoutes.HR_DECIDE_PERMISSION).toBe(HR_DECIDE_PERMISSION);
    });
});
