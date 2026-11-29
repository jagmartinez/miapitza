import { formatNumber } from '../ui/format/number';
import { formatLocalDateInput } from './dateInput';

export type NpsTone = 'success' | 'warning' | 'danger' | 'neutral';

export interface SurveySummary {
    responses: number;
    promoters: number;
    passives: number;
    detractors: number;
    nps: number | null;
    avgWaiter: number | null;
    avgFood: number | null;
    avgWait: number | null;
    avgAmbience: number | null;
    trend: { weekStart: string; responses: number; nps: number | null }[];
    byWaiter: SurveyWaiterRow[];
    byBranch: { branchId: number; name: string; responses: number; nps: number | null }[];
}

export interface SurveyWaiterRow {
    userId: number;
    name: string;
    responses: number;
    nps: number | null;
    avgWaiter: number | null;
}

export interface SurveyRankingItem {
    rank: number;
    userId: number;
    name: string;
    branchName: string | null;
    responses: number;
    attentionAvg: number;
    score: number;
    nps: number | null;
}

export interface SurveyRanking {
    month: string;
    minResponses: number;
    items: SurveyRankingItem[];
    ineligible: { userId: number; name: string; responses: number }[];
}

export interface SurveyResponseRow {
    id: number;
    createdAt: string;
    branchName: string;
    waiterName: string;
    orderId: number;
    nps: number;
    waiterRating: number | null;
    foodRating: number | null;
    waitRating: number | null;
    ambienceRating: number | null;
    comment: string | null;
    contactPhone: string | null;
}

export interface SurveyResponsesPage {
    items: SurveyResponseRow[];
    total: number;
    page: number;
    pageSize: number;
}

/** NPS >= 50 is healthy, below 0 is a problem. */
export function npsTone(nps: number | null): NpsTone {
    if (nps === null) return 'neutral';
    if (nps >= 50) return 'success';
    if (nps < 0) return 'danger';
    return 'warning';
}

export function monthRange(now = new Date()) {
    return {
        dateFrom: formatLocalDateInput(new Date(now.getFullYear(), now.getMonth(), 1)),
        dateTo: formatLocalDateInput(now),
    };
}

export function areaAverages(s: Pick<SurveySummary, 'avgWaiter' | 'avgFood' | 'avgWait' | 'avgAmbience'>) {
    return [
        { key: 'waiter', label: 'Atención', value: s.avgWaiter },
        { key: 'food', label: 'Comida', value: s.avgFood },
        { key: 'wait', label: 'Tiempo de espera', value: s.avgWait },
        { key: 'ambience', label: 'Ambiente', value: s.avgAmbience },
    ];
}

export function trendPoints(trend: SurveySummary['trend']) {
    return trend.map((t) => {
        const [, m, d] = t.weekStart.split('-');
        return { label: `${d}/${m}`, nps: t.nps, responses: t.responses };
    });
}

export function bestWaiter(ranking: SurveyRanking | null): SurveyRankingItem | null {
    return ranking?.items[0] ?? null;
}

export function ineligibleLabel(w: { responses: number; userId?: number; name?: string }, min: number) {
    return `Sin opiniones suficientes (${w.responses}/${min})`;
}

/** Detractors (nps <= 6); the ones the customer left a phone for come first so they can be called back. */
export function detractorAlerts(items: SurveyResponseRow[], limit = 6) {
    return items
        .filter((r) => r.nps <= 6)
        .sort((a, b) => Number(Boolean(b.contactPhone)) - Number(Boolean(a.contactPhone)) || (a.createdAt < b.createdAt ? 1 : -1))
        .slice(0, limit);
}

/** Month (YYYY-MM) the ranking covers: the month of the period end, else of its start. */
export function rankingMonth(f: { dateFrom?: string; dateTo?: string }): string | undefined {
    const m = (f.dateTo || f.dateFrom || '').slice(0, 7);
    return /^\d{4}-\d{2}$/.test(m) ? m : undefined;
}

const MONTHS = ['enero', 'febrero', 'marzo', 'abril', 'mayo', 'junio', 'julio', 'agosto', 'septiembre', 'octubre', 'noviembre', 'diciembre'];
export function monthLabel(month: string) {
    const [y, m] = month.split('-');
    return `${MONTHS[Number(m) - 1] ?? m} ${y}`;
}

