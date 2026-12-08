import api from '../../services/api';
import type { HrScheduleLookups } from '../../types/hr';
import type {
    HrHoliday,
    HrScheduleCollection,
    HrScheduleConflict,
    HrScheduleCopyPayload,
    HrScheduleCreatePayload,
    HrScheduleEnvelope,
    HrScheduleFilters,
    HrSchedulePublishPayload,
    HrScheduleRoster,
    HrScheduleRosterFilters,
    HrScheduleShiftMutationPayload,
    HrScheduleShiftMutationResult,
    HrScheduleUserPage,
    HrScheduleUserSearchFilters,
    HrScheduleUpdatePayload,
    HrShiftTemplate,
    HrShiftTemplateCreatePayload,
    HrShiftTemplateUpdatePayload,
    HrWeeklySchedule,
} from '../../types/hr-schedule';

const HR_BASE = '/v1/hr';

function unwrap<T>(payload: HrScheduleEnvelope<T> | T): T {
    if (payload && typeof payload === 'object' && 'data' in payload) {
        return (payload as HrScheduleEnvelope<T>).data;
    }
    return payload as T;
}

function asArray<T>(value: unknown): T[] {
    return Array.isArray(value) ? value as T[] : [];
}

function contractError(resource: string): Error {
    return new Error(`La API no devolvió ${resource} con el formato esperado`);
}

function responseFromCache(response: unknown): boolean {
    return Boolean(response && typeof response === 'object' && '_fromCache' in response && (response as { _fromCache?: unknown })._fromCache);
}

function requiredArray(value: unknown, resource: string): unknown[] {
    if (!Array.isArray(value)) throw contractError(resource);
    return value;
}

function localDateTime(value: string, timeZone: string): { date: string; time: string } {
    const parts = new Intl.DateTimeFormat('en-US', {
        timeZone,
        year: 'numeric', month: '2-digit', day: '2-digit',
        hour: '2-digit', minute: '2-digit', hourCycle: 'h23',
    }).formatToParts(new Date(value));
    const part = (type: Intl.DateTimeFormatPartTypes) => parts.find((item) => item.type === type)?.value ?? '';
    return { date: `${part('year')}-${part('month')}-${part('day')}`, time: `${part('hour')}:${part('minute')}` };
}

function normalizeShift(value: unknown): HrWeeklySchedule['shifts'][number] {
    if (!value || typeof value !== 'object') throw contractError('un turno');
    const raw = value as Record<string, unknown>;
    if (!Number.isInteger(raw.id) || !Number.isInteger(raw.userId) || !Number.isInteger(raw.branchId)) {
        throw contractError('un turno');
    }
    const timeZone = typeof raw.timezoneSnapshot === 'string' ? raw.timezoneSnapshot : 'America/Managua';
    const startAt = typeof raw.startAt === 'string' ? raw.startAt : undefined;
    const endAt = typeof raw.endAt === 'string' ? raw.endAt : undefined;
    const start = startAt ? localDateTime(startAt, timeZone) : { date: String(raw.date ?? ''), time: String(raw.startTime ?? '').slice(0, 5) };
    const end = endAt ? localDateTime(endAt, timeZone) : { date: start.date, time: String(raw.endTime ?? '').slice(0, 5) };
    return {
        ...(raw as unknown as HrWeeklySchedule['shifts'][number]),
        date: start.date,
        startTime: start.time,
        endTime: end.time,
        startAt,
        endAt,
        timezoneSnapshot: timeZone,
        crossesMidnight: end.date > start.date,
    };
}

function normalizeScheduleRecord(value: unknown): HrWeeklySchedule {
    if (!value || typeof value !== 'object') throw contractError('un horario');
    const raw = value as Record<string, unknown>;
    const weekStart = typeof raw.weekStart === 'string' ? raw.weekStart.slice(0, 10) : '';
    const status = raw.status;
    const revision = Number(raw.revision);
    const version = Number(raw.version ?? 1);
    if (
        !Number.isInteger(raw.id) || !/^\d{4}-\d{2}-\d{2}$/.test(weekStart) ||
        !['DRAFT', 'PUBLISHED', 'SUPERSEDED', 'CANCELLED'].includes(String(status)) ||
        !Number.isInteger(revision) || revision < 0 || !Number.isInteger(version) || version < 1
    ) {
        throw contractError('un horario');
    }
    const shifts = requiredArray(raw.shifts, 'los turnos del horario').map(normalizeShift);
    return {
        ...(raw as unknown as HrWeeklySchedule),
        weekStart,
        status: status as HrWeeklySchedule['status'],
        version,
        revision,
        shifts,
        acknowledgedAt: typeof raw.acknowledgedAt === 'string' ? raw.acknowledgedAt : null,
    };
}

