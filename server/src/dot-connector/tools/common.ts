import prisma from '../../utils/prisma';
import { getZonedParts } from '../../utils/timezone';
import { DotToolError, type ToolCtx } from './registry';

/** Ids de base de datos: enteros positivos que caben en INT. */
export const MAX_ID = 2_147_483_647;

const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;

/** Valida una fecha `YYYY-MM-DD` real del calendario; si no, `DotToolError`. */
export function assertDateKey(value: string, campo: string): string {
    if (!DATE_RE.test(value)) throw new DotToolError(`La fecha ${campo} debe usar el formato AAAA-MM-DD`);
    const d = new Date(`${value}T00:00:00.000Z`);
    if (Number.isNaN(d.getTime()) || d.toISOString().slice(0, 10) !== value) {
        throw new DotToolError(`La fecha ${campo} no existe`);
    }
    return value;
}

/** Días de calendario entre dos claves `YYYY-MM-DD` (b − a). */
export function daysBetween(a: string, b: string): number {
    return Math.round((Date.parse(`${b}T00:00:00Z`) - Date.parse(`${a}T00:00:00Z`)) / 86_400_000);
}

/** Suma días a una clave `YYYY-MM-DD`. */
export function addDaysKey(key: string, days: number): string {
    return new Date(Date.parse(`${key}T00:00:00Z`) + days * 86_400_000).toISOString().slice(0, 10);
}

/** Instante en hora local de la zona: `YYYY-MM-DD HH:MM`. */
export function localDateTime(d: Date, tz: string): string {
    const p = getZonedParts(d, tz);
    const pad = (n: number) => String(n).padStart(2, '0');
    return `${p.year}-${pad(p.month)}-${pad(p.day)} ${pad(p.hour)}:${pad(p.minute)}`;
}

/** Horas completas transcurridas desde `d`. */
export function horasDesde(d: Date | null | undefined, now: Date = new Date()): number | null {
    if (!d) return null;
    return Math.max(0, Math.floor((now.getTime() - new Date(d).getTime()) / 3_600_000));
}

/** Nombres de sucursales de la empresa del token (catálogo, confiable). */
export async function branchNames(t: ToolCtx, ids: Array<number | null | undefined>): Promise<Map<number, string>> {
    const unique = [...new Set(ids.filter((id): id is number => typeof id === 'number'))];
    if (unique.length === 0) return new Map();
    const rows = await prisma.branch.findMany({
        where: { companyId: t.ctx.companyId, id: { in: unique } },
        select: { id: true, name: true },
    });
    return new Map(rows.map(r => [r.id, r.name]));
}

export function sucursalOf(id: number | null | undefined, names: Map<number, string>): { id: number; nombre: string } | null {
    if (typeof id !== 'number') return null;
    const nombre = names.get(id);
    return nombre === undefined ? null : { id, nombre };
}
