import type { Response } from 'express';

/**
 * Paginación opt-in para listados.
 *
 * Contrato global:
 * - Un endpoint pagina SOLO si la query trae `page`, `limit` o `pageSize`. Sin ellos,
 *   `parsePagination` devuelve `null` y el endpoint responde exactamente como antes
 *   (misma forma, sin límite nuevo): la app móvil instalada depende de eso.
 * - Respuesta paginada: `{ success: true, data: [...items], pagination: { page, limit, pageSize, total, totalPages }, ...extra }`.
 * - Prisma: `skip`/`take` + `count` en `Promise.all`, con orden estable (p. ej. fecha desc, id desc).
 *
 * Uso típico:
 *   const pg = parsePagination(req.query);
 *   if (!pg) return res.json({ success: true, data: await findAll() });          // forma de siempre
 *   const [items, total] = await Promise.all([
 *     prisma.x.findMany({ where, orderBy: [{ date: 'desc' }, { id: 'desc' }], skip: pg.skip, take: pg.take }),
 *     prisma.x.count({ where }),
 *   ]);
 *   return sendPaged(res, items, buildPagination(pg.page, pg.limit, total), { counts });
 */

export interface PaginationOptions {
    /** Tamaño de página cuando la query trae `page` pero no `limit`/`pageSize`. Default 25. */
    defaultLimit?: number;
    /** Tope de `limit`; valores mayores se recortan a este. Default 100. */
    maxLimit?: number;
}

export interface PaginationParams {
    page: number;
    limit: number;
    /** Igual a `(page - 1) * limit`, listo para Prisma. */
    skip: number;
    /** Igual a `limit`, listo para Prisma. */
    take: number;
}

export interface PaginationMeta {
    page: number;
    limit: number;
    /** Alias de `limit` (la web usa pageSize). */
    pageSize: number;
    total: number;
    totalPages: number;
}

type QueryLike = Record<string, unknown> | undefined | null;

const PAGE_KEYS = ['page', 'limit', 'pageSize'] as const;

function first(value: unknown): unknown {
    return Array.isArray(value) ? value[0] : value;
}

function isPresent(value: unknown): boolean {
    return value !== undefined && value !== null;
}

/** Entero positivo o `undefined` (vacío, NaN, 0, negativos y decimales no enteros se ignoran). */
function positiveInt(value: unknown): number | undefined {
    const v = first(value);
    if (v === undefined || v === null || v === '') return undefined;
    const n = typeof v === 'number' ? v : Number(String(v).trim());
    if (!Number.isFinite(n)) return undefined;
    const i = Math.floor(n);
    return i >= 1 ? i : undefined;
}

/** true si la query pide paginación (`page`, `limit` o `pageSize` presentes, aunque estén vacíos). */
export function wantsPagination(query: QueryLike): boolean {
    if (!query) return false;
    return PAGE_KEYS.some((k) => isPresent(query[k]));
}

/**
 * Lee `page` y `limit` (o `pageSize`; `limit` gana si vienen ambos válidos).
 * Devuelve `null` si la query no trae ninguna de las tres claves (modo legado, sin paginar).
 * Valores inválidos caen a los defaults: page=1, limit=defaultLimit; limit se recorta a maxLimit.
 */
export function parsePagination(query: QueryLike, options: PaginationOptions = {}): PaginationParams | null {
    if (!wantsPagination(query)) return null;
    const maxLimit = Math.max(1, Math.floor(options.maxLimit ?? 100));
    const defaultLimit = Math.min(maxLimit, Math.max(1, Math.floor(options.defaultLimit ?? 25)));
    const q = query as Record<string, unknown>;
    const page = positiveInt(q.page) ?? 1;
    const requested = positiveInt(q.limit) ?? positiveInt(q.pageSize) ?? defaultLimit;
    const limit = Math.min(requested, maxLimit);
    return { page, limit, skip: (page - 1) * limit, take: limit };
}

export function buildPagination(page: number, limit: number, total: number): PaginationMeta {
    const safeLimit = Math.max(1, limit);
    const safeTotal = Math.max(0, total);
    return {
        page,
        limit: safeLimit,
        pageSize: safeLimit,
        total: safeTotal,
        totalPages: Math.ceil(safeTotal / safeLimit),
    };
}

/**
 * Envía la respuesta paginada estándar. `extra` agrega hermanos (p. ej. `counts` por estado)
 * sin poder pisar `success`, `data` ni `pagination`.
 */
export function sendPaged<T>(res: Response, items: T[], pagination: PaginationMeta, extra?: Record<string, unknown>) {
    return res.json({ ...(extra ?? {}), success: true, data: items, pagination });
}