function normalizeCollection(value: unknown): HrScheduleCollection {
    if (value === null || value === undefined) return { schedules: [], conflicts: [], holidays: [] };
    if (Array.isArray(value)) return { schedules: value.map(normalizeScheduleRecord), conflicts: [], holidays: [] };
    if (!value || typeof value !== 'object') throw contractError('la colección de horarios');
    const raw = value as Record<string, unknown>;
    if ('id' in raw && 'weekStart' in raw) {
        return { schedules: [normalizeScheduleRecord(raw)], conflicts: [], holidays: [] };
    }
    const scheduleValue = raw.schedules ?? raw.items;
    if (!Array.isArray(scheduleValue)) throw contractError('la colección de horarios');
    if (raw.conflicts !== undefined && !Array.isArray(raw.conflicts)) throw contractError('los conflictos del horario');
    if (raw.holidays !== undefined && !Array.isArray(raw.holidays)) throw contractError('los feriados del horario');
    return {
        schedules: scheduleValue.map(normalizeScheduleRecord),
        conflicts: asArray<HrScheduleConflict>(raw.conflicts),
        holidays: asArray<HrHoliday>(raw.holidays).map((holiday) => ({ ...holiday, date: holiday.date.slice(0, 10) })),
    };
}

function normalizeSchedule(value: unknown): HrWeeklySchedule {
    const raw = value && typeof value === 'object' ? value as Record<string, unknown> : {};
    const schedule = (raw.schedule ?? raw) as HrWeeklySchedule;
    if (!schedule || typeof schedule.id !== 'number') throw new Error('La API no devolvió un horario válido');
    return normalizeScheduleRecord(schedule);
}

export function scheduleParams(filters: HrScheduleFilters): Record<string, string | number> {
    return {
        weekStart: filters.weekStart,
        ...(filters.branchId ? { branchId: filters.branchId } : {}),
        ...(filters.userId ? { userId: filters.userId } : {}),
        ...(filters.jobPositionId ? { jobPositionId: filters.jobPositionId } : {}),
    };
}

export function rosterParams(filters: HrScheduleRosterFilters): Record<string, string | number> {
    const q = filters.q?.trim();
    return {
        weekStart: filters.weekStart,
        ...(filters.branchId ? { branchId: filters.branchId } : {}),
        ...(filters.jobPositionId ? { jobPositionId: filters.jobPositionId } : {}),
        ...(q ? { q } : {}),
        ...(filters.page ? { page: filters.page } : {}),
        ...(filters.pageSize ? { pageSize: filters.pageSize } : {}),
    };
}

function normalizeRoster(value: unknown): HrScheduleRoster {
    if (!value || typeof value !== 'object') throw contractError('el roster de horarios');
    const raw = value as Record<string, unknown>;
    const total = Number(raw.total);
    const page = Number(raw.page);
    const pageSize = Number(raw.pageSize);
    if (!Number.isInteger(total) || !Number.isInteger(page) || !Number.isInteger(pageSize)) {
        throw contractError('el roster de horarios');
    }
    const dayCounts = raw.dayCounts && typeof raw.dayCounts === 'object' ? raw.dayCounts as Record<string, number> : {};
    return {
        users: requiredArray(raw.users, 'los colaboradores del roster') as HrScheduleRoster['users'],
        total,
        page,
        pageSize,
        primaryScheduleId: Number.isInteger(raw.primaryScheduleId) ? raw.primaryScheduleId as number : null,
        schedules: requiredArray(raw.schedules, 'los horarios del roster').map(normalizeScheduleRecord),
        dayCounts,
        hasAnyShifts: raw.hasAnyShifts === true,
        ...(Array.isArray(raw.legend) ? { legend: raw.legend as HrScheduleRoster['legend'] } : {}),
        conflicts: asArray<HrScheduleConflict>(raw.conflicts),
    };
}

