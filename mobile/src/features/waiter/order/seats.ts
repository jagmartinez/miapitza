import { useEffect, useState } from 'react';
import { seatCountFor } from '@web/utils/seatAccounts';

export { seatLabel } from '@web/utils/seatLabel';
export type { SeatTarget } from '@web/utils/seatAccounts';

/** "Cuentas por silla" in GET /settings/resolved (same read as the web POS). Off when missing. */
export function parseSeatAccounts(payload: unknown): boolean {
    const values = (payload as { values?: Record<string, { value?: unknown }> } | null)?.values;
    return String(values?.['tables.seatAccounts']?.value ?? 'false') === 'true';
}

interface PlanLike {
    tables?: Array<{ id: number; capacity: number; activeTableGroup?: { memberTableIds?: number[] } | null }>;
}

/** Seats of a table from the floor plan (merged tables add up their members). 0 when the table is not in the plan. */
export function tableSeatCount(plan: unknown, tableId: number | null | undefined): number {
    const tables = (plan as PlanLike | null)?.tables;
    if (!Array.isArray(tables) || tableId == null) return 0;
    const table = tables.find((t) => Number(t.id) === Number(tableId));
    if (!table) return 0;
    const members = table.activeTableGroup?.memberTableIds;
    return seatCountFor(table, members ? { memberTableIds: members } : null, tables);
}

interface SeatedLine {
    seat?: number | null;
    originTableId?: number | null;
}

/** Table a line belongs to for its seat: the one it came from (moved or joined) or this one. */
export const seatOrigin = (line: SeatedLine, tableId: number | null | undefined): number | null => line.originTableId ?? tableId ?? null;

/**
 * Seated lines from more than one table (a join): only then "Silla 1" is ambiguous and needs its table.
 * A transfer moves every line from one table, so its seats stay plain "Silla N".
 */
export function seatsMixOrigins(lines: SeatedLine[], tableId: number | null | undefined): boolean {
    const origins = new Set<number | null>();
    for (const l of lines) if (l.seat != null) origins.add(seatOrigin(l, tableId));
    return origins.size > 1;
}

// Short cache: an admin switching the setting reaches the tablets within a minute.
const CACHE_MS = 60_000;
const cache = new Map<number, { value: boolean; at: number }>();
const fresh = (branchId: number) => {
    const hit = cache.get(branchId);
    return hit && Date.now() - hit.at < CACHE_MS ? hit.value : undefined;
};

/** Test hook: forget the cached setting. */
export const clearSeatAccountsCache = () => cache.clear();

// The device keeps the last value too: an app restarted without connection still knows the setting.
const STORE_KEY = (branchId: number) => `mp.seatAccounts.${branchId}`;
const stored = (branchId: number): boolean | undefined => {
    try {
        const raw = globalThis.localStorage?.getItem(STORE_KEY(branchId));
        return raw === 'true' ? true : raw === 'false' ? false : undefined;
    } catch {
        return undefined;
    }
};
const remember = (branchId: number, value: boolean) => {
    cache.set(branchId, { value, at: Date.now() });
    try {
        globalThis.localStorage?.setItem(STORE_KEY(branchId), String(value));
    } catch {
        /* storage full or blocked: the memory cache still works */
    }
};

/** Last value read for the branch, however old (offline the tablet keeps working with it). */
const last = (branchId: number) => cache.get(branchId)?.value ?? stored(branchId);

/** "Cuentas por silla" on for the branch. Offline or on error keeps the last value read; off if it was never read. */
export function useSeatAccounts(load: ((branchId: number) => Promise<unknown>) | undefined, branchId: number | null | undefined): boolean {
    const [enabled, setEnabled] = useState(() => (branchId != null ? last(branchId) ?? false : false));
    useEffect(() => {
        if (branchId == null || !load) {
            setEnabled(false);
            return undefined;
        }
        const hit = fresh(branchId);
        if (hit !== undefined) {
            setEnabled(hit);
            return undefined;
        }
        // While reading, the last value of this branch (the branch may arrive after mount, e.g. once the order loads).
        setEnabled(last(branchId) ?? false);
        let alive = true;
        Promise.resolve()
            .then(() => load(branchId))
            .then(
                (payload) => {
                    const value = parseSeatAccounts(payload);
                    remember(branchId, value);
                    if (alive) setEnabled(value);
                },
                () => alive && setEnabled(last(branchId) ?? false),
            );
        return () => {
            alive = false;
        };
    }, [load, branchId]);
    return enabled;
}
