import { Prisma } from '@prisma/client';
import { randomUUID } from 'node:crypto';
import prisma from '../utils/prisma';
import { isValidTimeZone, getZonedParts, zonedDateKey, zonedDateTimeToUtc } from '../utils/timezone';
import { AuditLogService } from './audit-log.service';

export class HrScheduleError extends Error {
    constructor(message: string, public readonly statusCode = 400) {
        super(message);
        this.name = 'HrScheduleError';
    }
}

const SCHEDULE_STATUSES = ['DRAFT', 'PUBLISHED', 'SUPERSEDED', 'CANCELLED'] as const;
const SWAP_STATUSES = ['PENDING', 'ACCEPTED', 'APPROVED', 'REJECTED', 'CANCELLED'] as const;
const DEFAULT_SHIFT_TEMPLATE_COLOR = '#3B82F6';
const GENERATED_SHIFT_TEMPLATE_CODE_ATTEMPTS = 3;
const ROSTER_MAX_PAGE_SIZE = 100;
const SEED_CREATE_CHUNK = 1000;
const COPY_BATCH_SIZE = 1000;
/** Large weeks (thousands of shifts) need more than Prisma's 5s interactive default. */
const LARGE_TRANSACTION_OPTIONS = { timeout: 120_000, maxWait: 10_000 };

type ScheduleStatusValue = typeof SCHEDULE_STATUSES[number];

function requiredText(value: unknown, field: string, max = 191): string {
    if (typeof value !== 'string' || !value.trim()) throw new HrScheduleError(`${field} es requerido`);
    const normalized = value.trim();
    if (normalized.length > max) throw new HrScheduleError(`${field} excede ${max} caracteres`);
    return normalized;
}

function optionalText(value: unknown, field: string, max = 5000): string | null | undefined {
    if (value === undefined) return undefined;
    if (value === null) return null;
    if (typeof value !== 'string') throw new HrScheduleError(`${field} debe ser texto`);
    const normalized = value.trim();
    if (normalized.length > max) throw new HrScheduleError(`${field} excede ${max} caracteres`);
    return normalized || null;
}

function shiftTemplateColor(value: unknown, fallback = DEFAULT_SHIFT_TEMPLATE_COLOR): string {
    if (value === undefined) return fallback;
    if (typeof value !== 'string' || !/^#[0-9A-Fa-f]{6}$/.test(value.trim())) {
        throw new HrScheduleError('color debe usar formato hexadecimal #RRGGBB');
    }
    return value.trim().toUpperCase();
}

function generatedShiftTemplateCode(): string {
    return `SHIFT_${randomUUID().replace(/-/g, '').slice(0, 24).toUpperCase()}`;
}

function positiveInt(value: unknown, field: string): number {
    const parsed = Number(value);
    if (!Number.isInteger(parsed) || parsed <= 0) throw new HrScheduleError(`${field} debe ser un entero positivo`);
    return parsed;
}

async function ensureSchedulableUser(
    companyId: number,
    userId: number,
    db: Prisma.TransactionClient | typeof prisma = prisma,
) {
    const user = await db.user.findFirst({
        where: {
            id: userId, companyId, status: 'ACTIVE', accountType: 'INTERNAL',
            employee: { is: { status: 'ACTIVE' } },
        },
        select: { id: true },
    });
    if (!user) throw new HrScheduleError('El horario requiere un usuario interno con empleado activo', 403);
}

type EmployeeBranchWindow = {
    branchId: number;
    effectiveFrom: Date;
    effectiveTo: Date | null;
};

function employeeBranchAssignmentCovers(
    assignments: EmployeeBranchWindow[],
    branchId: number,
    localDateKey: string,
) {
    return assignments.some((assignment) => {
        const from = assignment.effectiveFrom.toISOString().slice(0, 10);
        const to = assignment.effectiveTo?.toISOString().slice(0, 10) || null;
        return assignment.branchId === branchId && from <= localDateKey && (to === null || to >= localDateKey);
    });
}

async function ensureEmployeeBranchAssignment(
    companyId: number,
    userId: number,
    branchId: number,
    startAt: Date,
    timezone: string,
    db: Prisma.TransactionClient | typeof prisma = prisma,
) {
    const localDateKey = zonedDateKey(startAt, timezone);
    const localDate = parseDateKey(localDateKey, 'shiftDate').date;
    const employee = await db.employee.findFirst({
        where: {
            companyId,
            userId,
            status: 'ACTIVE',
            branchAssignments: {
                some: {
                    branchId,
                    effectiveFrom: { lte: localDate },
                    OR: [{ effectiveTo: null }, { effectiveTo: { gte: localDate } }],
                },
            },
        },
        select: { id: true },
    });
    if (!employee) {
        throw new HrScheduleError(
            `El empleado ${userId} no tiene una adscripción RH vigente para la sucursal ${branchId} en ${localDateKey}`,
            409,
        );
    }
}

function nonNegativeInt(value: unknown, field: string, fallback = 0): number {
    if (value === undefined) return fallback;
    const parsed = Number(value);
    if (!Number.isInteger(parsed) || parsed < 0) throw new HrScheduleError(`${field} debe ser un entero mayor o igual a cero`);
    return parsed;
}

function requiredNonNegativeInt(value: unknown, field: string): number {
    if (value === undefined || value === null || value === '') {
        throw new HrScheduleError(`${field} es requerido`);
    }
    return nonNegativeInt(value, field);
}

function optionalBoolean(value: unknown, field: string, fallback: boolean): boolean {
    if (value === undefined) return fallback;
    if (typeof value !== 'boolean') throw new HrScheduleError(`${field} debe ser booleano`);
    return value;
}

function optionalId(value: unknown, field: string): number | null | undefined {
    if (value === undefined) return undefined;
    if (value === null || value === '') return null;
    return positiveInt(value, field);
}

function parseTimeMinute(value: unknown, field: string): number {
    const text = requiredText(value, field, 5);
    const match = /^(\d{2}):(\d{2})$/.exec(text);
    if (!match) throw new HrScheduleError(`${field} debe tener formato HH:mm`);
    const hour = Number(match[1]);
    const minute = Number(match[2]);
    if (hour > 23 || minute > 59) throw new HrScheduleError(`${field} no es una hora válida`);
    return hour * 60 + minute;
}

function minuteToTime(value: number): string {
    return `${String(Math.floor(value / 60)).padStart(2, '0')}:${String(value % 60).padStart(2, '0')}`;
}

function parseDateKey(value: unknown, field: string): { key: string; date: Date } {
    const text = requiredText(value, field, 10);
    const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(text);
    if (!match) throw new HrScheduleError(`${field} debe tener formato YYYY-MM-DD`);
    const date = new Date(Date.UTC(Number(match[1]), Number(match[2]) - 1, Number(match[3])));
    if (
        date.getUTCFullYear() !== Number(match[1]) ||
        date.getUTCMonth() !== Number(match[2]) - 1 ||
        date.getUTCDate() !== Number(match[3])
    ) throw new HrScheduleError(`${field} no es una fecha válida`);
    return { key: text, date };
}

function parseWeekStart(value: unknown): { key: string; date: Date } {
    const parsed = parseDateKey(value, 'weekStart');
    if (parsed.date.getUTCDay() !== 1) throw new HrScheduleError('weekStart debe ser lunes');
    return parsed;
}

function addDateKey(key: string, days: number): string {
    const date = parseDateKey(key, 'date').date;
    date.setUTCDate(date.getUTCDate() + days);
    return date.toISOString().slice(0, 10);
}

function parseInstant(value: unknown, field: string): Date {
    if (typeof value !== 'string' || !/(Z|[+-]\d{2}:?\d{2})$/.test(value)) {
        throw new HrScheduleError(`${field} debe incluir zona horaria u offset`);
    }
    const result = new Date(value);
    if (Number.isNaN(result.getTime())) throw new HrScheduleError(`${field} no es un instante válido`);
    return result;
}

function localDateTime(dateKey: string, minute: number, timeZone: string, addDays = 0): Date {
    const date = parseDateKey(dateKey, 'date').date;
    date.setUTCDate(date.getUTCDate() + addDays);
    try {
        return zonedDateTimeToUtc({
            year: date.getUTCFullYear(), month: date.getUTCMonth() + 1, day: date.getUTCDate(),
            hour: Math.floor(minute / 60), minute: minute % 60, second: 0,
        }, timeZone);
    } catch (error) {
        if (error instanceof RangeError) {
            throw new HrScheduleError(`La hora local no existe en ${timeZone} por un cambio de horario`);
        }
        throw error;
    }
}

interface Interval {
    userId: number;
    startAt: Date;
    endAt: Date;
    status?: 'SCHEDULED' | 'CANCELLED';
    id?: number;
}

export function assertNoShiftOverlaps(intervals: Interval[]): void {
    const byUser = new Map<number, Interval[]>();
    for (const interval of intervals.filter((entry) => entry.status !== 'CANCELLED')) {
        const values = byUser.get(interval.userId) || [];
        values.push(interval);
        byUser.set(interval.userId, values);
    }
    for (const [userId, values] of byUser) {
        values.sort((left, right) => left.startAt.getTime() - right.startAt.getTime());
        for (let index = 1; index < values.length; index += 1) {
            if (values[index].startAt < values[index - 1].endAt) {
                throw new HrScheduleError(`El usuario ${userId} tiene turnos solapados`, 409);
            }
        }
    }
}

function assertScopedBranch(branchId: number, scopeBranchId?: number) {
    if (scopeBranchId && branchId !== scopeBranchId) {
        throw new HrScheduleError('No autorizado para operar horarios de otra sucursal', 403);
    }
}

function assertCompanyWideScheduleMutation(scopeBranchId?: number) {
    if (scopeBranchId) {
        throw new HrScheduleError(
            'Los horarios semanales se publican a nivel empresa; se requiere alcance de todas las sucursales',
            403,
        );
    }
}

function isPrismaConflict(error: unknown, code: string): boolean {
    return error instanceof Prisma.PrismaClientKnownRequestError && error.code === code;
}

async function serializableTransaction<T>(
    operation: (tx: Prisma.TransactionClient) => Promise<T>,
    options: { timeout?: number; maxWait?: number; maxAttempts?: number } = {},
): Promise<T> {
    const { maxAttempts = 3, ...transactionOptions } = options;
    for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
        try {
            return await prisma.$transaction(operation, {
                isolationLevel: Prisma.TransactionIsolationLevel.Serializable,
                ...transactionOptions,
            });
        } catch (error) {
            if (!isPrismaConflict(error, 'P2034')) throw error;
            if (attempt === maxAttempts) {
                throw new HrScheduleError('La operación tuvo un conflicto concurrente; recargue e intente nuevamente', 409);
            }
        }
    }
    throw new HrScheduleError('No fue posible completar la operación concurrente', 409);
}

async function cancelOpenSwapsForSchedule(
    tx: Prisma.TransactionClient,
    scheduleId: number,
    companyId: number,
    actorUserId: number,
    reason: 'SCHEDULE_CANCELLED' | 'SCHEDULE_SUPERSEDED',
) {
    const openRequests = await tx.shiftSwapRequest.findMany({
        where: { companyId, scheduleId, status: { in: ['PENDING', 'ACCEPTED'] } },
        select: { id: true },
    });
    if (openRequests.length === 0) return;
    const requestIds = openRequests.map((request) => request.id);
    await tx.shiftSwapRequest.updateMany({
        where: { companyId, id: { in: requestIds }, status: { in: ['PENDING', 'ACCEPTED'] } },
        data: {
            status: 'CANCELLED', decidedById: actorUserId, decidedAt: new Date(),
            decisionNotes: reason, openRequesterKey: null, openOfferedKey: null,
        },
    });
    await tx.shiftSwapReservation.deleteMany({
        where: { companyId, swapRequestId: { in: requestIds } },
    });
    await AuditLogService.log({
        companyId, userId: actorUserId, entityType: 'WeeklySchedule', entityId: scheduleId,
        action: 'UPDATE', details: { transition: 'CANCEL_OPEN_SWAPS', reason, requestIds },
    }, tx);
}

const templateInclude = {
    branch: { select: { id: true, name: true, code: true, status: true, timezone: true } },
    jobPosition: { select: { id: true, name: true, code: true, active: true } },
} satisfies Prisma.ShiftTemplateInclude;

function mapTemplate<T extends { startMinute: number; endMinute: number }>(template: T) {
    return {
        ...template,
        startTime: minuteToTime(template.startMinute),
        endTime: minuteToTime(template.endMinute),
        crossesMidnight: template.endMinute <= template.startMinute,
    };
}

export class ShiftTemplateService {
    static async list(companyId: number, filters: { branchId?: number; active?: boolean } = {}, scopeBranchId?: number) {
        const branchId = scopeBranchId || filters.branchId;
        const templates = await prisma.shiftTemplate.findMany({
            where: {
                companyId,
                ...(branchId ? { OR: [{ branchId: null }, { branchId }] } : {}),
                ...(filters.active !== undefined ? { active: filters.active } : {}),
            },
            include: templateInclude,
            orderBy: [{ active: 'desc' }, { name: 'asc' }],
        });
        return templates.map(mapTemplate);
    }