function normalizeShiftMutation(value: unknown): HrScheduleShiftMutationResult {
    if (!value || typeof value !== 'object') throw contractError('el resultado del turno');
    const raw = value as Record<string, unknown>;
    if (!Number.isInteger(raw.scheduleId) || !Number.isInteger(raw.revision)) throw contractError('el resultado del turno');
    return {
        scheduleId: raw.scheduleId as number,
        revision: raw.revision as number,
        ...(raw.shift ? { shift: normalizeShift(raw.shift) } : {}),
        ...(Number.isInteger(raw.shiftId) ? { shiftId: raw.shiftId as number } : {}),
    };
}

export const scheduleClient = {
    /** Paged roster for the planner: employees of the page and only their shifts. */
    async getScheduleRoster(filters: HrScheduleRosterFilters): Promise<HrScheduleRoster> {
        const response = await api.get(`${HR_BASE}/schedules/roster`, { params: rosterParams(filters) });
        return { ...normalizeRoster(unwrap(response.data)), fromCache: responseFromCache(response) };
    },

    async addScheduleShift(scheduleId: number, payload: HrScheduleShiftMutationPayload): Promise<HrScheduleShiftMutationResult> {
        const response = await api.post(`${HR_BASE}/schedules/${scheduleId}/shifts/add`, payload);
        return normalizeShiftMutation(unwrap(response.data));
    },

    async updateScheduleShift(scheduleId: number, shiftId: number, payload: HrScheduleShiftMutationPayload): Promise<HrScheduleShiftMutationResult> {
        const response = await api.put(`${HR_BASE}/schedules/${scheduleId}/shifts/${shiftId}`, payload);
        return normalizeShiftMutation(unwrap(response.data));
    },

    async deleteScheduleShift(scheduleId: number, shiftId: number, expectedRevision: number): Promise<HrScheduleShiftMutationResult> {
        const response = await api.delete(`${HR_BASE}/schedules/${scheduleId}/shifts/${shiftId}`, { params: { expectedRevision } });
        return normalizeShiftMutation(unwrap(response.data));
    },

    async getSchedules(filters: HrScheduleFilters): Promise<HrScheduleCollection> {
        const response = await api.get(`${HR_BASE}/schedules`, { params: scheduleParams(filters) });
        return { ...normalizeCollection(unwrap(response.data)), fromCache: responseFromCache(response) };
    },

    async createSchedule(payload: HrScheduleCreatePayload): Promise<HrWeeklySchedule> {
        const response = await api.post(`${HR_BASE}/schedules`, payload);
        return normalizeSchedule(unwrap(response.data));
    },

    async updateSchedule(id: number, payload: HrScheduleUpdatePayload): Promise<HrWeeklySchedule> {
        const response = await api.put(`${HR_BASE}/schedules/${id}`, payload);
        return normalizeSchedule(unwrap(response.data));
    },

    async copySchedule(id: number, payload: HrScheduleCopyPayload): Promise<HrWeeklySchedule> {
        const response = await api.post(`${HR_BASE}/schedules/${id}/copy`, payload);
        return normalizeSchedule(unwrap(response.data));
    },

    async publishSchedule(id: number, payload: HrSchedulePublishPayload): Promise<HrWeeklySchedule> {
        const response = await api.post(`${HR_BASE}/schedules/${id}/publish`, payload);
        return normalizeSchedule(unwrap(response.data));
    },

    async cancelSchedule(id: number, payload: HrSchedulePublishPayload): Promise<void> {
        await api.post(`${HR_BASE}/schedules/${id}/cancel`, payload);
    },

    async acknowledgeSchedule(id: number): Promise<void> {
        await api.post(`${HR_BASE}/schedules/${id}/acknowledge`);
    },

    async getMySchedule(weekStart: string): Promise<HrScheduleCollection> {
        const response = await api.get(`${HR_BASE}/me/schedule`, { params: { weekStart } });
        return { ...normalizeCollection(unwrap(response.data)), fromCache: responseFromCache(response) };
    },

    async getTeamSchedule(weekStart: string): Promise<HrScheduleCollection> {
        const response = await api.get(`${HR_BASE}/team/schedule`, { params: { weekStart } });
        return { ...normalizeCollection(unwrap(response.data)), fromCache: responseFromCache(response) };
    },

    /** `includeUsers: false` skips the (potentially huge) user list; branches/positions only. */
    async getScheduleLookups(weekStart: string, options: { includeUsers?: boolean } = {}): Promise<HrScheduleLookups> {
        const response = await api.get(`${HR_BASE}/schedules/lookups`, {
            params: { weekStart, ...(options.includeUsers === false ? { includeUsers: false } : {}) },
        });
        const value = unwrap<unknown>(response.data);
        if (!value || typeof value !== 'object') throw contractError('los catálogos de horarios');
        const raw = value as Record<string, unknown>;
        return {
            positions: requiredArray(raw.positions, 'los puestos') as HrScheduleLookups['positions'],
            branches: requiredArray(raw.branches, 'las sucursales') as HrScheduleLookups['branches'],
            users: requiredArray(raw.users, 'los trabajadores') as HrScheduleLookups['users'],
        };
    },

    /** Server-side search of schedulable employees for the shift form (opt-in page/pageSize). */
    async searchScheduleUsers(filters: HrScheduleUserSearchFilters): Promise<HrScheduleUserPage> {
        const q = filters.q?.trim();
        const response = await api.get(`${HR_BASE}/schedules/lookups/users`, {
            params: {
                weekStart: filters.weekStart,
                ...(q ? { q } : {}),
                ...(filters.branchId ? { branchId: filters.branchId } : {}),
                ...(filters.jobPositionId ? { jobPositionId: filters.jobPositionId } : {}),
                ...(filters.page ? { page: filters.page } : {}),
                ...(filters.pageSize ? { pageSize: filters.pageSize } : {}),
            },
        });
        const value = unwrap<unknown>(response.data);
        if (!value || typeof value !== 'object') throw contractError('los colaboradores');
        const raw = value as Record<string, unknown>;
        const total = Number(raw.total);
        if (!Number.isInteger(total)) throw contractError('los colaboradores');
        return {
            users: requiredArray(raw.users, 'los colaboradores') as HrScheduleUserPage['users'],
            total,
            page: Number(raw.page) || 1,
            pageSize: Number(raw.pageSize) || total,
        };
    },

    async getShiftTemplates(branchId?: number): Promise<HrShiftTemplate[]> {
        const response = await api.get(`${HR_BASE}/shift-templates`, { params: branchId ? { branchId } : undefined });
        const value = unwrap<unknown>(response.data);
        if (Array.isArray(value)) return value as HrShiftTemplate[];
        if (!value || typeof value !== 'object') throw contractError('las plantillas de turno');
        const raw = value as Record<string, unknown>;
        const templates = raw.shiftTemplates ?? raw.templates ?? raw.items;
        return requiredArray(templates, 'las plantillas de turno') as HrShiftTemplate[];
    },

    async createShiftTemplate(payload: HrShiftTemplateCreatePayload): Promise<HrShiftTemplate> {
        const response = await api.post(`${HR_BASE}/shift-templates`, payload);
        return unwrap<HrShiftTemplate>(response.data);
    },

    async updateShiftTemplate(id: number, payload: HrShiftTemplateUpdatePayload): Promise<HrShiftTemplate> {
        const response = await api.put(`${HR_BASE}/shift-templates/${id}`, payload);
        return unwrap<HrShiftTemplate>(response.data);
    },

    async setShiftTemplateActive(id: number, active: boolean, expectedRevision: number): Promise<HrShiftTemplate> {
        const response = await api.patch(`${HR_BASE}/shift-templates/${id}/status`, { active, expectedRevision });
        return unwrap<HrShiftTemplate>(response.data);
    },

    async getHolidays(weekStart: string, branchId?: number): Promise<HrHoliday[]> {
        const response = await api.get(`${HR_BASE}/holidays`, {
            params: { weekStart, ...(branchId ? { branchId } : {}) },
        });
        const value = unwrap<unknown>(response.data);
        if (Array.isArray(value)) return value as HrHoliday[];
        if (!value || typeof value !== 'object') throw contractError('los feriados');
        const raw = value as Record<string, unknown>;
        const holidays = requiredArray(raw.holidays ?? raw.items, 'los feriados') as HrHoliday[];
        return holidays.map((holiday) => ({ ...holiday, date: holiday.date.slice(0, 10) }));
    },
};

export function getScheduleErrorMessage(error: unknown, fallback: string): string {
    if (error instanceof Error && !('response' in error)) return error.message || fallback;
    if (!error || typeof error !== 'object' || !('response' in error)) return fallback;
    const data = (error as { response?: { data?: { message?: string; error?: string } } }).response?.data;
    return data?.message || data?.error || fallback;
}

export function getScheduleConflicts(error: unknown): HrScheduleConflict[] {
    if (!error || typeof error !== 'object' || !('response' in error)) return [];
    const data = (error as { response?: { data?: { conflicts?: unknown } } }).response?.data;
    return asArray<HrScheduleConflict>(data?.conflicts);
}
