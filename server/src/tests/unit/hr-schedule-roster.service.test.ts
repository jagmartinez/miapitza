import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { afterEach, describe, expect, it, jest } from '@jest/globals';
import { Prisma } from '@prisma/client';

import prisma from '../../utils/prisma';
import { WeeklyScheduleService } from '../../services/hr-schedule.service';

const activeBranchAssignment = {
    branchId: 10,
    effectiveFrom: new Date('2025-01-01T00:00:00Z'),
    effectiveTo: null,
};

function mockShiftNormalization() {
    jest.spyOn(prisma.branch, 'findMany').mockResolvedValue([{ id: 10, timezone: 'America/Managua' }] as never);
    jest.spyOn(prisma.user, 'findMany').mockResolvedValue([{
        id: 8, branchId: 10, allowedBranches: [],
        employee: { jobPositionId: null, branchAssignments: [activeBranchAssignment] },
    }] as never);
    jest.spyOn(prisma.jobPosition, 'findMany').mockResolvedValue([] as never);
    jest.spyOn(prisma.shiftTemplate, 'findMany').mockResolvedValue([] as never);
}

function mockTransaction<T extends object>(tx: T) {
    jest.spyOn(prisma, '$transaction').mockImplementation(
        (async (callback: (client: T) => Promise<unknown>) => callback(tx)) as never,
    );
}

const draftMeta = { id: 9, status: 'DRAFT', revision: 3, weekStart: new Date('2026-07-13T00:00:00Z') };
const newShift = { userId: 8, branchId: 10, date: '2026-07-14', startTime: '08:00', endTime: '16:00' };
const createdRow = {
    id: 50, companyId: 4, scheduleId: 9, userId: 8, branchId: 10,
    startAt: new Date('2026-07-14T14:00:00Z'), endAt: new Date('2026-07-14T22:00:00Z'),
    timezoneSnapshot: 'America/Managua', breakMinutes: 0, status: 'SCHEDULED', assignmentOverride: null,
};

