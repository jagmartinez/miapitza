import { useCallback, useEffect, useRef, useState } from 'react';
import { mergeById, nextPageOf, type Page } from './paging';

/** Re-asks of one "Cargar más" (pages of repeats, removals in flight) before giving the click back to the user. */
const MAX_ATTEMPTS = 4;

export interface PagedListOptions<T> {
    /** Rows per page (what the fetcher sends as limit / pageSize). */
    limit: number;
    idOf: (row: T) => string | number;
    /** Filters of the list as one string: a change reloads from page 1 and drops any load-more in flight. */
    key: string;
    /** false: no request (e.g. a sub-view is open). Turning it on loads page 1. */
    enabled?: boolean;
    /** Called with the rows a page added (`first` for page 1), after they are in the list. */
    onRows?: (rows: T[], first: boolean) => void;
}

export interface PagedList<T> {
    /** null while page 1 loads (or after it failed). */
    items: T[] | null;
    /** The server's count for the whole filtered list (minus rows removed here). */
    total: number;
    /** Page 1 failed. */
    error: unknown;
    loadingMore: boolean;
    /** The last "Cargar más" failed (the loaded rows stay). */
    moreError: unknown;
    hasMore: boolean;
    /** A "Cargar más" has added rows since page 1 (the end-of-list line is only worth showing then). */
    loadedMore: boolean;
    loadMore: () => void;
    /** Reloads from page 1. */
    reload: () => void;
    /** Drops one row locally (decided, cancelled...) and counts it out of the total. */
    remove: (id: string | number) => void;
}

/**
 * A server list read page by page ("Cargar más"). Page 1 replaces the list; later pages are appended with rows already
 * shown dropped by id. Every answer is fenced to the load it belongs to: a reload, a filter change or unmount discards it.
 */
export function usePagedList<T>(fetchPage: (page: number, limit: number) => Promise<Page<T>>, opts: PagedListOptions<T>): PagedList<T> {
    const { limit, key, enabled = true } = opts;
    const [items, setItems] = useState<T[] | null>(null);
    const [total, setTotal] = useState(0);
    const [error, setError] = useState<unknown>(null);
    const [loadingMore, setLoadingMore] = useState(false);
    const [moreError, setMoreError] = useState<unknown>(null);
    const [exhausted, setExhausted] = useState(false);
    const [loadedMore, setLoadedMore] = useState(false);

    const gen = useRef(0);
    const itemsRef = useRef<T[] | null>(null);
    const moreBusy = useRef(false);
    /** Page to ask at least, after a page that only repeated rows (new rows landed on top of the list). */
    const stallPage = useRef(0);
    /** Rows removed here while a "Cargar más" was in flight. */
    const removedInFlight = useRef(0);
    const fetchRef = useRef(fetchPage);
    fetchRef.current = fetchPage;
    const optsRef = useRef(opts);
    optsRef.current = opts;

    const put = (rows: T[] | null) => {
        itemsRef.current = rows;
        setItems(rows);
    };

    const reload = useCallback(() => {
        const mine = ++gen.current;
        moreBusy.current = false;
        stallPage.current = 0;
        removedInFlight.current = 0;
        put(null);
        setTotal(0);
        setError(null);
        setMoreError(null);
        setLoadingMore(false);
        setExhausted(false);
        setLoadedMore(false);
        fetchRef.current(1, limit).then(
            (page) => {
                if (mine !== gen.current) return;
                const rows = mergeById([], page.items, optsRef.current.idOf);
                put(rows);
                setTotal(Math.max(page.total, rows.length));
                setExhausted(rows.length === 0);
                optsRef.current.onRows?.(rows, true);
            },
            (cause) => mine === gen.current && setError(cause ?? new Error('load failed')),
        );
    }, [limit]);

    useEffect(() => {
        if (enabled) reload();
        return () => {
            gen.current++;
        };
    }, [enabled, key, reload]);

    const loadMore = useCallback(() => {
        const cur = itemsRef.current;
        if (!cur || moreBusy.current) return;
        const mine = gen.current;
        moreBusy.current = true;
        setLoadingMore(true);
        setMoreError(null);
        const finish = () => {
            moreBusy.current = false;
            setLoadingMore(false);
        };
        const step = (attempt: number) => {
            const loaded = itemsRef.current ?? cur;
            // From the loaded count (rows removed meanwhile shift the offsets back), but never behind a page that came back all repeats.
            const wanted = Math.max(nextPageOf(loaded.length, limit), stallPage.current);
            removedInFlight.current = 0;
            fetchRef.current(wanted, limit).then(
                (page) => {
                    if (mine !== gen.current) return;
                    // A row was removed while this page was in flight: its offsets may be stale, so ask again from the new count.
                    if (removedInFlight.current > 0 && attempt < MAX_ATTEMPTS) {
                        step(attempt + 1);
                        return;
                    }
                    const base = itemsRef.current ?? cur;
                    const merged = mergeById(base, page.items, optsRef.current.idOf);
                    const added = merged.slice(base.length);
                    put(merged);
                    setTotal(Math.max(page.total, merged.length));
                    if (added.length > 0) {
                        stallPage.current = 0;
                        setLoadedMore(true);
                        optsRef.current.onRows?.(added, false);
                    } else if (page.items.length >= limit && merged.length < page.total) {
                        // A full page of repeats (rows were added on top): the missing rows are further down, not the end.
                        stallPage.current = wanted + 1;
                        if (attempt < MAX_ATTEMPTS) {
                            step(attempt + 1);
                            return;
                        }
                    } else {
                        // An empty or short page with nothing new: the list is over even if the count says otherwise.
                        setExhausted(true);
                    }
                    finish();
                },
                (cause) => {
                    if (mine !== gen.current) return;
                    finish();
                    setMoreError(cause ?? new Error('load failed'));
                },
            );
        };
        step(0);
    }, [limit]);

    const totalRef = useRef(0);
    totalRef.current = total;
    const remove = useCallback(
        (id: string | number) => {
            const cur = itemsRef.current;
            if (!cur) return;
            const next = cur.filter((row) => optsRef.current.idOf(row) !== id);
            if (next.length === cur.length) return;
            if (moreBusy.current) removedInFlight.current++;
            const left = Math.max(next.length, totalRef.current - 1);
            // Every loaded row is gone but the server still has more: read them instead of showing an empty list.
            if (next.length === 0 && left > 0) {
                reload();
                return;
            }
            put(next);
            setTotal(left);
        },
        [reload],
    );

    const hasMore = items !== null && !exhausted && items.length < total;
    return { items, total, error, loadingMore, moreError, hasMore, loadedMore, loadMore, reload, remove };
}