    static async getById(id: number, companyId: number, scopeBranchId?: number) {
        const template = await prisma.shiftTemplate.findFirst({
            where: {
                id,
                companyId,
                ...(scopeBranchId ? { OR: [{ branchId: null }, { branchId: scopeBranchId }] } : {}),
            },
            include: templateInclude,
        });
        if (!template) throw new HrScheduleError('Plantilla de turno no encontrada', 404);
        return mapTemplate(template);
    }

    private static async normalize(companyId: number, input: Record<string, unknown>, existing?: {
        branchId: number | null; jobPositionId: number | null; startMinute: number; endMinute: number;
        breakMinutes: number; paidBreak: boolean; name: string; code: string; color: string;
        timezone: string | null; notes: string | null;
    }, scopeBranchId?: number) {
        let branchId = input.branchId !== undefined
            ? optionalId(input.branchId, 'branchId')
            : existing?.branchId;
        if (!existing && branchId === undefined) branchId = scopeBranchId ?? null;
        if (branchId === undefined) branchId = null;
        if (scopeBranchId) {
            if (branchId === null) branchId = scopeBranchId;
            assertScopedBranch(branchId, scopeBranchId);
        }
        let timezone: string | null = null;
        if (branchId !== null) {
            const branch = await prisma.branch.findFirst({
                where: { id: branchId, companyId, status: 'ACTIVE' },
                select: { id: true, timezone: true },
            });
            if (!branch) throw new HrScheduleError('Sucursal activa no encontrada en la empresa', 404);
            timezone = branch.timezone;
        }
        const jobPositionId = input.jobPositionId !== undefined
            ? optionalId(input.jobPositionId, 'jobPositionId')
            : existing?.jobPositionId ?? null;
        if (jobPositionId && !await prisma.jobPosition.findFirst({ where: { id: jobPositionId, companyId, active: true }, select: { id: true } })) {
            throw new HrScheduleError('Puesto activo no encontrado en la empresa', 404);
        }
        const startMinute = input.startTime !== undefined ? parseTimeMinute(input.startTime, 'startTime') : existing?.startMinute;
        const endMinute = input.endTime !== undefined ? parseTimeMinute(input.endTime, 'endTime') : existing?.endMinute;
        if (startMinute === undefined || endMinute === undefined) throw new HrScheduleError('startTime y endTime son requeridos');
        if (startMinute === endMinute) throw new HrScheduleError('La plantilla no puede representar un turno de 24 horas');
        const durationMinutes = endMinute > startMinute ? endMinute - startMinute : 1440 - startMinute + endMinute;
        const breakMinutes = input.breakMinutes !== undefined
            ? nonNegativeInt(input.breakMinutes, 'breakMinutes')
            : existing?.breakMinutes || 0;
        if (breakMinutes >= durationMinutes) throw new HrScheduleError('El descanso debe ser menor que la duración del turno');
        return {
            branchId, jobPositionId,
            name: input.name !== undefined ? requiredText(input.name, 'name', 100) : existing?.name || '',
            code: input.code !== undefined ? requiredText(input.code, 'code', 30).toUpperCase() : existing?.code,
            color: shiftTemplateColor(input.color, existing?.color),
            startMinute, endMinute, breakMinutes,
            paidBreak: optionalBoolean(input.paidBreak, 'paidBreak', existing?.paidBreak ?? false),
            timezone,
            notes: input.notes !== undefined ? optionalText(input.notes, 'notes') : existing?.notes,
        };
    }

    static async create(companyId: number, input: Record<string, unknown>, actorUserId: number, scopeBranchId?: number) {
        const data = await this.normalize(companyId, input, undefined, scopeBranchId);
        const active = optionalBoolean(input.active, 'active', true);
        const explicitCode = data.code;
        for (let attempt = 1; attempt <= GENERATED_SHIFT_TEMPLATE_CODE_ATTEMPTS; attempt += 1) {
            const code = explicitCode || generatedShiftTemplateCode();
            try {
                const template = await serializableTransaction(async (tx) => {
                    const created = await tx.shiftTemplate.create({
                        data: { companyId, ...data, code, active },
                    });
                    await AuditLogService.log({
                        companyId, userId: actorUserId, entityType: 'ShiftTemplate', entityId: created.id,
                        action: 'CREATE', details: {
                            code: created.code, branchId: created.branchId, color: created.color, revision: created.revision,
                            scope: created.branchId === null ? 'COMPANY' : 'BRANCH',
                        },
                    }, tx);
                    return created;
                });
                return mapTemplate(template);
            } catch (error) {
                if (!isPrismaConflict(error, 'P2002')) throw error;
                if (explicitCode) throw new HrScheduleError('El código de plantilla ya existe en la empresa', 409);
                if (attempt === GENERATED_SHIFT_TEMPLATE_CODE_ATTEMPTS) {
                    throw new HrScheduleError('No fue posible reservar un código interno único para la plantilla', 409);
                }
            }
        }
        throw new HrScheduleError('No fue posible crear la plantilla', 409);
    }

    static async update(id: number, companyId: number, input: Record<string, unknown>, actorUserId: number, scopeBranchId?: number) {
        const existing = await this.getById(id, companyId, scopeBranchId);
        if (scopeBranchId && existing.branchId === null) {
            throw new HrScheduleError('Solo un administrador con alcance de empresa puede modificar una plantilla global', 403);
        }
        const expectedRevision = requiredNonNegativeInt(input.expectedRevision, 'expectedRevision');
        const active = optionalBoolean(input.active, 'active', existing.active);
        const statusOnlyUpdate = input.active !== undefined
            && Object.keys(input).every((field) => field === 'active' || field === 'expectedRevision');
        if (statusOnlyUpdate && active === existing.active) {
            return existing;
        }
        if (expectedRevision !== existing.revision) {
            throw new HrScheduleError('La plantilla fue modificada por otro usuario', 409);
        }
        const data = await this.normalize(companyId, input, existing, scopeBranchId);
        const template = await serializableTransaction(async (tx) => {
            const draftUsage = await tx.scheduledShift.findFirst({
                where: { companyId, shiftTemplateId: id, schedule: { status: 'DRAFT' } },
                select: { id: true, scheduleId: true },
            });
            if (draftUsage) {
                throw new HrScheduleError(
                    `La plantilla se usa en la agenda borrador ${draftUsage.scheduleId}; reemplácela antes de editarla`,
                    409,
                );
            }
            const claimed = await tx.shiftTemplate.updateMany({
                where: { id, companyId, revision: expectedRevision },
                data: { ...data, active, revision: expectedRevision + 1 },
            });
            if (claimed.count !== 1) throw new HrScheduleError('La plantilla fue modificada por otro usuario', 409);
            await AuditLogService.log({
                companyId, userId: actorUserId, entityType: 'ShiftTemplate', entityId: id,
                action: 'UPDATE', details: {
                    fields: Object.keys(input).filter((field) => field !== 'expectedRevision'),
                    fromRevision: expectedRevision,
                    toRevision: expectedRevision + 1,
                },
            }, tx);
            const updated = await tx.shiftTemplate.findFirst({ where: { id, companyId } });
            if (!updated) throw new HrScheduleError('Plantilla de turno no encontrada', 404);
            return updated;
        });
        return mapTemplate(template);
    }

    static async remove(
        id: number,
        companyId: number,
        expectedRevisionInput: unknown,
        actorUserId: number,
        scopeBranchId?: number,
    ) {
        const existing = await this.getById(id, companyId, scopeBranchId);
        if (scopeBranchId && existing.branchId === null) {
            throw new HrScheduleError('Solo un administrador con alcance de empresa puede eliminar una plantilla global', 403);
        }
        if (!existing.active) return existing;
        const expectedRevision = requiredNonNegativeInt(expectedRevisionInput, 'expectedRevision');
        if (expectedRevision !== existing.revision) {
            throw new HrScheduleError('La plantilla fue modificada por otro usuario', 409);
        }
        const template = await serializableTransaction(async (tx) => {
            const draftUsage = await tx.scheduledShift.findFirst({
                where: { companyId, shiftTemplateId: id, schedule: { status: 'DRAFT' } },
                select: { id: true, scheduleId: true },
            });
            if (draftUsage) {
                throw new HrScheduleError(
                    `La plantilla se usa en la agenda borrador ${draftUsage.scheduleId}; reemplácela antes de eliminarla`,
                    409,
                );
            }
            const claimed = await tx.shiftTemplate.updateMany({
                where: { id, companyId, active: true, revision: expectedRevision },
                data: { active: false, revision: expectedRevision + 1 },
            });
            if (claimed.count !== 1) {
                const current = await tx.shiftTemplate.findFirst({ where: { id, companyId } });
                if (current && !current.active) return current;
                throw new HrScheduleError('La plantilla fue modificada por otro usuario', 409);
            }
            await AuditLogService.log({
                companyId, userId: actorUserId, entityType: 'ShiftTemplate', entityId: id,
                action: 'DELETE', details: {
                    mode: 'SOFT_DELETE',
                    fromRevision: expectedRevision,
                    toRevision: expectedRevision + 1,
                },
            }, tx);
            const updated = await tx.shiftTemplate.findFirst({ where: { id, companyId } });
            if (!updated) throw new HrScheduleError('Plantilla de turno no encontrada', 404);
            return updated;
        });
        return mapTemplate(template);
    }
}

const scheduleInclude = {
    createdBy: { select: { id: true, name: true } },
    publishedBy: { select: { id: true, name: true } },
    shifts: {
        include: {
            user: { select: { id: true, name: true, username: true, accountType: true, status: true } },
            branch: { select: { id: true, name: true, code: true, timezone: true } },
            jobPosition: { select: { id: true, name: true, code: true } },
            shiftTemplate: { select: { id: true, name: true, code: true, color: true } },
            assignmentOverride: {
                select: {
                    id: true, assignedUserId: true, swapRequestId: true, effectiveAt: true,
                    assignedUser: { select: { id: true, name: true, username: true, accountType: true, status: true } },
                },
            },
        },
        orderBy: [{ startAt: 'asc' as const }, { userId: 'asc' as const }],
    },
    acknowledgements: { select: { id: true, userId: true, acknowledgedAt: true } },
} satisfies Prisma.WeeklyScheduleInclude;

function effectiveShiftUserId(shift: { userId: number; assignmentOverride?: { assignedUserId: number } | null }): number {
    return shift.assignmentOverride?.assignedUserId ?? shift.userId;
}

function mapSchedule<T extends { shifts: Array<{
    userId: number; startAt: Date; endAt: Date; timezoneSnapshot: string;
    user?: unknown; assignmentOverride?: { assignedUserId: number; assignedUser?: unknown } | null;
}> }>(schedule: T) {
    return {
        ...schedule,
        shifts: schedule.shifts.map((shift) => {
            const start = getZonedParts(shift.startAt, shift.timezoneSnapshot);
            const end = getZonedParts(shift.endAt, shift.timezoneSnapshot);
            return {
                ...shift,
                originalUserId: shift.userId,
                originalUser: shift.user,
                userId: effectiveShiftUserId(shift),
                user: shift.assignmentOverride?.assignedUser ?? shift.user,
                date: zonedDateKey(shift.startAt, shift.timezoneSnapshot),
                startTime: `${String(start.hour).padStart(2, '0')}:${String(start.minute).padStart(2, '0')}`,
                endTime: `${String(end.hour).padStart(2, '0')}:${String(end.minute).padStart(2, '0')}`,
            };
        }),
    };
}

export interface ScheduledShiftInput {
    userId: number;
    branchId: number;
    jobPositionId?: number | null;
    shiftTemplateId?: number | null;
    date?: string;
    startTime?: string;
    endTime?: string;
    startAt?: string;
    endAt?: string;
    breakMinutes?: number;
    paidBreak?: boolean;
    notes?: string | null;
    status?: 'SCHEDULED' | 'CANCELLED';
}

interface NormalizedScheduledShift {
    companyId: number;
    scheduleId: number;
    userId: number;
    branchId: number;
    jobPositionId: number | null;
    shiftTemplateId: number | null;
    templateNameSnapshot: string | null;
    templateColorSnapshot: string | null;
    startAt: Date;
    endAt: Date;
    timezoneSnapshot: string;
    breakMinutes: number;
    paidBreak: boolean;
    notes: string | null;
    status: 'SCHEDULED' | 'CANCELLED';
}

type BranchAssignmentWindow = {
    effectiveFrom: { lte: Date };
    OR: Array<{ effectiveTo: null } | { effectiveTo: { gte: Date } }>;
    branchId?: number;
};

/** Employee branch assignments that overlap the week (optionally limited to the scoped branch). */
function weekAssignmentWindow(week: { key: string; date: Date }, scopeBranchId?: number): BranchAssignmentWindow {
    const weekEnd = parseDateKey(addDateKey(week.key, 6), 'weekEnd').date;
    return {
        effectiveFrom: { lte: weekEnd },
        OR: [{ effectiveTo: null }, { effectiveTo: { gte: week.date } }],
        ...(scopeBranchId ? { branchId: scopeBranchId } : {}),
    };
}