describe('HR weekly schedule roster', () => {
    afterEach(() => { jest.restoreAllMocks(); });

    it('paginates employees server-side, keeps shift holders and counts staff per local day over the whole set', async () => {
        const scheduleFindMany = jest.spyOn(prisma.weeklySchedule, 'findMany')
            .mockResolvedValueOnce([
                { id: 11, status: 'PUBLISHED', version: 1 },
                { id: 12, status: 'DRAFT', version: 2 },
            ] as never)
            .mockResolvedValueOnce([{
                id: 12, status: 'DRAFT', version: 2, revision: 4, weekStart: new Date('2026-07-13T00:00:00Z'),
                shifts: [], acknowledgements: [],
            }] as never);
        const shiftFindMany = jest.spyOn(prisma.scheduledShift, 'findMany').mockResolvedValue([
            { userId: 8, startAt: new Date('2026-07-14T14:00:00Z'), timezoneSnapshot: 'America/Managua', assignmentOverride: null },
            // 21:00 local on the 14th although the UTC date is the 15th.
            { userId: 8, startAt: new Date('2026-07-15T03:00:00Z'), timezoneSnapshot: 'America/Managua', assignmentOverride: null },
            { userId: 5, startAt: new Date('2026-07-15T14:00:00Z'), timezoneSnapshot: 'America/Managua', assignmentOverride: { assignedUserId: 77 } },
        ] as never);
        const count = jest.spyOn(prisma.user, 'count').mockResolvedValue(120 as never);
        const userFindMany = jest.spyOn(prisma.user, 'findMany').mockResolvedValue([{ id: 8, name: 'Ana' }] as never);

        const result = await WeeklyScheduleService.listRoster(4, {
            weekStart: '2026-07-13', branchId: 10, jobPositionId: 3, page: 3, pageSize: 25,
        });

        expect(shiftFindMany).toHaveBeenCalledWith(expect.objectContaining({
            where: { companyId: 4, scheduleId: 12, branchId: 10, jobPositionId: 3 },
        }));
        const rosterWhere = (count.mock.calls[0][0] as { where: { companyId: number; AND: unknown[] } }).where;
        expect(rosterWhere.companyId).toBe(4);
        expect(JSON.stringify(rosterWhere)).toContain('"in":[8,77]');
        expect(userFindMany).toHaveBeenCalledWith(expect.objectContaining({
            where: rosterWhere, skip: 50, take: 25, orderBy: [{ name: 'asc' }, { id: 'asc' }],
        }));
        expect(scheduleFindMany).toHaveBeenLastCalledWith(expect.objectContaining({
            where: { companyId: 4, id: { in: [11, 12] } },
        }));
        expect(result).toEqual(expect.objectContaining({
            total: 120, page: 3, pageSize: 25, primaryScheduleId: 12, hasAnyShifts: true, conflicts: [],
        }));
        expect(result.dayCounts).toEqual({
            '2026-07-13': 0, '2026-07-14': 1, '2026-07-15': 1, '2026-07-16': 0,
            '2026-07-17': 0, '2026-07-18': 0, '2026-07-19': 0,
        });
    });

    it('applies the search to the roster and to the day counts, and clamps the page', async () => {
        jest.spyOn(prisma.weeklySchedule, 'findMany')
            .mockResolvedValueOnce([{ id: 12, status: 'DRAFT', version: 1 }] as never)
            .mockResolvedValueOnce([] as never);
        jest.spyOn(prisma.scheduledShift, 'findMany').mockResolvedValue([
            { userId: 8, startAt: new Date('2026-07-14T14:00:00Z'), timezoneSnapshot: 'America/Managua', assignmentOverride: null },
            { userId: 9, startAt: new Date('2026-07-14T14:00:00Z'), timezoneSnapshot: 'America/Managua', assignmentOverride: null },
        ] as never);
        const count = jest.spyOn(prisma.user, 'count').mockResolvedValue(1 as never);
        const userFindMany = jest.spyOn(prisma.user, 'findMany')
            .mockResolvedValueOnce([{ id: 9, name: 'Bea' }] as never)
            .mockResolvedValueOnce([{ id: 9 }] as never);

        const result = await WeeklyScheduleService.listRoster(4, {
            weekStart: '2026-07-13', q: 'emp-9', page: 7, pageSize: 25,
        });

        expect(JSON.stringify(count.mock.calls[0][0])).toContain('"employeeCode":{"contains":"emp-9"}');
        expect(userFindMany).toHaveBeenNthCalledWith(1, expect.objectContaining({ skip: 0, take: 25 }));
        expect(userFindMany).toHaveBeenNthCalledWith(2, expect.objectContaining({
            where: expect.objectContaining({ companyId: 4, id: { in: [8, 9] } }),
        }));
        expect(result.page).toBe(1);
        expect(result.dayCounts['2026-07-14']).toBe(1);
        expect(result.hasAnyShifts).toBe(true);
    });

    it('returns every matching employee when pagination is not requested', async () => {
        jest.spyOn(prisma.weeklySchedule, 'findMany').mockResolvedValue([] as never);
        jest.spyOn(prisma.user, 'count').mockResolvedValue(2 as never);
        const userFindMany = jest.spyOn(prisma.user, 'findMany').mockResolvedValue([{ id: 1 }, { id: 2 }] as never);

        const result = await WeeklyScheduleService.listRoster(4, { weekStart: '2026-07-13' });

        expect(userFindMany.mock.calls[0][0]).not.toHaveProperty('take');
        expect(result).toEqual(expect.objectContaining({
            total: 2, page: 1, pageSize: 2, primaryScheduleId: null, hasAnyShifts: false, schedules: [],
        }));
    });
});