export const fmtAvg = (v: number | null) => (v === null ? '—' : formatNumber(v));
export const fmtNps = (v: number | null) => (v === null ? '—' : String(v));

export const pct = (part: number, total: number) => (total > 0 ? Math.round((part / total) * 100) : 0);

/** Difference current - previous (null when either side has no data). */
export function delta(current: number | null | undefined, previous: number | null | undefined, decimals = 0): number | null {
    if (current == null || previous == null || !Number.isFinite(current) || !Number.isFinite(previous)) return null;
    const f = 10 ** decimals;
    return Math.round((current - previous) * f) / f;
}

export function fmtDelta(d: number | null, decimals = 0, unit = '', ref = 'periodo anterior'): string {
    if (d === null) return 'sin periodo anterior comparable';
    if (d === 0) return `igual que ${ref === 'periodo anterior' ? 'el periodo anterior' : ref}`;
    const text = formatNumber(Math.abs(d), decimals);
    return `${d > 0 ? '▲ +' : '▼ −'}${text}${unit} vs ${ref}`;
}

const parseDay = (v: string) => new Date(`${v}T12:00:00`);
const addDays = (d: Date, n: number) => { const r = new Date(d); r.setDate(r.getDate() + n); return r; };
const dayDiff = (a: Date, b: Date) => Math.round((b.getTime() - a.getTime()) / 86400000);

/**
 * Periodo anterior comparable de [dateFrom, dateTo] (YYYY-MM-DD, inclusive); null si está incompleto.
 * - Meses calendario completos: los mismos meses inmediatamente anteriores (nov -> oct completo).
 * - Otro rango: misma duración justo antes.
 * - Si el rango termina después de `today`, ambos periodos se recortan a los mismos días transcurridos.
 */
export function previousRange(f: { dateFrom?: string; dateTo?: string }, today: Date = new Date()): { dateFrom: string; dateTo: string } | null {
    if (!f.dateFrom || !f.dateTo) return null;
    const from = parseDay(f.dateFrom);
    const to = parseDay(f.dateTo);
    if (Number.isNaN(from.getTime()) || Number.isNaN(to.getTime()) || to < from) return null;
    const monthAligned = from.getDate() === 1 && addDays(to, 1).getDate() === 1;
    let prevFrom: Date;
    let prevTo: Date;
    if (monthAligned) {
        const months = (to.getFullYear() - from.getFullYear()) * 12 + (to.getMonth() - from.getMonth()) + 1;
        prevFrom = new Date(from.getFullYear(), from.getMonth() - months, 1, 12);
        prevTo = addDays(from, -1);
    } else {
        const days = dayDiff(from, to) + 1;
        prevTo = addDays(from, -1);
        prevFrom = addDays(prevTo, -(days - 1));
    }
    const todayNoon = new Date(today.getFullYear(), today.getMonth(), today.getDate(), 12);
    if (to > todayNoon) {
        const elapsed = Math.max(1, dayDiff(from, todayNoon) + 1);
        const cut = addDays(prevFrom, elapsed - 1);
        if (cut < prevTo) prevTo = cut;
    }
    return { dateFrom: formatLocalDateInput(prevFrom), dateTo: formatLocalDateInput(prevTo) };
}

const SHORT_MONTHS = ['ene', 'feb', 'mar', 'abr', 'may', 'jun', 'jul', 'ago', 'sep', 'oct', 'nov', 'dic'];
/** "1–31 oct" / "28 sep–4 oct" para el rango comparado. */
export function rangeLabel(r: { dateFrom: string; dateTo: string }): string {
    const a = parseDay(r.dateFrom);
    const b = parseDay(r.dateTo);
    const mA = SHORT_MONTHS[a.getMonth()];
    const mB = SHORT_MONTHS[b.getMonth()];
    if (a.getMonth() === b.getMonth() && a.getFullYear() === b.getFullYear()) return a.getDate() === b.getDate() ? `${a.getDate()} ${mA}` : `${a.getDate()}–${b.getDate()} ${mA}`;
    return `${a.getDate()} ${mA}–${b.getDate()} ${mB}`;
}
