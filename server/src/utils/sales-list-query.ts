import type { Request } from 'express';

/** Helpers de query para listados del módulo ventas/caja (búsqueda y ventanas de fecha). */

function firstString(value: unknown): string | undefined {
    const v = Array.isArray(value) ? value[0] : value;
    return typeof v === 'string' ? v : undefined;
}

/** `q` (o `search`) recortado a 100 caracteres; undefined si viene vacío. */
export function readSearchQuery(query: Request['query']): string | undefined {
    const q = (firstString(query.q) ?? firstString(query.search) ?? '').trim().slice(0, 100);
    return q || undefined;
}

/** Fecha válida (ISO o YYYY-MM-DD) o undefined; valores inválidos se ignoran. */
export function readQueryDate(value: unknown): Date | undefined {
    const raw = firstString(value)?.trim();
    if (!raw) return undefined;
    const d = new Date(raw);
    return Number.isNaN(d.getTime()) ? undefined : d;
}