describe('HR weekly schedule per-shift draft mutations', () => {
    afterEach(() => { jest.restoreAllMocks(); });

    it('adds one shift, bumping the revision and auditing in the same transaction', async () => {
        mockShiftNormalization();
        jest.spyOn(prisma.weeklySchedule, 'findFirst').mockResolvedValue(draftMeta as never);
        const tx = {
            weeklySchedule: { updateMany: jest.fn().mockResolvedValue({ count: 1 } as never) },
            scheduledShift: {
                findMany: jest.fn().mockResolvedValue([] as never),
                create: jest.fn().mockResolvedValue({ id: 50 } as never),
                findUnique: jest.fn().mockResolvedValue(createdRow as never),
            },
            auditLog: { create: jest.fn().mockResolvedValue({ id: 1 } as never) },
        };
        mockTransaction(tx);

        const result = await WeeklyScheduleService.addDraftShift(9, 4, { expectedRevision: 3, shift: newShift }, 2);

        expect(tx.weeklySchedule.updateMany).toHaveBeenCalledWith({
            where: { id: 9, companyId: 4, status: 'DRAFT', revision: 3 },
            data: { revision: 4 },
        });
        expect(tx.scheduledShift.create).toHaveBeenCalledWith(expect.objectContaining({
            data: expect.objectContaining({ scheduleId: 9, userId: 8, companyId: 4 }),
        }));
        expect(tx.auditLog.create).toHaveBeenCalledTimes(1);
        expect(result).toEqual(expect.objectContaining({
            scheduleId: 9, revision: 4,
            shift: expect.objectContaining({ id: 50, date: '2026-07-14', startTime: '08:00', endTime: '16:00' }),
        }));
    });

    it('rejects a stale revision before touching the database', async () => {
        jest.spyOn(prisma.weeklySchedule, 'findFirst').mockResolvedValue(draftMeta as never);
        const transaction = jest.spyOn(prisma, '$transaction');

        await expect(WeeklyScheduleService.addDraftShift(9, 4, { expectedRevision: 2, shift: newShift }, 2))
            .rejects.toMatchObject({ statusCode: 409 });
        expect(transaction).not.toHaveBeenCalled();
    });

    it('rejects a concurrent revision claim inside the transaction', async () => {
        mockShiftNormalization();
        jest.spyOn(prisma.weeklySchedule, 'findFirst').mockResolvedValue(draftMeta as never);
        const tx = {
            weeklySchedule: { updateMany: jest.fn().mockResolvedValue({ count: 0 } as never) },
            scheduledShift: { findMany: jest.fn(), create: jest.fn() },
        };
        mockTransaction(tx);

        await expect(WeeklyScheduleService.addDraftShift(9, 4, { expectedRevision: 3, shift: newShift }, 2))
            .rejects.toMatchObject({ statusCode: 409 });
        expect(tx.scheduledShift.create).not.toHaveBeenCalled();
    });

    it('rejects an added shift that overlaps the same employee shifts in the draft', async () => {
        mockShiftNormalization();
        jest.spyOn(prisma.weeklySchedule, 'findFirst').mockResolvedValue(draftMeta as never);
        const tx = {
            weeklySchedule: { updateMany: jest.fn().mockResolvedValue({ count: 1 } as never) },
            scheduledShift: {
                findMany: jest.fn().mockResolvedValue([{
                    id: 40, userId: 8, status: 'SCHEDULED', assignmentOverride: null,
                    startAt: new Date('2026-07-14T20:00:00Z'), endAt: new Date('2026-07-15T02:00:00Z'),
                }] as never),
                create: jest.fn(),
            },
        };
        mockTransaction(tx);

        await expect(WeeklyScheduleService.addDraftShift(9, 4, { expectedRevision: 3, shift: newShift }, 2))
            .rejects.toMatchObject({ statusCode: 409, message: expect.stringContaining('solapados') });
        expect(tx.scheduledShift.findMany).toHaveBeenCalledWith(expect.objectContaining({
            where: expect.objectContaining({ companyId: 4, scheduleId: 9 }),
        }));
        expect(tx.scheduledShift.create).not.toHaveBeenCalled();
    });

    it('updates one shift excluding itself from the overlap check', async () => {
        mockShiftNormalization();
        jest.spyOn(prisma.weeklySchedule, 'findFirst').mockResolvedValue(draftMeta as never);
        const tx = {
            weeklySchedule: { updateMany: jest.fn().mockResolvedValue({ count: 1 } as never) },
            scheduledShift: {
                findFirst: jest.fn().mockResolvedValue({ id: 50 } as never),
                findMany: jest.fn().mockResolvedValue([] as never),
                update: jest.fn().mockResolvedValue({ id: 50 } as never),
                findUnique: jest.fn().mockResolvedValue(createdRow as never),
            },
            auditLog: { create: jest.fn().mockResolvedValue({ id: 1 } as never) },
        };
        mockTransaction(tx);

        const result = await WeeklyScheduleService.updateDraftShift(9, 50, 4, { expectedRevision: 3, shift: newShift }, 2);

        expect(tx.scheduledShift.findMany).toHaveBeenCalledWith(expect.objectContaining({
            where: expect.objectContaining({ id: { not: 50 } }),
        }));
        const updateCall = tx.scheduledShift.update.mock.calls[0][0] as { where: unknown; data: Record<string, unknown> };
        expect(updateCall.where).toEqual({ id: 50 });
        expect(updateCall.data).not.toHaveProperty('companyId');
        expect(updateCall.data).not.toHaveProperty('scheduleId');
        expect(result.revision).toBe(4);
    });

    it('deletes one shift and rolls back when it no longer belongs to the draft', async () => {
        jest.spyOn(prisma.weeklySchedule, 'findFirst').mockResolvedValue(draftMeta as never);
        const tx = {
            weeklySchedule: { updateMany: jest.fn().mockResolvedValue({ count: 1 } as never) },
            scheduledShift: {
                findFirst: jest.fn()
                    .mockResolvedValueOnce({
                        userId: 8, branchId: 10,
                        startAt: new Date('2026-07-14T14:00:00Z'), endAt: new Date('2026-07-14T22:00:00Z'),
                    } as never)
                    .mockResolvedValueOnce(null as never),
                deleteMany: jest.fn().mockResolvedValue({ count: 1 } as never),
            },
            auditLog: { create: jest.fn().mockResolvedValue({ id: 1 } as never) },
        };
        mockTransaction(tx);

        await expect(WeeklyScheduleService.deleteDraftShift(9, 50, 4, '3', 2))
            .resolves.toEqual({ scheduleId: 9, revision: 4, shiftId: 50 });
        expect(tx.scheduledShift.deleteMany).toHaveBeenCalledWith({ where: { id: 50, scheduleId: 9, companyId: 4 } });
        const audit = (tx.auditLog.create.mock.calls[0][0] as { data: { details: Record<string, unknown> } }).data.details;
        expect(audit).toEqual(expect.objectContaining({
            transition: 'DELETE_SHIFT', shiftId: 50, shiftUserId: 8, branchId: 10,
            startAt: '2026-07-14T14:00:00.000Z', endAt: '2026-07-14T22:00:00.000Z',
        }));
        await expect(WeeklyScheduleService.deleteDraftShift(9, 50, 4, '3', 2))
            .rejects.toMatchObject({ statusCode: 404 });
        expect(tx.scheduledShift.deleteMany).toHaveBeenCalledTimes(1);
    });

    it('refuses per-shift edits on a published schedule and for branch-scoped actors', async () => {
        jest.spyOn(prisma.weeklySchedule, 'findFirst').mockResolvedValue({ ...draftMeta, status: 'PUBLISHED' } as never);
        await expect(WeeklyScheduleService.deleteDraftShift(9, 50, 4, 3, 2)).rejects.toMatchObject({ statusCode: 409 });
        await expect(WeeklyScheduleService.deleteDraftShift(9, 50, 4, 3, 2, 10)).rejects.toMatchObject({ statusCode: 403 });
    });

    it('seeds a new draft server-side from the published week plus the new shift', async () => {
        mockShiftNormalization();
        const tx = {
            weeklySchedule: {
                findFirst: jest.fn()
                    .mockResolvedValueOnce(null as never)
                    .mockResolvedValueOnce({ version: 1 } as never)
                    .mockResolvedValueOnce({ id: 11 } as never),
                create: jest.fn().mockResolvedValue({ id: 12, version: 2, status: 'DRAFT', revision: 0 } as never),
            },
            scheduledShift: {
                findMany: jest.fn().mockResolvedValue([{
                    userId: 5, branchId: 10, jobPositionId: null, shiftTemplateId: 3,
                    templateNameSnapshot: 'Apertura', templateColorSnapshot: '#2563EB',
                    startAt: new Date('2026-07-15T14:00:00Z'), endAt: new Date('2026-07-15T22:00:00Z'),
                    timezoneSnapshot: 'America/Managua', breakMinutes: 0, paidBreak: false, notes: null,
                    status: 'SCHEDULED', assignmentOverride: { assignedUserId: 77 },
                }] as never),
                createMany: jest.fn().mockResolvedValue({ count: 1 } as never),
                create: jest.fn().mockResolvedValue({ id: 60 } as never),
                findUnique: jest.fn().mockResolvedValue({ ...createdRow, id: 60, scheduleId: 12 } as never),
            },
            auditLog: { create: jest.fn().mockResolvedValue({ id: 1 } as never) },
        };
        mockTransaction(tx);

        const result = await WeeklyScheduleService.createDraft(4, {
            weekStart: '2026-07-13', seedFromPublished: true, shifts: [newShift],
        }, 2);

        expect(tx.weeklySchedule.create).toHaveBeenCalledWith(expect.objectContaining({
            data: expect.objectContaining({ version: 2, supersedesScheduleId: 11 }),
        }));
        expect(tx.scheduledShift.createMany).toHaveBeenCalledWith({
            data: [expect.objectContaining({ userId: 77, scheduleId: 12, companyId: 4, shiftTemplateId: 3 })],
        });
        expect(tx.scheduledShift.create).toHaveBeenCalledWith(expect.objectContaining({
            data: expect.objectContaining({ userId: 8, scheduleId: 12 }),
        }));
        expect(result).toEqual(expect.objectContaining({ id: 12, shifts: [expect.objectContaining({ id: 60 })] }));
    });

    it('refuses to seed when a draft already exists for the week', async () => {
        mockShiftNormalization();
        const tx = {
            weeklySchedule: {
                findFirst: jest.fn().mockResolvedValueOnce({ id: 13 } as never).mockResolvedValue(null as never),
                create: jest.fn(),
            },
        };
        mockTransaction(tx);

        await expect(WeeklyScheduleService.createDraft(4, {
            weekStart: '2026-07-13', seedFromPublished: true, shifts: [newShift],
        }, 2)).rejects.toMatchObject({ statusCode: 409 });
        expect(tx.weeklySchedule.create).not.toHaveBeenCalled();
    });
});

