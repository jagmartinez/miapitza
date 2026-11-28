import { useCallback, useEffect, useMemo, useRef, useState } from 'react';

/**
 * Listas con paginación, búsqueda y filtros resueltos en el servidor.
 *
 * Contrato del servidor (opt-in con page/limit): `{ success, data: T[], pagination: { page, limit, pageSize, total, totalPages }, ...extra }`.
 * El fetcher recibe `{ page, limit, pageSize, q?, ...filters }` y devuelve `{ items, total, extra? }`
 * (usa `normalizePaged(res.data)` para convertir la respuesta del API).
 *
 *   const list = usePagedQuery(
 *     (p) => api.get('/orders', { params: p }).then((r) => normalizePaged<Order>(r.data)),
 *     { filters: { status, branchId } },
 *   );
 *   <TableToolbar search={list.search} onSearch={list.setSearch} />
 *   <DataTable {...list.tableProps} columns={cols} rowKey={(o) => o.id} ariaLabel="Órdenes" />
 */

export type PagedFilterValue = string | number | boolean | null | undefined | Array<string | number>;
export type PagedFilters = Record<string, PagedFilterValue>;

export interface PagedParams {
  page: number;
  limit: number;
  pageSize: number;
  /** Solo presente si la búsqueda no está vacía (ya recortada). */
  q?: string;
  [filter: string]: unknown;
}

export interface PagedResult<T> {
  items: T[];
  total: number;
  /** Agregados hermanos de `data` en la respuesta (p. ej. `counts` por estado para pestañas). */
  extra?: Record<string, unknown>;
}

export interface UsePagedQueryOptions {
  /** Filtros del servidor. Puede pasarse un objeto inline: se compara por contenido, no por referencia. */
  filters?: PagedFilters;
  defaultPageSize?: number;
  /** Espera tras teclear antes de pedir. Default 300 ms. */
  debounceMs?: number;
  initialSearch?: string;
  /** false pausa las peticiones (p. ej. hasta tener branchId). Default true. */
  enabled?: boolean;
  /** Nombre del parámetro de búsqueda en la query. Default 'q'. */
  searchParam?: string;
}

export interface ServerPagination {
  mode: 'server';
  page: number;
  pageSize: number;
  total: number;
  onChange(page: number, pageSize: number): void;
}

export interface UsePagedQueryResult<T> {
  items: T[];
  total: number;
  extra: Record<string, unknown> | undefined;
  page: number;
  pageSize: number;
  loading: boolean;
  error: string | null;
  setPage(page: number): void;
  setPageSize(pageSize: number): void;
  /** Texto del buscador tal cual se escribe (la petición sale tras el debounce). */
  search: string;
  setSearch(q: string): void;
  reload(): void;
  /** Para `<DataTable {...tableProps} />`: filas, carga, error, reintento y paginación en modo server. */
  tableProps: {
    rows: T[];
    loading: boolean;
    error: string | null;
    onRetry(): void;
    pagination: ServerPagination;
  };
}

function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

function toCount(v: unknown, fallback: number): number {
  const n = typeof v === 'number' ? v : typeof v === 'string' ? Number(v) : NaN;
  return Number.isFinite(n) && n >= 0 ? n : fallback;
}

/**
 * Convierte una respuesta de lista a `{ items, total, extra }`. Acepta:
 * - Forma A: `{ success?, data: T[], pagination: { total } , ...extra }`
 * - Forma C: `{ items: T[], total, ...extra }`
 * - Un arreglo plano (total = length) o una respuesta de axios (desenvuelve `.data` una vez).
 */
export function normalizePaged<T>(response: unknown): PagedResult<T> {
  if (Array.isArray(response)) return { items: response as T[], total: response.length };
  if (!isRecord(response)) return { items: [], total: 0 };

  if (Array.isArray(response.data)) {
    const items = response.data as T[];
    const { data: _data, pagination, success: _success, total: rootTotal, ...rest } = response;
    void _data;
    void _success;
    const total = toCount(isRecord(pagination) ? pagination.total : rootTotal, items.length);
    return { items, total, extra: Object.keys(rest).length ? rest : undefined };
  }

  if (Array.isArray(response.items)) {
    const items = response.items as T[];
    const { items: _items, total, success: _success, ...rest } = response;
    void _items;
    void _success;
    return { items, total: toCount(total, items.length), extra: Object.keys(rest).length ? rest : undefined };
  }

  // Respuesta de axios ({ data: { ... }, status, headers }): desenvuelve una vez.
  if (isRecord(response.data)) return normalizePaged<T>(response.data);
  return { items: [], total: 0 };
}

/** Quita filtros vacíos (undefined, null, '', []) y ordena las claves para compararlos por contenido. */
export function cleanFilters(filters: PagedFilters | undefined): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  if (!filters) return out;
  for (const key of Object.keys(filters).sort()) {
    const v = filters[key];
    if (v === undefined || v === null || v === '') continue;
    if (Array.isArray(v)) {
      if (v.length === 0) continue;
      out[key] = v.join(',');
      continue;
    }
    out[key] = v;
  }
  return out;
}

