/**
 * One page of a server list. `total` is the server's count for the whole filtered list: the only source of "is there more"
 * (the pagination objects differ per endpoint: `limit` or `pageSize`, `totalPages` or not).
 */
export interface Page<T> {
    items: T[];
    total: number;
}

const toTotal = (v: unknown, fallback: number): number => {
    const n = Number(v);
    return Number.isFinite(n) && n >= 0 ? n : fallback;
};

/**
 * Reads one page out of a server body:
 * - `{ success, data: [...], pagination: { total } }` (paginated lists),
 * - `{ items, total }` (inventory counts), also inside `{ success, data: {...} }`,
 * - a plain array (a server without pagination: the whole list, nothing more to load).
 */
export function toPage<T>(body: unknown): Page<T> {
    if (Array.isArray(body)) return { items: body as T[], total: body.length };
    if (!body || typeof body !== 'object') return { items: [], total: 0 };
    const b = body as Record<string, unknown>;
    if (Array.isArray(b.data)) {
        const items = b.data as T[];
        const p = b.pagination as Record<string, unknown> | undefined;
        return { items, total: toTotal(p?.total, items.length) };
    }
    if (Array.isArray(b.items)) {
        const items = b.items as T[];
        return { items, total: toTotal(b.total, items.length) };
    }
    if (b.data && typeof b.data === 'object') return toPage<T>(b.data);
    return { items: [], total: 0 };
}

/**
 * The page to ask next. Computed from what is loaded (not "last page + 1"): rows removed meanwhile (a request approved, a
 * shift closed) shift the server's offsets back, so asking from the loaded count re-reads a few rows (dropped by id) instead
 * of skipping any.
 */
export function nextPageOf(loaded: number, limit: number): number {
    return Math.floor(Math.max(0, loaded) / Math.max(1, limit)) + 1;
}

/** Appends `more` to `cur`, dropping rows already there (same id). */
export function mergeById<T>(cur: T[], more: T[], idOf: (row: T) => string | number): T[] {
    const seen = new Set(cur.map(idOf));
    const out = cur.slice();
    for (const row of more) {
        const id = idOf(row);
        if (seen.has(id)) continue;
        seen.add(id);
        out.push(row);
    }
    return out;
}