/**
 * Active internal users with an active employee assigned during the week.
 * Every OR lives inside AND so scope, branch and search filters never
 * overwrite each other.
 */
function eligibleScheduleUserWhere(
    activeAssignment: BranchAssignmentWindow,
    scopeBranchId?: number,
    branchId?: number,
    jobPositionId?: number,
): Prisma.UserWhereInput {
    return {
        status: 'ACTIVE',
        accountType: 'INTERNAL',
        AND: [
            ...(scopeBranchId ? [{ OR: [
                { branchId: scopeBranchId },
                { allowedBranches: { some: { branchId: scopeBranchId } } },
            ] }] : []),
            ...(branchId ? [{ OR: [
                { branchId },
                { allowedBranches: { some: { branchId } } },
                { employee: { is: { branchAssignments: { some: { ...activeAssignment, branchId } } } } },
            ] }] : []),
        ],
        employee: {
            is: {
                status: 'ACTIVE',
                branchAssignments: { some: activeAssignment },
                ...(jobPositionId ? { jobPositionId } : {}),
            },
        },
    };
}

/** Name / username / employee code search; case and accents follow the MySQL column collation. */
function userSearchWhere(value?: string): Prisma.UserWhereInput | null {
    const q = value?.trim().slice(0, 100);
    if (!q) return null;
    return { OR: [
        { name: { contains: q } },
        { username: { contains: q } },
        { employee: { is: { employeeCode: { contains: q } } } },
    ] };
}

function scheduleUserSelect(activeAssignment: BranchAssignmentWindow) {
    return {
        id: true, name: true, username: true, status: true, accountType: true, branchId: true,
        branch: { select: { id: true, name: true, code: true, status: true } },
        allowedBranches: { select: { branch: { select: { id: true, name: true, code: true, status: true } } } },
        employee: {
            select: {
                id: true, employeeCode: true, status: true, jobPositionId: true,
                branchAssignments: {
                    where: activeAssignment,
                    select: { branchId: true, isPrimary: true, effectiveFrom: true, effectiveTo: true },
                },
            },
        },
    } satisfies Prisma.UserSelect;
}

/** Opt-in pagination: without page/pageSize everything is returned (pageSize = total). */
function pageWindow(
    pageInput: number | undefined,
    pageSizeInput: number | undefined,
    total: number,
): { page: number; pageSize: number; query: { skip?: number; take?: number } } {
    if (pageInput === undefined && pageSizeInput === undefined) {
        return { page: 1, pageSize: total, query: {} };
    }
    const pageSize = Math.min(Math.max(Math.trunc(pageSizeInput || 50), 1), ROSTER_MAX_PAGE_SIZE);
    const lastPage = Math.max(1, Math.ceil(total / pageSize));
    const page = Math.min(Math.max(Math.trunc(pageInput || 1), 1), lastPage);
    return { page, pageSize, query: { skip: (page - 1) * pageSize, take: pageSize } };
}

/**
 * Serializable publication: timeout grows with the week size (bounded) and large weeks are
 * not retried, so a conflict surfaces as 409 instead of holding locks for several minutes.
 */
function publicationTransactionOptions(shiftCount: number) {
    return {
        timeout: Math.min(Math.max(15_000, 10_000 + shiftCount * 3), 120_000),
        maxWait: 10_000,
        maxAttempts: shiftCount > 2_000 ? 1 : 3,
    };
}

function localTimeKey(instant: Date, timeZone: string): string {
    const parts = getZonedParts(instant, timeZone);
    return `${String(parts.hour).padStart(2, '0')}:${String(parts.minute).padStart(2, '0')}`;
}

interface PublicationView {
    id: number;
    companyId: number;
    status: ScheduleStatusValue;
    revision: number;
    version: number;
    weekStart: Date;
    supersedesScheduleId: number | null;
    shifts: Array<{
        id: number; userId: number; branchId: number; shiftTemplateId: number | null; startAt: Date; endAt: Date;
        status: 'SCHEDULED' | 'CANCELLED'; timezoneSnapshot: string;
    }>;
}

export class WeeklyScheduleService {
    static async listLookups(companyId: number, weekStart: string, scopeBranchId?: number, options: { includeUsers?: boolean } = {}) {
        const week = parseWeekStart(weekStart);
        const activeAssignment = weekAssignmentWindow(week, scopeBranchId);
        const includeUsers = options.includeUsers !== false;

        const [users, branches, positions] = await Promise.all([
            includeUsers ? prisma.user.findMany({
                where: { companyId, ...eligibleScheduleUserWhere(activeAssignment, scopeBranchId) },
                select: scheduleUserSelect(activeAssignment),
                orderBy: [{ name: 'asc' }, { id: 'asc' }],
            }) : Promise.resolve([]),
            prisma.branch.findMany({
                where: {
                    companyId,
                    status: 'ACTIVE',
                    ...(scopeBranchId ? { id: scopeBranchId } : {}),
                },
                select: { id: true, name: true, code: true, status: true },
                orderBy: [{ name: 'asc' }, { id: 'asc' }],
            }),
            prisma.jobPosition.findMany({
                where: { companyId, active: true },
                select: { id: true, name: true, code: true, active: true, departmentId: true },
                orderBy: [{ name: 'asc' }, { id: 'asc' }],
            }),
        ]);

        return { users, branches, positions };
    }

    /**
     * Searchable picker of schedulable employees for the shift form (same
     * eligibility as the lookups). Pagination is opt-in (page/pageSize).
     */
    static async listLookupUsers(companyId: number, filters: {
        weekStart: string; branchId?: number; jobPositionId?: number; q?: string; page?: number; pageSize?: number;
    }, scopeBranchId?: number) {
        const week = parseWeekStart(filters.weekStart);
        const activeAssignment = weekAssignmentWindow(week, scopeBranchId);
        const searchWhere = userSearchWhere(filters.q);
        const where: Prisma.UserWhereInput = {
            companyId,
            AND: [
                eligibleScheduleUserWhere(activeAssignment, scopeBranchId, filters.branchId, filters.jobPositionId),
                ...(searchWhere ? [searchWhere] : []),
            ],
        };
        const total = await prisma.user.count({ where });
        const window = pageWindow(filters.page, filters.pageSize, total);
        const users = await prisma.user.findMany({
            where,
            select: scheduleUserSelect(activeAssignment),
            orderBy: [{ name: 'asc' }, { id: 'asc' }],
            ...window.query,
        });
        return { users, total, page: window.page, pageSize: window.pageSize };
    }

    /**
     * Paged roster for the weekly planner. Rows are employees (eligible for the
     * week, plus anyone holding a shift in the primary schedule) ordered by
     * name; shifts are returned only for the requested page. Pagination is
     * opt-in: without page/pageSize every matching employee is returned.
     */
    static async listRoster(companyId: number, filters: {
        weekStart: string; branchId?: number; jobPositionId?: number; q?: string;
        page?: number; pageSize?: number;
    }, scopeBranchId?: number) {
        const week = parseWeekStart(filters.weekStart);
        const branchId = scopeBranchId || filters.branchId;
        const jobPositionId = filters.jobPositionId;

        const scheduleMeta = await prisma.weeklySchedule.findMany({
            where: {
                companyId, weekStart: week.date,
                ...(scopeBranchId ? { shifts: { some: { branchId: scopeBranchId } } } : {}),
            },
            select: { id: true, status: true, version: true },
            orderBy: [{ version: 'desc' }],
        });
        const primary = scheduleMeta.find((entry) => entry.status === 'DRAFT')
            ?? scheduleMeta.find((entry) => entry.status === 'PUBLISHED')
            ?? scheduleMeta.find((entry) => entry.status === 'CANCELLED' || entry.status === 'SUPERSEDED')
            ?? null;
        const shiftFilter: Prisma.ScheduledShiftWhereInput = {
            ...(branchId ? { branchId } : {}),
            ...(jobPositionId ? { jobPositionId } : {}),
        };
        const lightShifts = primary ? await prisma.scheduledShift.findMany({
            where: { companyId, scheduleId: primary.id, ...shiftFilter },
            select: {
                userId: true, startAt: true, endAt: true, timezoneSnapshot: true,
                shiftTemplateId: true, templateNameSnapshot: true, templateColorSnapshot: true,
                shiftTemplate: { select: { name: true, color: true } },
                assignmentOverride: { select: { assignedUserId: true } },
            },
        }) : [];
        const shiftUserIds = Array.from(new Set(lightShifts.map(effectiveShiftUserId)));

        const activeAssignment = weekAssignmentWindow(week, scopeBranchId);
        const eligible = eligibleScheduleUserWhere(activeAssignment, scopeBranchId, filters.branchId, jobPositionId);
        const searchWhere = userSearchWhere(filters.q);
        const rosterWhere: Prisma.UserWhereInput = {
            companyId,
            AND: [
                { OR: [eligible, ...(shiftUserIds.length ? [{ id: { in: shiftUserIds } }] : [])] },
                ...(searchWhere ? [searchWhere] : []),
            ],
        };

        const total = await prisma.user.count({ where: rosterWhere });
        const window = pageWindow(filters.page, filters.pageSize, total);
        const users = await prisma.user.findMany({
            where: rosterWhere,
            select: scheduleUserSelect(activeAssignment),
            orderBy: [{ name: 'asc' }, { id: 'asc' }],
            ...window.query,
        });

        // Distinct employees on shift per local day over the whole filtered set (search included).
        let countedUsers: Set<number> | null = null;
        if (searchWhere && shiftUserIds.length) {
            const matching = await prisma.user.findMany({
                where: { companyId, id: { in: shiftUserIds }, ...searchWhere },
                select: { id: true },
            });
            countedUsers = new Set(matching.map((entry) => entry.id));
        } else if (searchWhere) {
            countedUsers = new Set();
        }
        const perDay = new Map<string, Set<number>>();
        for (let offset = 0; offset < 7; offset += 1) perDay.set(addDateKey(week.key, offset), new Set());
        for (const shift of lightShifts) {
            const userId = effectiveShiftUserId(shift);
            if (countedUsers && !countedUsers.has(userId)) continue;
            perDay.get(zonedDateKey(shift.startAt, shift.timezoneSnapshot))?.add(userId);
        }
        const dayCounts = Object.fromEntries(Array.from(perDay, ([day, set]) => [day, set.size]));

        // Colour legend over the whole filtered week (not only the visible page).
        const legend = new Map<string, {
            shiftTemplateId: number | null; templateName: string | null; templateColor: string | null;
            startTime: string; endTime: string;
        }>();
        for (const shift of lightShifts) {
            if (countedUsers && !countedUsers.has(effectiveShiftUserId(shift))) continue;
            const templateName = shift.templateNameSnapshot?.trim() || shift.shiftTemplate?.name?.trim() || null;
            const templateColor = shift.templateColorSnapshot || shift.shiftTemplate?.color || null;
            const startTime = localTimeKey(shift.startAt, shift.timezoneSnapshot);
            const endTime = localTimeKey(shift.endAt, shift.timezoneSnapshot);
            const key = `${shift.shiftTemplateId ?? 'custom'}|${templateName ?? ''}|${templateColor ?? ''}|${startTime}|${endTime}`;
            if (!legend.has(key)) {
                legend.set(key, { shiftTemplateId: shift.shiftTemplateId, templateName, templateColor, startTime, endTime });
            }
        }

        const pageIds = users.map((user) => user.id);
        const schedules = scheduleMeta.length ? await prisma.weeklySchedule.findMany({
            where: { companyId, id: { in: scheduleMeta.map((entry) => entry.id) } },
            include: {
                ...scheduleInclude,
                shifts: {
                    ...scheduleInclude.shifts,
                    where: {
                        ...shiftFilter,
                        OR: [
                            { assignmentOverride: { is: { assignedUserId: { in: pageIds } } } },
                            { userId: { in: pageIds }, assignmentOverride: { is: null } },
                        ],
                    },
                },
                acknowledgements: { ...scheduleInclude.acknowledgements, where: { userId: { in: pageIds } } },
            },
            orderBy: [{ weekStart: 'desc' }, { version: 'desc' }],
        }) : [];

        return {
            users,
            total,
            page: window.page,
            pageSize: window.pageSize,
            primaryScheduleId: primary?.id ?? null,
            schedules: schedules.map(mapSchedule),
            dayCounts,
            hasAnyShifts: lightShifts.length > 0,
            legend: Array.from(legend.values()),
            conflicts: [] as unknown[],
        };
    }

    private static async loadDraftForShiftMutation(id: number, companyId: number, expectedRevisionInput: unknown) {
        const expectedRevision = requiredNonNegativeInt(expectedRevisionInput, 'expectedRevision');
        const schedule = await prisma.weeklySchedule.findFirst({
            where: { id, companyId },
            select: { id: true, status: true, revision: true, weekStart: true },
        });
        if (!schedule) throw new HrScheduleError('Agenda semanal no encontrada', 404);
        if (schedule.status !== 'DRAFT') throw new HrScheduleError('Una agenda publicada es inmutable', 409);
        if (schedule.revision !== expectedRevision) throw new HrScheduleError('La agenda fue modificada por otro usuario', 409);
        return { schedule, expectedRevision, weekStart: schedule.weekStart.toISOString().slice(0, 10) };
    }