describe('HR weekly schedule at scale (lookups, legend, copy, publish)', () => {
    afterEach(() => { jest.restoreAllMocks(); });

    it('searches schedulable users for the shift form with opt-in pagination', async () => {
        const count = jest.spyOn(prisma.user, 'count').mockResolvedValue(130 as never);
        const findMany = jest.spyOn(prisma.user, 'findMany').mockResolvedValue([{ id: 8, name: 'Ana' }] as never);

        const result = await WeeklyScheduleService.listLookupUsers(4, {
            weekStart: '2026-07-13', q: 'ana', branchId: 10, jobPositionId: 3, page: 2, pageSize: 50,
        });

        const where = JSON.stringify(count.mock.calls[0][0]);
        expect(where).toContain('"name":{"contains":"ana"}');
        expect(where).toContain('"jobPositionId":3');
        expect(findMany).toHaveBeenCalledWith(expect.objectContaining({ skip: 50, take: 50 }));
        expect(result).toEqual({ users: [{ id: 8, name: 'Ana' }], total: 130, page: 2, pageSize: 50 });
    });

    it('skips the full user list in lookups when includeUsers=false', async () => {
        const users = jest.spyOn(prisma.user, 'findMany');
        jest.spyOn(prisma.branch, 'findMany').mockResolvedValue([{ id: 10 }] as never);
        jest.spyOn(prisma.jobPosition, 'findMany').mockResolvedValue([{ id: 3 }] as never);

        await expect(WeeklyScheduleService.listLookups(4, '2026-07-13', undefined, { includeUsers: false }))
            .resolves.toEqual({ users: [], branches: [{ id: 10 }], positions: [{ id: 3 }] });
        expect(users).not.toHaveBeenCalled();
    });

    it('returns a colour legend for the whole filtered week, not only the page', async () => {
        jest.spyOn(prisma.weeklySchedule, 'findMany')
            .mockResolvedValueOnce([{ id: 12, status: 'DRAFT', version: 1 }] as never)
            .mockResolvedValueOnce([] as never);
        jest.spyOn(prisma.scheduledShift, 'findMany').mockResolvedValue([
            {
                userId: 8, startAt: new Date('2026-07-14T14:00:00Z'), endAt: new Date('2026-07-14T22:00:00Z'),
                timezoneSnapshot: 'America/Managua', shiftTemplateId: 3, templateNameSnapshot: 'Apertura',
                templateColorSnapshot: '#2563EB', shiftTemplate: null, assignmentOverride: null,
            },
            {
                userId: 9, startAt: new Date('2026-07-15T14:00:00Z'), endAt: new Date('2026-07-15T22:00:00Z'),
                timezoneSnapshot: 'America/Managua', shiftTemplateId: 3, templateNameSnapshot: 'Apertura',
                templateColorSnapshot: '#2563EB', shiftTemplate: null, assignmentOverride: null,
            },
            {
                userId: 9, startAt: new Date('2026-07-16T04:00:00Z'), endAt: new Date('2026-07-16T12:00:00Z'),
                timezoneSnapshot: 'America/Managua', shiftTemplateId: null, templateNameSnapshot: null,
                templateColorSnapshot: null, shiftTemplate: null, assignmentOverride: null,
            },
        ] as never);
        jest.spyOn(prisma.user, 'count').mockResolvedValue(2 as never);
        jest.spyOn(prisma.user, 'findMany').mockResolvedValue([] as never);

        const result = await WeeklyScheduleService.listRoster(4, { weekStart: '2026-07-13', page: 1, pageSize: 25 });

        expect(result.legend).toEqual([
            { shiftTemplateId: 3, templateName: 'Apertura', templateColor: '#2563EB', startTime: '08:00', endTime: '16:00' },
            { shiftTemplateId: null, templateName: null, templateColor: null, startTime: '22:00', endTime: '06:00' },
        ]);
    });

    it('refuses a plain draft when the week already has one', async () => {
        jest.spyOn(prisma.weeklySchedule, 'findFirst')
            .mockResolvedValueOnce({ version: 2 } as never)
            .mockResolvedValueOnce(null as never)
            .mockResolvedValueOnce({ id: 13 } as never);
        const transaction = jest.spyOn(prisma, '$transaction');

        await expect(WeeklyScheduleService.createDraft(4, { weekStart: '2026-07-13', shifts: [] }, 2))
            .rejects.toMatchObject({ statusCode: 409 });
        expect(transaction).not.toHaveBeenCalled();
    });

    it('copies a week with more than 500 shifts in batches and chunked inserts', async () => {
        mockShiftNormalization();
        jest.spyOn(prisma.weeklySchedule, 'findFirst')
            .mockResolvedValueOnce({ id: 91, weekStart: new Date('2026-07-13T00:00:00Z'), notes: null } as never)
            .mockResolvedValue(null as never);
        const sourceRow = (id: number) => ({
            id, userId: 8, branchId: 10, jobPositionId: null,
            // Distinct, non-overlapping 1-minute shifts across the week.
            startAt: new Date(Date.UTC(2026, 6, 13, 12, 0) + id * 4 * 60000),
            endAt: new Date(Date.UTC(2026, 6, 13, 12, 1) + id * 4 * 60000),
            timezoneSnapshot: 'America/Managua', breakMinutes: 0, paidBreak: false, notes: null, status: 'SCHEDULED',
            templateNameSnapshot: null, templateColorSnapshot: null, shiftTemplate: null,
        });
        const sourceShifts = jest.spyOn(prisma.scheduledShift, 'findMany')
            .mockResolvedValueOnce(Array.from({ length: 1000 }, (_, index) => sourceRow(index + 1)) as never)
            .mockResolvedValueOnce(Array.from({ length: 200 }, (_, index) => sourceRow(index + 1001)) as never);
        const tx = {
            weeklySchedule: { create: jest.fn().mockResolvedValue({ id: 92, version: 1, status: 'DRAFT', revision: 0 } as never) },
            scheduledShift: { createMany: jest.fn().mockResolvedValue({ count: 1 } as never) },
            auditLog: { create: jest.fn().mockResolvedValue({ id: 1 } as never) },
        };
        const transaction = jest.spyOn(prisma, '$transaction').mockImplementation(
            (async (callback: (client: typeof tx) => Promise<unknown>) => callback(tx)) as never,
        );

        const result = await WeeklyScheduleService.copy(91, 4, '2026-07-20', 2);

        expect(sourceShifts).toHaveBeenNthCalledWith(2, expect.objectContaining({ cursor: { id: 1000 }, skip: 1, take: 1000 }));
        expect(tx.scheduledShift.createMany).toHaveBeenCalledTimes(2);
        const inserted = tx.scheduledShift.createMany.mock.calls.flatMap((call) => (call[0] as { data: unknown[] }).data);
        expect(inserted).toHaveLength(1200);
        expect(transaction.mock.calls[0][1]).toEqual(expect.objectContaining({ timeout: 120_000 }));
        expect(result).toEqual(expect.objectContaining({ id: 92, shifts: [], shiftCount: 1200 }));
    });

    it('refuses to copy onto a week that already has a draft', async () => {
        jest.spyOn(prisma.weeklySchedule, 'findFirst')
            .mockResolvedValueOnce({ id: 91, weekStart: new Date('2026-07-13T00:00:00Z'), notes: null } as never)
            .mockResolvedValueOnce(null as never)
            .mockResolvedValueOnce(null as never)
            .mockResolvedValueOnce({ id: 95 } as never);
        const sourceShifts = jest.spyOn(prisma.scheduledShift, 'findMany');

        await expect(WeeklyScheduleService.copy(91, 4, '2026-07-20', 2)).rejects.toMatchObject({ statusCode: 409 });
        expect(sourceShifts).not.toHaveBeenCalled();
    });
});

