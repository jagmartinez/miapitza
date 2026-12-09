import { SettingsScopeService } from '../../services/settings-scope.service';

export interface DotCaps {
    overtimeMaxMinutes: number;
    leaveMaxDays: number;
    maxPerHour: number;
    maxPerDay: number;
    expiryMinutes: number;
}

/** Topes del asistente de la empresa, con una sola resolución de settings. */
export async function readDotCaps(companyId: number): Promise<DotCaps> {
    const s = await SettingsScopeService.resolve(companyId, null);
    const n = (key: string) => Number(s[key].value);
    return {
        overtimeMaxMinutes: n('dot_overtime_max_minutes'),
        leaveMaxDays: n('dot_leave_max_days'),
        maxPerHour: n('dot_proposals_max_per_hour'),
        maxPerDay: n('dot_proposals_max_per_day'),
        expiryMinutes: n('dot_proposal_expiry_minutes'),
    };
}

const DAY_MS = 86_400_000;
const utcDay = (d: Date) => Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate());

/** Días naturales de `startDate` a `endDate`, ambos incluidos, por fecha UTC. */
export function leaveNaturalDays(startDate: Date, endDate: Date): number {
    return Math.round((utcDay(endDate) - utcDay(startDate)) / DAY_MS) + 1;
}

/** Única fuente del tope por solicitud: la usan la tool al proponer y la API al confirmar. */
export function exceedsCap(
    kind: 'OVERTIME' | 'LEAVE',
    request: { requestedMinutes?: number | null; startDate?: Date; endDate?: Date },
    decision: 'APPROVED' | 'REJECTED',
    approvedMinutes: number | null,
    caps: DotCaps,
): { over: boolean; limite: number; unidad: 'minutos' | 'días' } {
    if (kind === 'OVERTIME') {
        const limite = caps.overtimeMaxMinutes;
        const minutes = approvedMinutes ?? request.requestedMinutes ?? null;
        return { over: decision === 'APPROVED' && minutes !== null && minutes > limite, limite, unidad: 'minutos' };
    }
    const limite = caps.leaveMaxDays;
    const days = request.startDate && request.endDate ? leaveNaturalDays(request.startDate, request.endDate) : null;
    return { over: decision === 'APPROVED' && days !== null && days > limite, limite, unidad: 'días' };
}