    private static async claimDraftRevision(tx: Prisma.TransactionClient, id: number, companyId: number, expectedRevision: number) {
        const claimed = await tx.weeklySchedule.updateMany({
            where: { id, companyId, status: 'DRAFT', revision: expectedRevision },
            data: { revision: expectedRevision + 1 },
        });
        if (claimed.count !== 1) throw new HrScheduleError('La agenda fue modificada por otro usuario', 409);
    }

    private static async assertNoOverlapWithUserShifts(
        tx: Prisma.TransactionClient,
        scheduleId: number,
        companyId: number,
        shift: NormalizedScheduledShift,
        excludeShiftId?: number,
    ) {
        const others = await tx.scheduledShift.findMany({
            where: {
                companyId, scheduleId,
                ...(excludeShiftId ? { id: { not: excludeShiftId } } : {}),
                OR: [
                    { assignmentOverride: { is: { assignedUserId: shift.userId } } },
                    { userId: shift.userId, assignmentOverride: { is: null } },
                ],
            },
            select: {
                id: true, userId: true, startAt: true, endAt: true, status: true,
                assignmentOverride: { select: { assignedUserId: true } },
            },
        });
        assertNoShiftOverlaps([
            ...others.map((entry) => ({
                id: entry.id, userId: effectiveShiftUserId(entry), startAt: entry.startAt, endAt: entry.endAt, status: entry.status,
            })),
            shift,
        ]);
    }

    private static async mappedShift(tx: Prisma.TransactionClient, shiftId: number) {
        const shift = await tx.scheduledShift.findUnique({ where: { id: shiftId }, include: scheduleInclude.shifts.include });
        if (!shift) throw new HrScheduleError('Turno no encontrado', 404);
        return mapSchedule({ shifts: [shift] }).shifts[0];
    }

    static async addDraftShift(
        id: number,
        companyId: number,
        input: { expectedRevision?: unknown; shift?: ScheduledShiftInput },
        actorUserId: number,
        scopeBranchId?: number,
    ) {
        assertCompanyWideScheduleMutation(scopeBranchId);
        const { expectedRevision, weekStart } = await this.loadDraftForShiftMutation(id, companyId, input.expectedRevision);
        const [normalized] = await this.normalizeShifts(companyId, id, weekStart, [input.shift as ScheduledShiftInput], scopeBranchId);
        return prisma.$transaction(async (tx) => {
            await this.claimDraftRevision(tx, id, companyId, expectedRevision);
            await this.assertNoOverlapWithUserShifts(tx, id, companyId, normalized);
            const created = await tx.scheduledShift.create({ data: normalized, select: { id: true } });
            await AuditLogService.log({
                companyId, userId: actorUserId, entityType: 'WeeklySchedule', entityId: id,
                action: 'UPDATE', details: { transition: 'ADD_SHIFT', shiftId: created.id, userId: normalized.userId, revision: expectedRevision + 1 },
            }, tx);
            return { scheduleId: id, revision: expectedRevision + 1, shift: await this.mappedShift(tx, created.id) };
        });
    }

    static async updateDraftShift(
        id: number,
        shiftId: number,
        companyId: number,
        input: { expectedRevision?: unknown; shift?: ScheduledShiftInput },
        actorUserId: number,
        scopeBranchId?: number,
    ) {
        assertCompanyWideScheduleMutation(scopeBranchId);
        const { expectedRevision, weekStart } = await this.loadDraftForShiftMutation(id, companyId, input.expectedRevision);
        const [normalized] = await this.normalizeShifts(companyId, id, weekStart, [input.shift as ScheduledShiftInput], scopeBranchId);
        return prisma.$transaction(async (tx) => {
            await this.claimDraftRevision(tx, id, companyId, expectedRevision);
            const existing = await tx.scheduledShift.findFirst({ where: { id: shiftId, scheduleId: id, companyId }, select: { id: true } });
            if (!existing) throw new HrScheduleError('El turno ya no existe en el borrador', 404);
            await this.assertNoOverlapWithUserShifts(tx, id, companyId, normalized, shiftId);
            const data: Partial<NormalizedScheduledShift> = { ...normalized };
            delete data.companyId;
            delete data.scheduleId;
            await tx.scheduledShift.update({ where: { id: shiftId }, data });
            await AuditLogService.log({
                companyId, userId: actorUserId, entityType: 'WeeklySchedule', entityId: id,
                action: 'UPDATE', details: { transition: 'UPDATE_SHIFT', shiftId, userId: normalized.userId, revision: expectedRevision + 1 },
            }, tx);
            return { scheduleId: id, revision: expectedRevision + 1, shift: await this.mappedShift(tx, shiftId) };
        });
    }

    static async deleteDraftShift(
        id: number,
        shiftId: number,
        companyId: number,
        expectedRevisionInput: unknown,
        actorUserId: number,
        scopeBranchId?: number,
    ) {
        assertCompanyWideScheduleMutation(scopeBranchId);
        const { expectedRevision } = await this.loadDraftForShiftMutation(id, companyId, expectedRevisionInput);
        return prisma.$transaction(async (tx) => {
            await this.claimDraftRevision(tx, id, companyId, expectedRevision);
            const existing = await tx.scheduledShift.findFirst({
                where: { id: shiftId, scheduleId: id, companyId },
                select: { userId: true, branchId: true, startAt: true, endAt: true },
            });
            if (!existing) throw new HrScheduleError('El turno ya no existe en el borrador', 404);
            const removed = await tx.scheduledShift.deleteMany({ where: { id: shiftId, scheduleId: id, companyId } });
            if (removed.count !== 1) throw new HrScheduleError('El turno ya no existe en el borrador', 404);
            await AuditLogService.log({
                companyId, userId: actorUserId, entityType: 'WeeklySchedule', entityId: id,
                action: 'UPDATE', details: {
                    transition: 'DELETE_SHIFT', shiftId, revision: expectedRevision + 1,
                    shiftUserId: existing.userId, branchId: existing.branchId,
                    startAt: existing.startAt.toISOString(), endAt: existing.endAt.toISOString(),
                },
            }, tx);
            return { scheduleId: id, revision: expectedRevision + 1, shiftId };
        });
    }

    static async list(companyId: number, filters: {
        weekStart?: string; status?: string; branchId?: number; userId?: number; jobPositionId?: number;
    } = {}, scopeBranchId?: number) {
        const where: Prisma.WeeklyScheduleWhereInput = { companyId };
        if (filters.weekStart) where.weekStart = parseWeekStart(filters.weekStart).date;
        if (filters.status) {
            if (!SCHEDULE_STATUSES.includes(filters.status as ScheduleStatusValue)) throw new HrScheduleError('Estado de agenda inválido');
            where.status = filters.status as ScheduleStatusValue;
        }
        const branchId = scopeBranchId || filters.branchId;
        const effectiveUserFilter = filters.userId ? {
            OR: [
                { assignmentOverride: { is: { assignedUserId: filters.userId } } },
                { userId: filters.userId, assignmentOverride: { is: null } },
            ],
        } : {};
        if (branchId || filters.userId || filters.jobPositionId) {
            where.shifts = { some: {
                ...(branchId ? { branchId } : {}),
                ...effectiveUserFilter,
                ...(filters.jobPositionId ? { jobPositionId: filters.jobPositionId } : {}),
            } };
        }
        const shiftFilter = {
            ...(branchId ? { branchId } : {}),
            ...effectiveUserFilter,
            ...(filters.jobPositionId ? { jobPositionId: filters.jobPositionId } : {}),
        };
        const schedules = await prisma.weeklySchedule.findMany({
            where,
            include: {
                ...scheduleInclude,
                shifts: {
                    ...scheduleInclude.shifts,
                    ...(branchId || filters.userId || filters.jobPositionId ? { where: shiftFilter } : {}),
                },
            },
            orderBy: [{ weekStart: 'desc' }, { version: 'desc' }],
        });
        return schedules.map((schedule) => {
            const mapped = mapSchedule(schedule);
            if (!branchId && !filters.userId && !filters.jobPositionId) return mapped;
            const visibleUsers = new Set(mapped.shifts.map((shift) => shift.userId));
            return {
                ...mapped,
                acknowledgements: mapped.acknowledgements.filter((entry) => visibleUsers.has(entry.userId)),
            };
        });
    }

    static async getById(id: number, companyId: number, scopeBranchId?: number) {
        const schedule = await prisma.weeklySchedule.findFirst({ where: { id, companyId }, include: scheduleInclude });
        if (!schedule) throw new HrScheduleError('Agenda semanal no encontrada', 404);
        if (scopeBranchId && schedule.shifts.length > 0 && schedule.shifts.some((shift) => shift.branchId !== scopeBranchId)) {
            throw new HrScheduleError('La agenda contiene turnos fuera de la sucursal autorizada', 403);
        }
        return mapSchedule(schedule);
    }

    static async createDraft(companyId: number, input: {
        weekStart?: string; notes?: string | null; shifts?: ScheduledShiftInput[]; seedFromPublished?: boolean;
    }, actorUserId: number, scopeBranchId?: number) {
        assertCompanyWideScheduleMutation(scopeBranchId);
        if (input.seedFromPublished === true) return this.createSeededDraft(companyId, input, actorUserId);
        const week = parseWeekStart(input.weekStart);
        const shifts = await this.normalizeShifts(companyId, 0, week.key, input.shifts || [], scopeBranchId);
        const [latest, currentPublished, existingDraft] = await Promise.all([
            prisma.weeklySchedule.findFirst({ where: { companyId, weekStart: week.date }, orderBy: { version: 'desc' }, select: { version: true } }),
            prisma.weeklySchedule.findFirst({ where: { companyId, weekStart: week.date, status: 'PUBLISHED' }, select: { id: true } }),
            prisma.weeklySchedule.findFirst({ where: { companyId, weekStart: week.date, status: 'DRAFT' }, select: { id: true } }),
        ]);
        if (existingDraft) throw new HrScheduleError('Ya existe un borrador para esta semana; recargue antes de guardar', 409);
        const schedule = await prisma.$transaction(async (tx) => {
            const schedule = await tx.weeklySchedule.create({
                data: {
                    companyId, weekStart: week.date, version: (latest?.version || 0) + 1,
                    supersedesScheduleId: currentPublished?.id || null,
                    createdById: actorUserId,
                    notes: optionalText(input.notes, 'notes'),
                },
            });
            if (shifts.length) {
                await tx.scheduledShift.createMany({
                    data: shifts.map((shift) => ({ ...shift, scheduleId: schedule.id })),
                });
            }
            await AuditLogService.log({
                companyId, userId: actorUserId, entityType: 'WeeklySchedule', entityId: schedule.id,
                action: 'CREATE', details: { weekStart: week.key, version: schedule.version, shiftCount: shifts.length },
            }, tx);
            return schedule;
        });
        return this.getById(schedule.id, companyId, scopeBranchId);
    }

    /**
     * Creates a new draft version server-side from the week's published
     * schedule (rows copied as-is with the effective assignee) plus the given
     * new shifts, so the client never ships the whole week. Returns metadata
     * and the newly added shifts only.
     */
    private static async createSeededDraft(companyId: number, input: {
        weekStart?: string; notes?: string | null; shifts?: ScheduledShiftInput[];
    }, actorUserId: number) {
        const week = parseWeekStart(input.weekStart);
        const added = await this.normalizeShifts(companyId, 0, week.key, input.shifts || []);
        const draft = await prisma.$transaction(async (tx) => {
            const [existingDraft, latest, published] = await Promise.all([
                tx.weeklySchedule.findFirst({ where: { companyId, weekStart: week.date, status: 'DRAFT' }, select: { id: true } }),
                tx.weeklySchedule.findFirst({ where: { companyId, weekStart: week.date }, orderBy: { version: 'desc' }, select: { version: true } }),
                tx.weeklySchedule.findFirst({ where: { companyId, weekStart: week.date, status: 'PUBLISHED' }, select: { id: true } }),
            ]);
            if (existingDraft) {
                throw new HrScheduleError('Ya existe un borrador para esta semana; recargue antes de guardar', 409);
            }
            const seedRows = published ? await tx.scheduledShift.findMany({
                where: { companyId, scheduleId: published.id },
                select: {
                    userId: true, branchId: true, jobPositionId: true, shiftTemplateId: true,
                    templateNameSnapshot: true, templateColorSnapshot: true, startAt: true, endAt: true,
                    timezoneSnapshot: true, breakMinutes: true, paidBreak: true, notes: true, status: true,
                    assignmentOverride: { select: { assignedUserId: true } },
                },
                orderBy: [{ startAt: 'asc' }, { id: 'asc' }],
            }) : [];
            const seeded = seedRows.map(({ assignmentOverride, ...row }) => ({
                ...row,
                // The new version keeps the effective assignee (approved swaps stay applied).
                userId: assignmentOverride?.assignedUserId ?? row.userId,
            }));
            assertNoShiftOverlaps([...seeded, ...added]);
            const schedule = await tx.weeklySchedule.create({
                data: {
                    companyId, weekStart: week.date, version: (latest?.version || 0) + 1,
                    supersedesScheduleId: published?.id || null,
                    createdById: actorUserId,
                    notes: optionalText(input.notes, 'notes'),
                },
            });
            const rows = seeded.map((row) => ({ ...row, companyId, scheduleId: schedule.id }));
            for (let index = 0; index < rows.length; index += SEED_CREATE_CHUNK) {
                await tx.scheduledShift.createMany({ data: rows.slice(index, index + SEED_CREATE_CHUNK) });
            }
            const addedIds: number[] = [];
            for (const shift of added) {
                const created = await tx.scheduledShift.create({ data: { ...shift, scheduleId: schedule.id }, select: { id: true } });
                addedIds.push(created.id);
            }
            await AuditLogService.log({
                companyId, userId: actorUserId, entityType: 'WeeklySchedule', entityId: schedule.id,
                action: 'CREATE', details: {
                    weekStart: week.key, version: schedule.version, seededFrom: published?.id ?? null,
                    seededShiftCount: seeded.length, shiftCount: seeded.length + added.length,
                },
            }, tx);
            const shifts = [];
            for (const shiftId of addedIds) shifts.push(await this.mappedShift(tx, shiftId));
            return { ...schedule, shifts };
        }, LARGE_TRANSACTION_OPTIONS);
        return draft;
    }