describe('HR weekly schedule review fixes', () => {
    afterEach(() => { jest.restoreAllMocks(); });

    it('never hides the week schedules behind a requested branch filter for company-wide users', async () => {
        const scheduleFindMany = jest.spyOn(prisma.weeklySchedule, 'findMany')
            .mockResolvedValueOnce([{ id: 12, status: 'DRAFT', version: 2 }, { id: 11, status: 'PUBLISHED', version: 1 }] as never)
            .mockResolvedValueOnce([] as never);
        const shifts = jest.spyOn(prisma.scheduledShift, 'findMany').mockResolvedValue([] as never);
        jest.spyOn(prisma.user, 'count').mockResolvedValue(0 as never);
        jest.spyOn(prisma.user, 'findMany').mockResolvedValue([] as never);

        const result = await WeeklyScheduleService.listRoster(4, { weekStart: '2026-07-13', branchId: 10, page: 1, pageSize: 25 });

        expect(scheduleFindMany.mock.calls[0][0]).toEqual(expect.objectContaining({
            where: { companyId: 4, weekStart: new Date('2026-07-13T00:00:00Z') },
        }));
        expect(shifts).toHaveBeenCalledWith(expect.objectContaining({ where: { companyId: 4, scheduleId: 12, branchId: 10 } }));
        expect(result.primaryScheduleId).toBe(12);
    });

    it('passes no requested branch as scope from the roster and lookup-users controllers', () => {
        const controller = readFileSync(resolve(__dirname, '../../controllers/hr-schedule.controller.ts'), 'utf8');
        const roster = controller.slice(controller.indexOf('static async scheduleRoster'), controller.indexOf('static async addShift'));
        const lookupUsers = controller.slice(controller.indexOf('static async scheduleLookupUsers'), controller.indexOf('static async scheduleRoster'));
        for (const source of [roster, lookupUsers]) {
            expect(source).toContain('}, branchScope(req));');
            expect(source).not.toContain('branchScope(req, queryId');
        }
    });

    it('limits the colour legend to employees matching the search', async () => {
        jest.spyOn(prisma.weeklySchedule, 'findMany')
            .mockResolvedValueOnce([{ id: 12, status: 'DRAFT', version: 1 }] as never)
            .mockResolvedValueOnce([] as never);
        jest.spyOn(prisma.scheduledShift, 'findMany').mockResolvedValue([
            {
                userId: 8, startAt: new Date('2026-07-14T14:00:00Z'), endAt: new Date('2026-07-14T22:00:00Z'),
                timezoneSnapshot: 'America/Managua', shiftTemplateId: 3, templateNameSnapshot: 'Apertura',
                templateColorSnapshot: '#2563EB', shiftTemplate: null, assignmentOverride: null,
            },
            {
                userId: 9, startAt: new Date('2026-07-15T20:00:00Z'), endAt: new Date('2026-07-16T04:00:00Z'),
                timezoneSnapshot: 'America/Managua', shiftTemplateId: 4, templateNameSnapshot: 'Cierre',
                templateColorSnapshot: '#DC2626', shiftTemplate: null, assignmentOverride: null,
            },
        ] as never);
        jest.spyOn(prisma.user, 'count').mockResolvedValue(1 as never);
        jest.spyOn(prisma.user, 'findMany')
            .mockResolvedValueOnce([{ id: 9 }] as never)
            .mockResolvedValueOnce([{ id: 9 }] as never);

        const result = await WeeklyScheduleService.listRoster(4, { weekStart: '2026-07-13', q: 'bea', page: 1, pageSize: 25 });

        expect(result.legend).toEqual([
            expect.objectContaining({ templateName: 'Cierre' }),
        ]);
    });

    it('refuses to publish a position-bound template worked by an employee of another position', async () => {
        jest.spyOn(prisma.weeklySchedule, 'findFirst').mockResolvedValue({
            id: 9, companyId: 4, status: 'DRAFT', revision: 2, version: 2,
            weekStart: new Date('2026-07-13T00:00:00Z'), supersedesScheduleId: null,
        } as never);
        jest.spyOn(prisma.scheduledShift, 'findMany').mockResolvedValue([{
            id: 20, userId: 5, branchId: 10, shiftTemplateId: 3, status: 'SCHEDULED',
            startAt: new Date('2026-07-14T14:00:00Z'), endAt: new Date('2026-07-14T22:00:00Z'),
            timezoneSnapshot: 'America/Managua', assignmentOverride: { assignedUserId: 8 },
        }] as never);
        const tx = {
            user: { findMany: jest.fn().mockResolvedValue([{
                id: 8, branchId: 10, allowedBranches: [],
                employee: { jobPositionId: 7, branchAssignments: [activeBranchAssignment] },
            }] as never) },
            shiftTemplate: { findMany: jest.fn().mockResolvedValue([{ id: 3, jobPositionId: 2 }] as never) },
            scheduledShift: { findMany: jest.fn() },
            weeklySchedule: { updateMany: jest.fn(), findFirst: jest.fn() },
        };
        const transaction = jest.spyOn(prisma, '$transaction').mockImplementation(
            (async (callback: (client: typeof tx) => Promise<unknown>) => callback(tx)) as never,
        );

        await expect(WeeklyScheduleService.publish(9, 4, 2, 3)).rejects.toMatchObject({ statusCode: 409 });
        expect(tx.user.findMany).toHaveBeenCalledWith(expect.objectContaining({ where: expect.objectContaining({ id: { in: [8] } }) }));
        expect(tx.weeklySchedule.updateMany).not.toHaveBeenCalled();
        // Small weeks keep retries; the timeout is bounded and proportional to the week size.
        expect(transaction.mock.calls[0][1]).toEqual(expect.objectContaining({ timeout: 15_000 }));
    });

    it('does not retry the serializable publication of a large week', async () => {
        jest.spyOn(prisma.weeklySchedule, 'findFirst').mockResolvedValue({
            id: 9, companyId: 4, status: 'DRAFT', revision: 2, version: 2,
            weekStart: new Date('2026-07-13T00:00:00Z'), supersedesScheduleId: null,
        } as never);
        jest.spyOn(prisma.scheduledShift, 'findMany').mockResolvedValue(Array.from({ length: 2500 }, (_, index) => ({
            id: index + 1, userId: index + 1, branchId: 10, shiftTemplateId: null, status: 'SCHEDULED',
            startAt: new Date('2026-07-14T14:00:00Z'), endAt: new Date('2026-07-14T22:00:00Z'),
            timezoneSnapshot: 'America/Managua', assignmentOverride: null,
        })) as never);
        const conflict = new Prisma.PrismaClientKnownRequestError('conflict', { code: 'P2034', clientVersion: 'test' });
        const transaction = jest.spyOn(prisma, '$transaction').mockRejectedValue(conflict as never);

        await expect(WeeklyScheduleService.publish(9, 4, 2, 3)).rejects.toMatchObject({ statusCode: 409 });
        expect(transaction).toHaveBeenCalledTimes(1);
        expect(transaction.mock.calls[0][1]).toEqual(expect.objectContaining({ timeout: 17_500 }));
    });
});
