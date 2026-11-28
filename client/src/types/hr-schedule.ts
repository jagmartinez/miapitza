import type { HrNamedEntity, HrUserSummary } from './hr';

export type HrScheduleStatus = 'DRAFT' | 'PUBLISHED' | 'SUPERSEDED' | 'CANCELLED';
export type HrScheduleConflictSeverity = 'ERROR' | 'WARNING';

export interface HrScheduleConflict {
    code: string;
    message: string;
    severity?: HrScheduleConflictSeverity;
    shiftId?: number | null;
    field?: string | null;
}

export interface HrScheduleShiftInput {
    userId: number;
    branchId: number;
    jobPositionId?: number | null;
    shiftTemplateId?: number | null;
    date: string;
    startTime: string;
    endTime: string;
    breakMinutes?: number;
    paidBreak?: boolean;
    notes?: string | null;
}

export interface HrScheduleShift extends HrScheduleShiftInput {
    id: number;
    scheduleId?: number;
    startAt?: string;
    endAt?: string;
    timezoneSnapshot?: string;
    templateNameSnapshot?: string | null;
    templateColorSnapshot?: string | null;
    crossesMidnight?: boolean;
    user?: HrUserSummary | null;
    branch?: HrNamedEntity | null;
    jobPosition?: HrNamedEntity | null;
    shiftTemplate?: Pick<HrShiftTemplate, 'id' | 'name' | 'code' | 'color'> | null;
}

export interface HrScheduleAcknowledgement {
    id?: number;
    scheduleId?: number;
    userId: number;
    acknowledgedAt: string;
}

export interface HrWeeklySchedule {
    id: number;
    companyId?: number;
    weekStart: string;
    status: HrScheduleStatus;
    version: number;
    revision: number;
    shifts: HrScheduleShift[];
    conflicts?: HrScheduleConflict[];
    publishedAt?: string | null;
    supersededAt?: string | null;
    cancelledAt?: string | null;
    publishedById?: number | null;
    acknowledgedAt?: string | null;
    viewerUserId?: number;
    viewerHasShift?: boolean;
    acknowledgements?: HrScheduleAcknowledgement[];
    createdAt?: string;
    updatedAt?: string;
}

export interface HrScheduleFilters {
    weekStart: string;
    branchId?: number;
    userId?: number;
    jobPositionId?: number;
}

export interface HrScheduleCollection {
    schedules: HrWeeklySchedule[];
    conflicts: HrScheduleConflict[];
    holidays: HrHoliday[];
    /** True when the shared HTTP client recovered this read from its offline cache. */
    fromCache?: boolean;
}

export interface HrScheduleCreatePayload {
    weekStart: string;
    notes?: string | null;
    shifts: HrScheduleShiftInput[];
    /** The server copies the published week itself and adds `shifts` on top. */
    seedFromPublished?: boolean;
}

/** Query of GET /schedules/roster (pagination is opt-in: page & pageSize). */
export interface HrScheduleRosterFilters {
    weekStart: string;
    branchId?: number;
    jobPositionId?: number;
    q?: string;
    page?: number;
    pageSize?: number;
}

/** Paged weekly roster: employees of the page plus only their shifts. */
export interface HrScheduleRoster {
    users: HrUserSummary[];
    total: number;
    page: number;
    pageSize: number;
    primaryScheduleId: number | null;
    schedules: HrWeeklySchedule[];
    /** Distinct employees on shift per local date over the whole filtered set. */
    dayCounts: Record<string, number>;
    hasAnyShifts: boolean;
    /** Distinct shift kinds of the whole filtered week (colour legend). */
    legend?: HrScheduleLegendEntry[];
    conflicts: HrScheduleConflict[];
    fromCache?: boolean;
}

export interface HrScheduleLegendEntry {
    shiftTemplateId: number | null;
    templateName: string | null;
    templateColor: string | null;
    startTime: string;
    endTime: string;
}

/** Query of GET /schedules/lookups/users (searchable shift-form user picker). */
export interface HrScheduleUserSearchFilters {
    weekStart: string;
    q?: string;
    branchId?: number;
    jobPositionId?: number;
    page?: number;
    pageSize?: number;
}

export interface HrScheduleUserPage {
    users: HrUserSummary[];
    total: number;
    page: number;
    pageSize: number;
}

export interface HrScheduleShiftMutationPayload {
    expectedRevision: number;
    shift: HrScheduledShiftApiInput;
}

export interface HrScheduleShiftMutationResult {
    scheduleId: number;
    revision: number;
    shift?: HrScheduleShift;
    shiftId?: number;
}

export interface HrScheduleUpdatePayload {
    expectedRevision: number;
    notes?: string | null;
    shifts: HrScheduledShiftApiInput[];
}

export interface HrScheduledShiftApiInput {
    userId: number;
    branchId: number;
    jobPositionId?: number | null;
    shiftTemplateId?: number | null;
    date: string;
    startTime: string;
    endTime: string;
    breakMinutes?: number;
    paidBreak?: boolean;
    notes?: string | null;
}

export interface HrScheduleCopyPayload {
    targetWeekStart: string;
}

export interface HrSchedulePublishPayload {
    expectedRevision: number;
}

export interface HrShiftTemplate {
    id: number;
    revision: number;
    name: string;
    code?: string | null;
    branchId: number | null;
    jobPositionId?: number | null;
    startTime: string;
    endTime: string;
    breakMinutes?: number;
    paidBreak?: boolean;
    notes?: string | null;
    color: string;
    active?: boolean;
    crossesMidnight?: boolean;
    branch?: HrNamedEntity | null;
    jobPosition?: HrNamedEntity | null;
}

export interface HrShiftTemplateCreatePayload {
    branchId?: number | null;
    jobPositionId?: number | null;
    name: string;
    code?: string;
    startTime: string;
    endTime: string;
    breakMinutes: number;
    paidBreak?: boolean;
    notes?: string | null;
    color: string;
}

export interface HrShiftTemplateUpdatePayload extends HrShiftTemplateCreatePayload {
    expectedRevision: number;
}

export interface HrHoliday {
    id: number;
    date: string;
    name: string;
    branchId?: number | null;
    active?: boolean;
}

export interface HrScheduleEnvelope<T> {
    success: boolean;
    data: T;
    message?: string;
}