    private static async normalizeShifts(
        companyId: number,
        scheduleId: number,
        weekStart: string,
        shifts: ScheduledShiftInput[],
        scopeBranchId?: number,
        maxShifts = 500,
    ): Promise<NormalizedScheduledShift[]> {
        if (!Array.isArray(shifts)) throw new HrScheduleError('shifts debe ser un arreglo');
        if (shifts.length > maxShifts) throw new HrScheduleError(`Una agenda no puede contener más de ${maxShifts} turnos`);
        for (const [index, shift] of shifts.entries()) {
            if (!shift || typeof shift !== 'object' || Array.isArray(shift)) {
                throw new HrScheduleError(`shifts[${index}] debe ser un objeto`);
            }
            if (shift.paidBreak !== undefined && typeof shift.paidBreak !== 'boolean') {
                throw new HrScheduleError(`shifts[${index}].paidBreak debe ser booleano`);
            }
        }
        const branchIds = Array.from(new Set(shifts.map((shift) => positiveInt(shift.branchId, 'branchId'))));
        const userIds = Array.from(new Set(shifts.map((shift) => positiveInt(shift.userId, 'userId'))));
        const requestedPositionIds = Array.from(new Set(shifts.map((shift) => optionalId(shift.jobPositionId, 'jobPositionId')).filter((id): id is number => !!id)));
        const templateIds = Array.from(new Set(shifts.map((shift) => optionalId(shift.shiftTemplateId, 'shiftTemplateId')).filter((id): id is number => !!id)));
        branchIds.forEach((branchId) => assertScopedBranch(branchId, scopeBranchId));
        const weekEnd = addDateKey(weekStart, 6);
        const weekStartDate = parseDateKey(weekStart, 'weekStart').date;
        const weekEndDate = parseDateKey(weekEnd, 'weekEnd').date;
        const [branches, users, templates] = await Promise.all([
            prisma.branch.findMany({ where: { companyId, id: { in: branchIds }, status: 'ACTIVE' }, select: { id: true, timezone: true } }),
            prisma.user.findMany({
                where: {
                    companyId, id: { in: userIds }, status: 'ACTIVE',
                    accountType: 'INTERNAL', employee: { is: { status: 'ACTIVE' } },
                },
                select: {
                    id: true,
                    branchId: true,
                    allowedBranches: { select: { branchId: true } },
                    employee: {
                        select: {
                            jobPositionId: true,
                            branchAssignments: {
                                where: {
                                    effectiveFrom: { lte: weekEndDate },
                                    OR: [{ effectiveTo: null }, { effectiveTo: { gte: weekStartDate } }],
                                },
                                select: { branchId: true, effectiveFrom: true, effectiveTo: true },
                            },
                        },
                    },
                },
            }),
            prisma.shiftTemplate.findMany({
                where: { companyId, id: { in: templateIds }, active: true },
                select: {
                    id: true,
                    branchId: true,
                    jobPositionId: true,
                    name: true,
                    color: true,
                    startMinute: true,
                    endMinute: true,
                    breakMinutes: true,
                    paidBreak: true,
                    timezone: true,
                },
            }),
        ]);
        const positionIds = Array.from(new Set([
            ...requestedPositionIds,
            ...templates.map((template) => template.jobPositionId).filter((id): id is number => id !== null),
        ]));
        const positions = await prisma.jobPosition.findMany({
            where: { companyId, id: { in: positionIds }, active: true },
            select: { id: true },
        });
        if (branches.length !== branchIds.length) throw new HrScheduleError('Una o más sucursales no son válidas para la empresa', 404);
        if (users.length !== userIds.length) throw new HrScheduleError('Uno o más usuarios no son válidos para la empresa', 404);
        if (positions.length !== positionIds.length) throw new HrScheduleError('Uno o más puestos no son válidos para la empresa', 404);
        if (templates.length !== templateIds.length) throw new HrScheduleError('Una o más plantillas no son válidas para la empresa', 404);
        const branchMap = new Map(branches.map((branch) => [branch.id, branch]));
        const userMap = new Map(users.map((user) => [user.id, user]));
        const templateMap = new Map(templates.map((template) => [template.id, template]));
        const normalized = shifts.map((shift): NormalizedScheduledShift => {
            const userId = positiveInt(shift.userId, 'userId');
            const branchId = positiveInt(shift.branchId, 'branchId');
            const branch = branchMap.get(branchId)!;
            const user = userMap.get(userId)!;
            if (user.branchId !== branchId && !user.allowedBranches.some((entry) => entry.branchId === branchId)) {
                throw new HrScheduleError(`El usuario ${userId} no está autorizado para la sucursal ${branchId}`, 409);
            }
            const shiftTemplateId = optionalId(shift.shiftTemplateId, 'shiftTemplateId') || null;
            const template = shiftTemplateId ? templateMap.get(shiftTemplateId) : undefined;
            if (template && template.branchId !== null && template.branchId !== branchId) {
                throw new HrScheduleError('La plantilla seleccionada pertenece a otra sucursal');
            }
            const requestedJobPositionId = optionalId(shift.jobPositionId, 'jobPositionId') || null;
            if (template?.jobPositionId && requestedJobPositionId && template.jobPositionId !== requestedJobPositionId) {
                throw new HrScheduleError('La plantilla seleccionada pertenece a otro puesto');
            }
            if (template?.jobPositionId && user.employee?.jobPositionId !== template.jobPositionId) {
                throw new HrScheduleError(`La plantilla seleccionada no corresponde al puesto del empleado ${userId}`, 409);
            }
            const jobPositionId = template?.jobPositionId || requestedJobPositionId;
            const hasLocal = shift.date !== undefined || shift.startTime !== undefined || shift.endTime !== undefined;
            const hasInstant = shift.startAt !== undefined || shift.endAt !== undefined;
            if (hasLocal && hasInstant) throw new HrScheduleError('Use date/startTime/endTime o startAt/endAt, no ambos');
            let startAt: Date;
            let endAt: Date;
            if (template) {
                if (hasInstant) {
                    throw new HrScheduleError('Al usar shiftTemplateId envíe date; las horas se derivan de la plantilla');
                }
                const dateKey = parseDateKey(shift.date, 'date').key;
                if (shift.startTime !== undefined && parseTimeMinute(shift.startTime, 'startTime') !== template.startMinute) {
                    throw new HrScheduleError('startTime no coincide con la plantilla seleccionada');
                }
                if (shift.endTime !== undefined && parseTimeMinute(shift.endTime, 'endTime') !== template.endMinute) {
                    throw new HrScheduleError('endTime no coincide con la plantilla seleccionada');
                }
                startAt = localDateTime(dateKey, template.startMinute, branch.timezone);
                endAt = localDateTime(
                    dateKey,
                    template.endMinute,
                    branch.timezone,
                    template.endMinute <= template.startMinute ? 1 : 0,
                );
            } else if (hasLocal) {
                const dateKey = parseDateKey(shift.date, 'date').key;
                const startMinute = parseTimeMinute(shift.startTime, 'startTime');
                const endMinute = parseTimeMinute(shift.endTime, 'endTime');
                if (startMinute === endMinute) throw new HrScheduleError('El turno no puede durar 24 horas');
                startAt = localDateTime(dateKey, startMinute, branch.timezone);
                endAt = localDateTime(dateKey, endMinute, branch.timezone, endMinute <= startMinute ? 1 : 0);
            } else {
                startAt = parseInstant(shift.startAt, 'startAt');
                endAt = parseInstant(shift.endAt, 'endAt');
            }
            if (endAt <= startAt) throw new HrScheduleError('endAt debe ser posterior a startAt');
            const durationMinutes = Math.round((endAt.getTime() - startAt.getTime()) / 60000);
            if (durationMinutes > 48 * 60) throw new HrScheduleError('Un turno no puede exceder 48 horas');
            const localStart = zonedDateKey(startAt, branch.timezone);
            if (localStart < weekStart || localStart > weekEnd) {
                throw new HrScheduleError(`El turno debe iniciar dentro de la semana ${weekStart}`);
            }
            if (!employeeBranchAssignmentCovers(user.employee!.branchAssignments, branchId, localStart)) {
                throw new HrScheduleError(
                    `El empleado ${userId} no tiene una adscripción RH vigente para la sucursal ${branchId} en ${localStart}`,
                    409,
                );
            }
            if (template && shift.breakMinutes !== undefined
                && nonNegativeInt(shift.breakMinutes, 'breakMinutes') !== template.breakMinutes) {
                throw new HrScheduleError('breakMinutes no coincide con la plantilla seleccionada');
            }
            if (template && shift.paidBreak !== undefined && shift.paidBreak !== template.paidBreak) {
                throw new HrScheduleError('paidBreak no coincide con la plantilla seleccionada');
            }
            const breakMinutes = template?.breakMinutes ?? nonNegativeInt(shift.breakMinutes, 'breakMinutes');
            if (breakMinutes >= durationMinutes) throw new HrScheduleError('El descanso debe ser menor que la duración del turno');
            const status = shift.status || 'SCHEDULED';
            if (status !== 'SCHEDULED' && status !== 'CANCELLED') throw new HrScheduleError('Estado de turno inválido');
            return {
                companyId, scheduleId, userId, branchId, jobPositionId, shiftTemplateId,
                templateNameSnapshot: template?.name || null,
                templateColorSnapshot: template?.color || null,
                startAt, endAt, timezoneSnapshot: branch.timezone, breakMinutes,
                paidBreak: template?.paidBreak ?? shift.paidBreak ?? false,
                notes: optionalText(shift.notes, 'notes') || null, status,
            };
        });
        assertNoShiftOverlaps(normalized);
        return normalized;
    }

    static async replaceDraftShifts(
        id: number,
        companyId: number,
        input: { expectedRevision?: number; shifts?: ScheduledShiftInput[]; notes?: string | null },
        actorUserId: number,
        scopeBranchId?: number,
    ) {
        assertCompanyWideScheduleMutation(scopeBranchId);
        const schedule = await this.getById(id, companyId, scopeBranchId);
        if (schedule.status !== 'DRAFT') throw new HrScheduleError('Una agenda publicada es inmutable', 409);
        const expectedRevision = nonNegativeInt(input.expectedRevision, 'expectedRevision');
        if (expectedRevision !== schedule.revision) throw new HrScheduleError('La agenda fue modificada por otro usuario', 409);
        const weekStart = schedule.weekStart.toISOString().slice(0, 10);
        const shifts = await this.normalizeShifts(companyId, id, weekStart, input.shifts || [], scopeBranchId);
        await prisma.$transaction(async (tx) => {
            const claimed = await tx.weeklySchedule.updateMany({
                where: { id, companyId, status: 'DRAFT', revision: expectedRevision },
                data: { revision: expectedRevision + 1, ...(input.notes !== undefined ? { notes: optionalText(input.notes, 'notes') } : {}) },
            });
            if (claimed.count !== 1) throw new HrScheduleError('La agenda fue modificada por otro usuario', 409);
            await tx.scheduledShift.deleteMany({ where: { scheduleId: id } });
            if (shifts.length) await tx.scheduledShift.createMany({ data: shifts });
            await AuditLogService.log({
                companyId, userId: actorUserId, entityType: 'WeeklySchedule', entityId: id,
                action: 'UPDATE', details: { revision: expectedRevision + 1, shiftCount: shifts.length },
            }, tx);
        });
        return this.getById(id, companyId, scopeBranchId);
    }