function errorMessage(err: unknown): string {
  if (isRecord(err)) {
    const response = err.response;
    if (isRecord(response) && isRecord(response.data)) {
      const msg = response.data.message ?? response.data.error;
      if (typeof msg === 'string' && msg) return msg;
    }
    if (typeof err.message === 'string' && err.message) return err.message;
  }
  return 'No se pudo cargar la lista';
}

export function usePagedQuery<T>(
  fetcher: (params: PagedParams) => Promise<PagedResult<T>>,
  options: UsePagedQueryOptions = {},
): UsePagedQueryResult<T> {
  const { defaultPageSize = 25, debounceMs = 300, initialSearch = '', enabled = true, searchParam = 'q' } = options;

  const fetcherRef = useRef(fetcher);
  fetcherRef.current = fetcher;

  // Filtros comparados por contenido: un objeto inline nuevo en cada render no dispara peticiones.
  const filtersKey = JSON.stringify(cleanFilters(options.filters));

  const [search, setSearchState] = useState(initialSearch);
  const [debounced, setDebounced] = useState(initialSearch.trim());
  const [{ page, pageSize }, setPaging] = useState({ page: 1, pageSize: defaultPageSize });
  const [reloadTick, setReloadTick] = useState(0);
  const [state, setState] = useState<{ items: T[]; total: number; extra?: Record<string, unknown>; loading: boolean; error: string | null }>({
    items: [],
    total: 0,
    extra: undefined,
    loading: enabled,
    error: null,
  });

  // Cambio de filtros o búsqueda efectiva: vuelve a la página 1 en el mismo render (una sola petición).
  const queryKey = `${filtersKey}|${debounced}`;
  const [lastQueryKey, setLastQueryKey] = useState(queryKey);
  let currentPage = page;
  if (lastQueryKey !== queryKey) {
    setLastQueryKey(queryKey);
    if (page !== 1) setPaging((p) => ({ ...p, page: 1 }));
    currentPage = 1;
  }

  useEffect(() => {
    const next = search.trim();
    if (next === debounced) return;
    if (debounceMs <= 0) {
      setDebounced(next);
      return;
    }
    const t = setTimeout(() => setDebounced(next), debounceMs);
    return () => clearTimeout(t);
  }, [search, debounced, debounceMs]);

  const requestId = useRef(0);
  useEffect(() => {
    if (!enabled) return;
    const id = ++requestId.current;
    const params: PagedParams = { ...JSON.parse(filtersKey), page: currentPage, limit: pageSize, pageSize };
    if (debounced) params[searchParam] = debounced;
    setState((s) => ({ ...s, loading: true, error: null }));
    fetcherRef.current(params).then(
      (res) => {
        if (id !== requestId.current) return; // respuesta vieja
        const items = Array.isArray(res?.items) ? res.items : [];
        const total = toCount(res?.total, items.length);
        // Página vacía más allá del final (p. ej. tras borrar el último de la página): retrocede.
        if (items.length === 0 && currentPage > 1 && total > 0) {
          const last = Math.max(1, Math.ceil(total / pageSize));
          if (last < currentPage) {
            setPaging((p) => ({ ...p, page: last }));
            return;
          }
        }
        setState({ items, total, extra: res?.extra, loading: false, error: null });
      },
      (err: unknown) => {
        if (id !== requestId.current) return;
        setState((s) => ({ ...s, loading: false, error: errorMessage(err) }));
      },
    );
  }, [enabled, filtersKey, debounced, currentPage, pageSize, reloadTick, searchParam]);

  // Al desmontar, invalida cualquier respuesta pendiente.
  useEffect(() => () => {
    requestId.current += 1;
  }, []);

  const setPage = useCallback((p: number) => setPaging((s) => ({ ...s, page: Math.max(1, Math.floor(p) || 1) })), []);
  const setPageSize = useCallback(
    (size: number) => setPaging((s) => (size > 0 && size !== s.pageSize ? { page: 1, pageSize: size } : s)),
    [],
  );
  const setSearch = useCallback((q: string) => setSearchState(q), []);
  const reload = useCallback(() => setReloadTick((t) => t + 1), []);
  const onChange = useCallback(
    (p: number, size: number) =>
      setPaging((s) => (size !== s.pageSize ? { page: 1, pageSize: size } : { ...s, page: Math.max(1, p) })),
    [],
  );

  const tableProps = useMemo(
    () => ({
      rows: state.items,
      loading: state.loading,
      error: state.error,
      onRetry: reload,
      pagination: { mode: 'server' as const, page: currentPage, pageSize, total: state.total, onChange },
    }),
    [state.items, state.loading, state.error, state.total, reload, currentPage, pageSize, onChange],
  );

  return {
    items: state.items,
    total: state.total,
    extra: state.extra,
    page: currentPage,
    pageSize,
    loading: state.loading,
    error: state.error,
    setPage,
    setPageSize,
    search,
    setSearch,
    reload,
    tableProps,
  };
}