    static async copy(
        sourceId: number,
        companyId: number,
        targetWeekStart: string,
        actorUserId: number,
        scopeBranchId?: number,
    ) {
        assertCompanyWideScheduleMutation(scopeBranchId);
        const source = await prisma.weeklySchedule.findFirst({
            where: { id: sourceId, companyId },
            select: { id: true, weekStart: true, notes: true },
        });
        if (!source) throw new HrScheduleError('Agenda semanal no encontrada', 404);
        const target = parseWeekStart(targetWeekStart);
        const dayDelta = Math.round((target.date.getTime() - source.weekStart.getTime()) / 86400000);
        const [latest, currentPublished, existingDraft] = await Promise.all([
            prisma.weeklySchedule.findFirst({ where: { companyId, weekStart: target.date }, orderBy: { version: 'desc' }, select: { version: true } }),
            prisma.weeklySchedule.findFirst({ where: { companyId, weekStart: target.date, status: 'PUBLISHED' }, select: { id: true } }),
            prisma.weeklySchedule.findFirst({ where: { companyId, weekStart: target.date, status: 'DRAFT' }, select: { id: true } }),
        ]);
        if (existingDraft) throw new HrScheduleError('Ya existe un borrador para la semana destino; edítelo o cancélelo antes de copiar', 409);

        // Validate and normalize the source in batches (no 500 cap, no full join load). Each
        // batch revalidates users, branches and RH assignments for the target week exactly
        // like a regular draft; overlaps are inherited from the valid source schedule.
        const copiedShifts: NormalizedScheduledShift[] = [];
        let cursor: number | undefined;
        for (;;) {
            const batch = await prisma.scheduledShift.findMany({
                where: { companyId, scheduleId: sourceId },
                select: {
                    id: true, userId: true, branchId: true, jobPositionId: true, startAt: true, endAt: true,
                    timezoneSnapshot: true, breakMinutes: true, paidBreak: true, notes: true, status: true,
                    templateNameSnapshot: true, templateColorSnapshot: true,
                    shiftTemplate: { select: { name: true, color: true } },
                },
                orderBy: { id: 'asc' },
                take: COPY_BATCH_SIZE,
                ...(cursor ? { cursor: { id: cursor }, skip: 1 } : {}),
            });
            if (batch.length === 0) break;
            cursor = batch[batch.length - 1].id;
            const normalized = await this.normalizeShifts(
                companyId,
                0,
                target.key,
                batch.map((shift) => ({
                    // A copied week preserves the original owner and the historical shift as a
                    // custom snapshot; it is not reinterpreted through an editable template.
                    userId: shift.userId,
                    branchId: shift.branchId,
                    jobPositionId: shift.jobPositionId,
                    shiftTemplateId: null,
                    date: addDateKey(zonedDateKey(shift.startAt, shift.timezoneSnapshot), dayDelta),
                    startTime: localTimeKey(shift.startAt, shift.timezoneSnapshot),
                    endTime: localTimeKey(shift.endAt, shift.timezoneSnapshot),
                    breakMinutes: shift.breakMinutes,
                    paidBreak: shift.paidBreak,
                    notes: shift.notes,
                    status: shift.status,
                })),
                scopeBranchId,
                COPY_BATCH_SIZE,
            );
            normalized.forEach((shift, index) => {
                copiedShifts.push({
                    ...shift,
                    templateNameSnapshot: batch[index].templateNameSnapshot || batch[index].shiftTemplate?.name || null,
                    templateColorSnapshot: batch[index].templateColorSnapshot || batch[index].shiftTemplate?.color || null,
                });
            });
            if (batch.length < COPY_BATCH_SIZE) break;
        }

        const draft = await prisma.$transaction(async (tx) => {
            const draft = await tx.weeklySchedule.create({
                data: {
                    companyId, weekStart: target.date, version: (latest?.version || 0) + 1,
                    supersedesScheduleId: currentPublished?.id || null,
                    createdById: actorUserId,
                    notes: source.notes ? `Copia: ${source.notes}` : `Copia de agenda ${source.id}`,
                },
            });
            for (let index = 0; index < copiedShifts.length; index += SEED_CREATE_CHUNK) {
                await tx.scheduledShift.createMany({
                    data: copiedShifts.slice(index, index + SEED_CREATE_CHUNK).map((shift) => ({ ...shift, scheduleId: draft.id })),
                });
            }
            await AuditLogService.log({
                companyId, userId: actorUserId, entityType: 'WeeklySchedule', entityId: draft.id,
                action: 'CREATE', details: {
                    copiedFrom: sourceId,
                    targetWeekStart: target.key,
                    shiftCount: copiedShifts.length,
                    templateSnapshotsPreserved: copiedShifts.filter((shift) => shift.templateNameSnapshot).length,
                },
            }, tx);
            return draft;
        }, LARGE_TRANSACTION_OPTIONS);
        return { ...draft, shifts: [], shiftCount: copiedShifts.length };
    }

    /** Light publication view: metadata plus the minimal shift columns, effective user applied. */
    private static async loadPublicationView(id: number, companyId: number): Promise<PublicationView> {
        const schedule = await prisma.weeklySchedule.findFirst({
            where: { id, companyId },
            select: {
                id: true, companyId: true, status: true, revision: true, version: true,
                weekStart: true, supersedesScheduleId: true,
            },
        });
        if (!schedule) throw new HrScheduleError('Agenda semanal no encontrada', 404);
        const shifts = await prisma.scheduledShift.findMany({
            where: { companyId, scheduleId: id },
            select: {
                id: true, userId: true, branchId: true, shiftTemplateId: true,
                startAt: true, endAt: true, status: true, timezoneSnapshot: true,
                assignmentOverride: { select: { assignedUserId: true } },
            },
        });
        return {
            ...schedule,
            shifts: shifts.map((shift) => ({
                id: shift.id, userId: effectiveShiftUserId(shift), branchId: shift.branchId,
                shiftTemplateId: shift.shiftTemplateId,
                startAt: shift.startAt, endAt: shift.endAt, status: shift.status, timezoneSnapshot: shift.timezoneSnapshot,
            })),
        };
    }

    private static async assertNoPublishedConflicts(
        schedule: PublicationView,
        tx: Prisma.TransactionClient,
    ) {
        assertNoShiftOverlaps(schedule.shifts);
        const scheduled = schedule.shifts.filter((shift) => shift.status === 'SCHEDULED');
        if (scheduled.length === 0) throw new HrScheduleError('No se puede publicar una agenda sin turnos');
        let minStart = Infinity;
        let maxEnd = -Infinity;
        for (const shift of schedule.shifts) {
            minStart = Math.min(minStart, shift.startAt.getTime());
            maxEnd = Math.max(maxEnd, shift.endAt.getTime());
        }
        const userIds = Array.from(new Set(schedule.shifts.map((shift) => shift.userId)));
        const existing = await tx.scheduledShift.findMany({
            where: {
                companyId: schedule.companyId,
                OR: [
                    { userId: { in: userIds } },
                    { assignmentOverride: { is: { assignedUserId: { in: userIds } } } },
                ],
                status: 'SCHEDULED',
                schedule: { status: 'PUBLISHED' },
                ...(schedule.supersedesScheduleId ? { scheduleId: { not: schedule.supersedesScheduleId } } : {}),
                startAt: { lt: new Date(maxEnd) },
                endAt: { gt: new Date(minStart) },
            },
            select: {
                id: true, userId: true, startAt: true, endAt: true,
                assignmentOverride: { select: { assignedUserId: true } },
            },
        });
        const existingByUser = new Map<number, typeof existing>();
        for (const shift of existing) {
            const owner = effectiveShiftUserId(shift);
            const list = existingByUser.get(owner);
            if (list) list.push(shift);
            else existingByUser.set(owner, [shift]);
        }
        for (const proposed of scheduled) {
            if ((existingByUser.get(proposed.userId) ?? []).some((shift) => shift.startAt < proposed.endAt && shift.endAt > proposed.startAt)) {
                throw new HrScheduleError(`El usuario ${proposed.userId} ya tiene un turno publicado en ese intervalo`, 409);
            }
        }
    }

    private static async assertPublishableUsers(
        schedule: PublicationView,
        tx: Prisma.TransactionClient,
    ) {
        const scheduledShifts = schedule.shifts.filter((shift) => shift.status === 'SCHEDULED');
        const userIds = Array.from(new Set(scheduledShifts.map((shift) => shift.userId)));
        const users = await tx.user.findMany({
            where: {
                companyId: schedule.companyId,
                id: { in: userIds },
                status: 'ACTIVE',
                accountType: 'INTERNAL',
                employee: { is: { status: 'ACTIVE' } },
            },
            select: {
                id: true,
                branchId: true,
                allowedBranches: { select: { branchId: true } },
                employee: {
                    select: {
                        jobPositionId: true,
                        branchAssignments: {
                            where: {
                                effectiveFrom: { lte: new Date(schedule.weekStart.getTime() + 6 * 86400000) },
                                OR: [{ effectiveTo: null }, { effectiveTo: { gte: schedule.weekStart } }],
                            },
                            select: { branchId: true, effectiveFrom: true, effectiveTo: true },
                        },
                    },
                },
            },
        });
        if (users.length !== userIds.length) {
            throw new HrScheduleError(
                'La agenda contiene usuarios que ya no son internos activos con empleado activo',
                409,
            );
        }
        const usersById = new Map(users.map((user) => [user.id, user]));
        // Seeded drafts copy published rows with the effective assignee (approved swaps), so a
        // position-bound template must still match the employee who will actually work it.
        const templateIds = Array.from(new Set(scheduledShifts
            .map((shift) => shift.shiftTemplateId)
            .filter((id): id is number => typeof id === 'number')));
        const templatePositions = new Map<number, number | null>();
        if (templateIds.length > 0) {
            const templates = await tx.shiftTemplate.findMany({
                where: { companyId: schedule.companyId, id: { in: templateIds } },
                select: { id: true, jobPositionId: true },
            });
            for (const template of templates) templatePositions.set(template.id, template.jobPositionId);
        }
        for (const shift of scheduledShifts) {
            const user = usersById.get(shift.userId)!;
            const templatePositionId = shift.shiftTemplateId ? templatePositions.get(shift.shiftTemplateId) : null;
            if (templatePositionId && user.employee?.jobPositionId !== templatePositionId) {
                throw new HrScheduleError(
                    `La jornada del turno ${shift.id} no corresponde al puesto del empleado ${shift.userId}`,
                    409,
                );
            }
            if (user.branchId !== shift.branchId && !user.allowedBranches.some((entry) => entry.branchId === shift.branchId)) {
                throw new HrScheduleError(
                    `El usuario ${shift.userId} ya no esta autorizado para la sucursal ${shift.branchId}`,
                    409,
                );
            }
            const localDateKey = zonedDateKey(shift.startAt, shift.timezoneSnapshot);
            if (!employeeBranchAssignmentCovers(user.employee!.branchAssignments, shift.branchId, localDateKey)) {
                throw new HrScheduleError(
                    `El empleado ${shift.userId} ya no tiene una adscripción RH vigente para la sucursal ${shift.branchId} en ${localDateKey}`,
                    409,
                );
            }
        }
    }

    static async publish(id: number, companyId: number, expectedRevision: number, actorUserId: number, scopeBranchId?: number) {
        assertCompanyWideScheduleMutation(scopeBranchId);
        const schedule = await this.loadPublicationView(id, companyId);
        if (schedule.status !== 'DRAFT') throw new HrScheduleError('Sólo una agenda DRAFT puede publicarse', 409);
        if (schedule.revision !== expectedRevision) throw new HrScheduleError('La agenda fue modificada por otro usuario', 409);
        const weekKey = schedule.weekStart.toISOString().slice(0, 10);
        const publicationKey = `${companyId}:${weekKey}`;
        try {
            await serializableTransaction(async (tx) => {
                await this.assertPublishableUsers(schedule, tx);
                await this.assertNoPublishedConflicts(schedule, tx);
                if (schedule.supersedesScheduleId) {
                    const superseded = await tx.weeklySchedule.updateMany({
                        where: {
                            id: schedule.supersedesScheduleId, companyId, status: 'PUBLISHED', publicationKey,
                        },
                        data: { status: 'SUPERSEDED', publicationKey: null, supersededAt: new Date(), revision: { increment: 1 } },
                    });
                    if (superseded.count !== 1) throw new HrScheduleError('La versión publicada cambió; recargue la agenda', 409);
                    await cancelOpenSwapsForSchedule(
                        tx, schedule.supersedesScheduleId, companyId, actorUserId, 'SCHEDULE_SUPERSEDED',
                    );
                    await AuditLogService.log({
                        companyId, userId: actorUserId, entityType: 'WeeklySchedule', entityId: schedule.supersedesScheduleId,
                        action: 'UPDATE', details: { transition: 'SUPERSEDE', supersededById: id },
                    }, tx);
                } else {
                    const current = await tx.weeklySchedule.findFirst({ where: { companyId, weekStart: schedule.weekStart, status: 'PUBLISHED' }, select: { id: true } });
                    if (current) throw new HrScheduleError('Ya existe una versión publicada no contemplada por este borrador', 409);
                }
                const published = await tx.weeklySchedule.updateMany({
                    where: { id, companyId, status: 'DRAFT', revision: expectedRevision },
                    data: {
                        status: 'PUBLISHED', publicationKey, publishedAt: new Date(), publishedById: actorUserId,
                        revision: expectedRevision + 1,
                    },
                });
                if (published.count !== 1) throw new HrScheduleError('La agenda fue modificada por otro usuario', 409);
                await AuditLogService.log({
                    companyId, userId: actorUserId, entityType: 'WeeklySchedule', entityId: id,
                    action: 'UPDATE', details: { transition: 'PUBLISH', weekStart: weekKey, version: schedule.version },
                }, tx);
            }, publicationTransactionOptions(schedule.shifts.length));
        } catch (error) {
            if (isPrismaConflict(error, 'P2002')) {
                throw new HrScheduleError('Otra versión fue publicada concurrentemente', 409);
            }
            throw error;
        }
        // Metadata only: re-reading thousands of shifts with joins is not needed by any caller.
        const published = await prisma.weeklySchedule.findFirst({ where: { id, companyId } });
        return { ...published!, shifts: [], shiftCount: schedule.shifts.length };
    }

    static async cancel(id: number, companyId: number, expectedRevision: number, actorUserId: number, scopeBranchId?: number) {
        assertCompanyWideScheduleMutation(scopeBranchId);
        const schedule = await this.getById(id, companyId, scopeBranchId);
        if (schedule.status !== 'DRAFT' && schedule.status !== 'PUBLISHED') throw new HrScheduleError('La agenda ya no puede cancelarse', 409);
        const result = await prisma.$transaction(async (tx) => {
            const cancelled = await tx.weeklySchedule.updateMany({
                where: { id, companyId, status: schedule.status, revision: expectedRevision },
                data: { status: 'CANCELLED', publicationKey: null, cancelledAt: new Date(), revision: expectedRevision + 1 },
            });
            if (cancelled.count !== 1) throw new HrScheduleError('La agenda fue modificada por otro usuario', 409);
            await cancelOpenSwapsForSchedule(tx, id, companyId, actorUserId, 'SCHEDULE_CANCELLED');
            await AuditLogService.log({
                companyId, userId: actorUserId, entityType: 'WeeklySchedule', entityId: id,
                action: 'CANCEL', details: { priorStatus: schedule.status },
            }, tx);
            return cancelled;
        });
        return result;
    }

    static async acknowledge(scheduleId: number, companyId: number, userId: number) {
        await ensureSchedulableUser(companyId, userId);
        const schedule = await prisma.weeklySchedule.findFirst({
            where: {
                id: scheduleId, companyId, status: 'PUBLISHED',
                shifts: { some: {
                    status: 'SCHEDULED',
                    OR: [
                        { userId, assignmentOverride: { is: null } },
                        { assignmentOverride: { is: { assignedUserId: userId } } },
                    ],
                } },
            },
            select: { id: true },
        });
        if (!schedule) throw new HrScheduleError('No existe una agenda publicada asignada al usuario', 404);
        return prisma.scheduleAcknowledgement.upsert({
            where: { scheduleId_userId: { scheduleId, userId } },
            update: { acknowledgedAt: new Date() },
            create: { companyId, scheduleId, userId },
        });
    }

    static async getMySchedule(companyId: number, userId: number, weekStart: string) {
        await ensureSchedulableUser(companyId, userId);
        const week = parseWeekStart(weekStart);
        const schedule = await prisma.weeklySchedule.findFirst({
            where: { companyId, weekStart: week.date, status: 'PUBLISHED' },
            include: scheduleInclude,
        });
        if (!schedule) return null;
        const mapped = mapSchedule(schedule);
        const effective = mapped.shifts.filter((shift) => shift.userId === userId && shift.status === 'SCHEDULED');
        return {
            id: schedule.id, weekStart: schedule.weekStart, version: schedule.version,
            revision: schedule.revision, status: schedule.status,
            publishedAt: schedule.publishedAt,
            acknowledgedAt: schedule.acknowledgements.find((entry) => entry.userId === userId)?.acknowledgedAt || null,
            shifts: effective.sort((left, right) => left.startAt.getTime() - right.startAt.getTime()),
        };
    }

    static async getTeamSchedule(
        companyId: number,
        viewerUserId: number,
        weekStart: string,
        scopeBranchId?: number,
    ) {
        await ensureSchedulableUser(companyId, viewerUserId);
        const week = parseWeekStart(weekStart);
        const schedule = await prisma.weeklySchedule.findFirst({
            where: { companyId, weekStart: week.date, status: 'PUBLISHED' },
            include: {
                ...scheduleInclude,
                shifts: {
                    ...scheduleInclude.shifts,
                    where: {
                        status: 'SCHEDULED',
                        ...(scopeBranchId ? { branchId: scopeBranchId } : {}),
                    },
                },
            },
        });
        if (!schedule) return null;

        const mapped = mapSchedule(schedule);
        const shifts = mapped.shifts
            .filter((shift) =>
                shift.status === 'SCHEDULED' &&
                (!scopeBranchId || shift.branchId === scopeBranchId)
            )
            .sort((left, right) => left.startAt.getTime() - right.startAt.getTime());
        const viewerHasShift = shifts.some((shift) => shift.userId === viewerUserId);

        return {
            id: schedule.id,
            weekStart: schedule.weekStart,
            version: schedule.version,
            revision: schedule.revision,
            status: schedule.status,
            publishedAt: schedule.publishedAt,
            viewerUserId,
            viewerHasShift,
            acknowledgedAt: schedule.acknowledgements.find((entry) => entry.userId === viewerUserId)?.acknowledgedAt || null,
            shifts,
        };
    }
}

export class ShiftSwapService {
    static async list(companyId: number, filters: { status?: string; userId?: number } = {}, scopeBranchId?: number) {
        if (filters.status && !SWAP_STATUSES.includes(filters.status as typeof SWAP_STATUSES[number])) throw new HrScheduleError('Estado de intercambio inválido');
        return prisma.shiftSwapRequest.findMany({
            where: {
                companyId,
                ...(filters.status ? { status: filters.status as typeof SWAP_STATUSES[number] } : {}),
                ...(filters.userId ? { OR: [{ requestedById: filters.userId }, { targetUserId: filters.userId }] } : {}),
                ...(scopeBranchId ? { requesterShift: { branchId: scopeBranchId } } : {}),
            },
            include: {
                requesterShift: { include: { branch: { select: { id: true, name: true } } } },
                offeredShift: true,
                requestedBy: { select: { id: true, name: true } },
                targetUser: { select: { id: true, name: true } },
                decidedBy: { select: { id: true, name: true } },
            },
            orderBy: { createdAt: 'desc' },
        });
    }

    static async create(companyId: number, input: {
        requesterShiftId?: number; targetUserId?: number; offeredShiftId?: number | null; reason?: string | null;
    }, requestedById: number) {
        await ensureSchedulableUser(companyId, requestedById);
        const requesterShiftId = positiveInt(input.requesterShiftId, 'requesterShiftId');
        const targetUserId = positiveInt(input.targetUserId, 'targetUserId');
        if (targetUserId === requestedById) throw new HrScheduleError('El usuario destino debe ser diferente');
        const shift = await prisma.scheduledShift.findFirst({
            where: {
                id: requesterShiftId, companyId, userId: requestedById, status: 'SCHEDULED',
                assignmentOverride: { is: null }, schedule: { status: 'PUBLISHED' },
            },
            include: { schedule: { select: { id: true } } },
        });
        if (!shift) throw new HrScheduleError('Turno publicado del solicitante no encontrado', 404);
        if (shift.startAt <= new Date()) throw new HrScheduleError('No se puede intercambiar un turno iniciado o pasado', 409);
        const target = await prisma.user.findFirst({
            where: {
                id: targetUserId, companyId, status: 'ACTIVE',
                accountType: 'INTERNAL', employee: { is: { status: 'ACTIVE' } },
                OR: [{ branchId: shift.branchId }, { allowedBranches: { some: { branchId: shift.branchId } } }],
            },
            select: { id: true },
        });
        if (!target) throw new HrScheduleError('Usuario destino no elegible para la sucursal', 404);
        await ensureEmployeeBranchAssignment(
            companyId, targetUserId, shift.branchId, shift.startAt, shift.timezoneSnapshot,
        );
        const offeredShiftId = optionalId(input.offeredShiftId, 'offeredShiftId') || null;
        if (offeredShiftId) {
            const offered = await prisma.scheduledShift.findFirst({
                where: {
                    id: offeredShiftId, companyId, userId: targetUserId, status: 'SCHEDULED',
                    scheduleId: shift.scheduleId, assignmentOverride: { is: null },
                },
                select: { id: true, branchId: true, startAt: true, timezoneSnapshot: true },
            });
            if (!offered) throw new HrScheduleError('Turno ofrecido no pertenece al usuario destino o a la misma agenda', 404);
            if (offered.branchId !== shift.branchId) {
                throw new HrScheduleError('Los turnos de un intercambio deben pertenecer a la misma sucursal', 409);
            }
            await ensureEmployeeBranchAssignment(
                companyId, requestedById, offered.branchId, offered.startAt, offered.timezoneSnapshot,
            );
        }
        return prisma.$transaction(async (tx) => {
            const request = await tx.shiftSwapRequest.create({
                data: {
                    companyId, scheduleId: shift.schedule.id, requesterShiftId, offeredShiftId,
                    requestedById, targetUserId, reason: optionalText(input.reason, 'reason'),
                    openRequesterKey: `${companyId}:${requesterShiftId}`,
                    openOfferedKey: offeredShiftId ? `${companyId}:${offeredShiftId}` : null,
                },
            });
            await tx.shiftSwapReservation.createMany({
                data: [requesterShiftId, ...(offeredShiftId ? [offeredShiftId] : [])].map((scheduledShiftId) => ({
                    companyId, swapRequestId: request.id, scheduledShiftId,
                })),
            });
            await AuditLogService.log({
                companyId, userId: requestedById, entityType: 'ShiftSwapRequest', entityId: request.id,
                action: 'CREATE', details: { requesterShiftId, offeredShiftId, targetUserId },
            }, tx);
            return request;
        });
    }

    static async respond(id: number, companyId: number, targetUserId: number, decision: 'ACCEPT' | 'REJECT') {
        if (decision !== 'ACCEPT' && decision !== 'REJECT') throw new HrScheduleError('Decisión inválida');
        return prisma.$transaction(async (tx) => {
            await ensureSchedulableUser(companyId, targetUserId, tx);
            const updated = await tx.shiftSwapRequest.updateMany({
                where: { id, companyId, targetUserId, status: 'PENDING' },
                data: {
                    status: decision === 'ACCEPT' ? 'ACCEPTED' : 'REJECTED',
                    targetRespondedAt: new Date(),
                    ...(decision === 'REJECT' ? { openRequesterKey: null, openOfferedKey: null } : {}),
                },
            });
            if (updated.count !== 1) throw new HrScheduleError('Solicitud no encontrada o ya respondida', 409);
            if (decision === 'REJECT') await tx.shiftSwapReservation.deleteMany({ where: { swapRequestId: id, companyId } });
            await AuditLogService.log({
                companyId, userId: targetUserId, entityType: 'ShiftSwapRequest', entityId: id,
                action: 'UPDATE', details: { transition: decision },
            }, tx);
            return tx.shiftSwapRequest.findUnique({ where: { id } });
        });
    }

    private static async assertApprovalConflicts(tx: Prisma.TransactionClient, request: {
        requesterShiftId: number; offeredShiftId: number | null; requestedById: number; targetUserId: number;
        requesterShift: { startAt: Date; endAt: Date }; offeredShift: { startAt: Date; endAt: Date } | null;
    }, companyId: number) {
        const excludeIds = [request.requesterShiftId, ...(request.offeredShiftId ? [request.offeredShiftId] : [])];
        const targetConflict = await tx.scheduledShift.findFirst({
            where: {
                companyId, status: 'SCHEDULED', id: { notIn: excludeIds },
                schedule: { status: 'PUBLISHED' },
                OR: [
                    { userId: request.targetUserId, assignmentOverride: { is: null } },
                    { assignmentOverride: { is: { assignedUserId: request.targetUserId } } },
                ],
                startAt: { lt: request.requesterShift.endAt }, endAt: { gt: request.requesterShift.startAt },
            }, select: { id: true },
        });
        if (targetConflict) throw new HrScheduleError('El usuario destino tiene un turno solapado', 409);
        if (request.offeredShift) {
            const requesterConflict = await tx.scheduledShift.findFirst({
                where: {
                    companyId, status: 'SCHEDULED', id: { notIn: excludeIds },
                    schedule: { status: 'PUBLISHED' },
                    OR: [
                        { userId: request.requestedById, assignmentOverride: { is: null } },
                        { assignmentOverride: { is: { assignedUserId: request.requestedById } } },
                    ],
                    startAt: { lt: request.offeredShift.endAt }, endAt: { gt: request.offeredShift.startAt },
                }, select: { id: true },
            });
            if (requesterConflict) throw new HrScheduleError('El solicitante tiene un turno solapado con el turno ofrecido', 409);
        }
    }

    static async approve(id: number, companyId: number, actorUserId: number, notes?: string, scopeBranchId?: number) {
        return serializableTransaction(async (tx) => {
            const request = await tx.shiftSwapRequest.findFirst({
                where: {
                    id, companyId, status: 'ACCEPTED',
                    schedule: { status: 'PUBLISHED' },
                    ...(scopeBranchId ? {
                        requesterShift: { branchId: scopeBranchId },
                        OR: [{ offeredShiftId: null }, { offeredShift: { branchId: scopeBranchId } }],
                    } : {}),
                },
                include: { requesterShift: true, offeredShift: true },
            });
            if (!request) throw new HrScheduleError('Solicitud aceptada y vigente no encontrada', 404);
            const now = new Date();
            if (
                request.requesterShift.scheduleId !== request.scheduleId ||
                request.requesterShift.status !== 'SCHEDULED' ||
                request.requesterShift.startAt <= now ||
                (request.offeredShift && (
                    request.offeredShift.scheduleId !== request.scheduleId ||
                    request.offeredShift.status !== 'SCHEDULED' ||
                    request.offeredShift.startAt <= now
                ))
            ) {
                throw new HrScheduleError('Los turnos del intercambio ya no están vigentes', 409);
            }
            if (request.offeredShift && request.offeredShift.branchId !== request.requesterShift.branchId) {
                throw new HrScheduleError('Los turnos de un intercambio deben pertenecer a la misma sucursal', 409);
            }
            const expectedShiftIds = [request.requesterShiftId, ...(request.offeredShiftId ? [request.offeredShiftId] : [])];
            const reservationCount = await tx.shiftSwapReservation.count({
                where: { companyId, swapRequestId: id, scheduledShiftId: { in: expectedShiftIds } },
            });
            if (reservationCount !== expectedShiftIds.length) {
                throw new HrScheduleError('Las reservas del intercambio ya no están vigentes', 409);
            }
            const eligibleUsers = await tx.user.count({
                where: {
                    companyId, id: { in: [request.requestedById, request.targetUserId] }, status: 'ACTIVE',
                    accountType: 'INTERNAL', employee: { is: { status: 'ACTIVE' } },
                    OR: [
                        { branchId: request.requesterShift.branchId },
                        { allowedBranches: { some: { branchId: request.requesterShift.branchId } } },
                    ],
                },
            });
            if (eligibleUsers !== 2) {
                throw new HrScheduleError('Uno de los usuarios ya no está activo o habilitado para la sucursal', 409);
            }
            await ensureEmployeeBranchAssignment(
                companyId,
                request.targetUserId,
                request.requesterShift.branchId,
                request.requesterShift.startAt,
                request.requesterShift.timezoneSnapshot,
                tx,
            );
            if (request.offeredShift) {
                await ensureEmployeeBranchAssignment(
                    companyId,
                    request.requestedById,
                    request.offeredShift.branchId,
                    request.offeredShift.startAt,
                    request.offeredShift.timezoneSnapshot,
                    tx,
                );
            }
            await this.assertApprovalConflicts(tx, request, companyId);
            const approved = await tx.shiftSwapRequest.updateMany({
                where: { id, companyId, status: 'ACCEPTED' },
                data: {
                    status: 'APPROVED', decidedById: actorUserId, decidedAt: new Date(),
                    decisionNotes: optionalText(notes, 'decisionNotes'),
                    openRequesterKey: null, openOfferedKey: null,
                },
            });
            if (approved.count !== 1) throw new HrScheduleError('La solicitud cambió concurrentemente', 409);
            await tx.shiftAssignmentOverride.createMany({
                data: [
                    {
                        companyId, scheduledShiftId: request.requesterShiftId,
                        assignedUserId: request.targetUserId, swapRequestId: id, assignedById: actorUserId,
                    },
                    ...(request.offeredShiftId ? [{
                        companyId, scheduledShiftId: request.offeredShiftId,
                        assignedUserId: request.requestedById, swapRequestId: id, assignedById: actorUserId,
                    }] : []),
                ],
            });
            await tx.shiftSwapReservation.deleteMany({ where: { swapRequestId: id, companyId } });
            await AuditLogService.log({
                companyId, userId: actorUserId, entityType: 'ShiftSwapRequest', entityId: id,
                action: 'UPDATE', details: { transition: 'APPROVE' },
            }, tx);
            return tx.shiftSwapRequest.findUnique({ where: { id } });
        });
    }

    static async cancel(id: number, companyId: number, actorUserId: number, mayManage: boolean) {
        const request = await prisma.shiftSwapRequest.findFirst({ where: { id, companyId }, select: { id: true, requestedById: true, status: true } });
        if (!request) throw new HrScheduleError('Solicitud no encontrada', 404);
        if (!mayManage && request.requestedById !== actorUserId) throw new HrScheduleError('No autorizado para cancelar esta solicitud', 403);
        if (request.status !== 'PENDING' && request.status !== 'ACCEPTED') throw new HrScheduleError('La solicitud ya no puede cancelarse', 409);
        return prisma.$transaction(async (tx) => {
            const cancelled = await tx.shiftSwapRequest.updateMany({
                where: {
                    id, companyId, status: { in: ['PENDING', 'ACCEPTED'] },
                    ...(!mayManage ? { requestedById: actorUserId } : {}),
                },
                data: {
                    status: 'CANCELLED', decidedById: mayManage ? actorUserId : null,
                    decidedAt: new Date(), openRequesterKey: null, openOfferedKey: null,
                },
            });
            if (cancelled.count !== 1) throw new HrScheduleError('La solicitud cambió concurrentemente', 409);
            await tx.shiftSwapReservation.deleteMany({ where: { swapRequestId: id, companyId } });
            await AuditLogService.log({
                companyId, userId: actorUserId, entityType: 'ShiftSwapRequest', entityId: id,
                action: 'CANCEL', details: { managed: mayManage, priorStatus: request.status },
            }, tx);
            return tx.shiftSwapRequest.findUnique({ where: { id } });
        });
    }
}

export class HolidayService {
    static async listCalendars(companyId: number, scopeBranchId?: number) {
        return prisma.holidayCalendar.findMany({
            where: { companyId },
            include: {
                holidays: {
                    ...(scopeBranchId ? { where: { OR: [{ branchId: null }, { branchId: scopeBranchId }] } } : {}),
                    orderBy: { date: 'asc' },
                },
            },
            orderBy: { name: 'asc' },
        });
    }

    static async listHolidays(companyId: number, filters: {
        calendarId?: number; branchId?: number; dateFrom?: string; dateTo?: string; weekStart?: string;
    } = {}, scopeBranchId?: number) {
        const where: Prisma.HolidayWhereInput = { companyId };
        if (filters.calendarId) where.calendarId = filters.calendarId;
        const branchId = scopeBranchId || filters.branchId;
        if (scopeBranchId) where.OR = [{ branchId: null }, { branchId: scopeBranchId }];
        else if (branchId) where.OR = [{ branchId: null }, { branchId }];
        const week = filters.weekStart ? parseWeekStart(filters.weekStart).key : undefined;
        const dateFrom = week || filters.dateFrom;
        const dateTo = week ? addDateKey(week, 6) : filters.dateTo;
        if (dateFrom || dateTo) {
            where.date = {
                ...(dateFrom ? { gte: parseDateKey(dateFrom, 'dateFrom').date } : {}),
                ...(dateTo ? { lte: parseDateKey(dateTo, 'dateTo').date } : {}),
            };
        }
        return prisma.holiday.findMany({
            where,
            include: {
                calendar: { select: { id: true, name: true, timezone: true, active: true } },
                branch: { select: { id: true, name: true, code: true } },
            },
            orderBy: [{ date: 'asc' }, { name: 'asc' }],
        });
    }

    static async createCalendar(companyId: number, input: { name?: string; timezone?: string; active?: boolean }, actorUserId: number, scopeBranchId?: number) {
        if (scopeBranchId) throw new HrScheduleError('Se requiere alcance de empresa para administrar calendarios', 403);
        const name = requiredText(input.name, 'name', 100);
        const timezone = input.timezone?.trim() || 'America/Managua';
        if (!isValidTimeZone(timezone)) throw new HrScheduleError('Zona horaria inválida');
        return prisma.$transaction(async (tx) => {
            const calendar = await tx.holidayCalendar.create({ data: { companyId, name, timezone, active: input.active ?? true } });
            await AuditLogService.log({
                companyId, userId: actorUserId, entityType: 'HolidayCalendar', entityId: calendar.id,
                action: 'CREATE', details: { name, timezone },
            }, tx);
            return calendar;
        });
    }

    static async updateCalendar(id: number, companyId: number, input: { name?: string; timezone?: string; active?: boolean }, actorUserId: number, scopeBranchId?: number) {
        if (scopeBranchId) throw new HrScheduleError('Se requiere alcance de empresa para administrar calendarios', 403);
        const existing = await prisma.holidayCalendar.findFirst({ where: { id, companyId } });
        if (!existing) throw new HrScheduleError('Calendario no encontrado', 404);
        const timezone = input.timezone?.trim() || existing.timezone;
        if (!isValidTimeZone(timezone)) throw new HrScheduleError('Zona horaria inválida');
        return prisma.$transaction(async (tx) => {
            const calendar = await tx.holidayCalendar.update({
                where: { id }, data: {
                    ...(input.name !== undefined ? { name: requiredText(input.name, 'name', 100) } : {}),
                    timezone, ...(input.active !== undefined ? { active: input.active } : {}),
                },
            });
            await AuditLogService.log({
                companyId, userId: actorUserId, entityType: 'HolidayCalendar', entityId: id,
                action: 'UPDATE', details: { fields: Object.keys(input) },
            }, tx);
            return calendar;
        });
    }

    static async createHoliday(calendarId: number, companyId: number, input: {
        name?: string; date?: string; branchId?: number | null; paid?: boolean; payMultiplier?: number; notes?: string | null;
    }, actorUserId: number, scopeBranchId?: number) {
        const calendar = await prisma.holidayCalendar.findFirst({ where: { id: calendarId, companyId, active: true } });
        if (!calendar) throw new HrScheduleError('Calendario activo no encontrado', 404);
        let branchId = optionalId(input.branchId, 'branchId') || null;
        if (scopeBranchId) branchId = scopeBranchId;
        if (branchId && !await prisma.branch.findFirst({ where: { id: branchId, companyId }, select: { id: true } })) {
            throw new HrScheduleError('Sucursal no encontrada en la empresa', 404);
        }
        const date = parseDateKey(input.date, 'date');
        const multiplier = input.payMultiplier === undefined ? 1 : Number(input.payMultiplier);
        if (!Number.isFinite(multiplier) || multiplier <= 0 || multiplier > 99.99) throw new HrScheduleError('Multiplicador de pago inválido');
        return prisma.$transaction(async (tx) => {
            const holiday = await tx.holiday.create({
                data: {
                    companyId, calendarId, branchId, scopeKey: branchId ? `BRANCH:${branchId}` : 'ALL',
                    name: requiredText(input.name, 'name', 100), date: date.date,
                    paid: input.paid ?? true, payMultiplier: new Prisma.Decimal(multiplier),
                    notes: optionalText(input.notes, 'notes'),
                },
            });
            await AuditLogService.log({
                companyId, userId: actorUserId, entityType: 'Holiday', entityId: holiday.id,
                action: 'CREATE', details: { date: date.key, branchId },
            }, tx);
            return holiday;
        });
    }

    static async updateHoliday(id: number, companyId: number, input: {
        name?: string; paid?: boolean; payMultiplier?: number; notes?: string | null; active?: boolean;
    }, actorUserId: number, scopeBranchId?: number) {
        const existing = await prisma.holiday.findFirst({ where: { id, companyId, ...(scopeBranchId ? { branchId: scopeBranchId } : {}) } });
        if (!existing) throw new HrScheduleError('Feriado no encontrado', 404);
        const multiplier = input.payMultiplier === undefined ? Number(existing.payMultiplier) : Number(input.payMultiplier);
        if (!Number.isFinite(multiplier) || multiplier <= 0 || multiplier > 99.99) throw new HrScheduleError('Multiplicador de pago inválido');
        return prisma.$transaction(async (tx) => {
            const holiday = await tx.holiday.update({
                where: { id }, data: {
                    ...(input.name !== undefined ? { name: requiredText(input.name, 'name', 100) } : {}),
                    ...(input.paid !== undefined ? { paid: input.paid } : {}),
                    payMultiplier: new Prisma.Decimal(multiplier),
                    ...(input.notes !== undefined ? { notes: optionalText(input.notes, 'notes') } : {}),
                    ...(input.active !== undefined ? { active: input.active } : {}),
                },
            });
            await AuditLogService.log({
                companyId, userId: actorUserId, entityType: 'Holiday', entityId: id,
                action: 'UPDATE', details: { fields: Object.keys(input) },
            }, tx);
            return holiday;
        });
    }
}
