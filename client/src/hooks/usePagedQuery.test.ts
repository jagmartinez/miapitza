// @vitest-environment jsdom
import { act, renderHook, waitFor } from '@testing-library/react';
import { cleanFilters, normalizePaged, usePagedQuery, type PagedParams, type PagedResult } from './usePagedQuery';

type Row = { id: number };

function deferred<T>() {
  let resolve!: (v: T) => void;
  let reject!: (e: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

const rows = (n: number, from = 1): Row[] => Array.from({ length: n }, (_, i) => ({ id: from + i }));

describe('normalizePaged', () => {
  it('acepta la forma A con agregados hermanos', () => {
    const res = normalizePaged<Row>({ success: true, data: rows(2), pagination: { page: 1, limit: 25, pageSize: 25, total: 40, totalPages: 2 }, counts: { OPEN: 3 } });
    expect(res).toEqual({ items: rows(2), total: 40, extra: { counts: { OPEN: 3 } } });
  });

  it('acepta la forma C', () => {
    expect(normalizePaged<Row>({ items: rows(1), total: '7' })).toEqual({ items: rows(1), total: 7, extra: undefined });
  });

  it('acepta arreglo plano, respuesta de axios y basura', () => {
    expect(normalizePaged<Row>(rows(3))).toEqual({ items: rows(3), total: 3 });
    expect(normalizePaged<Row>({ data: { success: true, data: rows(1), pagination: { total: 9 } }, status: 200 }).total).toBe(9);
    expect(normalizePaged<Row>(null)).toEqual({ items: [], total: 0 });
    expect(normalizePaged<Row>({ success: true, data: rows(2) })).toEqual({ items: rows(2), total: 2, extra: undefined });
  });
});

describe('cleanFilters', () => {
  it('quita vacíos, une arreglos y ordena claves', () => {
    expect(cleanFilters({ z: 1, a: '', b: null, c: undefined, d: [], e: ['A', 'B'], f: false })).toEqual({ e: 'A,B', f: false, z: 1 });
    expect(JSON.stringify(cleanFilters({ b: 1, a: 2 }))).toBe(JSON.stringify(cleanFilters({ a: 2, b: 1 })));
  });
});

describe('usePagedQuery', () => {
  afterEach(() => vi.useRealTimers());

  it('pide la página 1 con filtros limpios y expone tableProps en modo server', async () => {
    const fetcher = vi.fn(async (_p: PagedParams): Promise<PagedResult<Row>> => ({ items: rows(2), total: 30 }));
    const { result } = renderHook(() => usePagedQuery(fetcher, { filters: { status: 'OPEN', branchId: undefined } }));
    await waitFor(() => expect(result.current.loading).toBe(false));
    expect(fetcher).toHaveBeenCalledTimes(1);
    expect(fetcher).toHaveBeenCalledWith({ status: 'OPEN', page: 1, limit: 25, pageSize: 25 });
    expect(result.current.tableProps.rows).toEqual(rows(2));
    expect(result.current.tableProps.pagination).toMatchObject({ mode: 'server', page: 1, pageSize: 25, total: 30 });
  });

  it('no repite la petición con filtros inline iguales en cada render', async () => {
    const fetcher = vi.fn(async (): Promise<PagedResult<Row>> => ({ items: [], total: 0 }));
    const { result, rerender } = renderHook(({ s }) => usePagedQuery(fetcher, { filters: { status: s } }), { initialProps: { s: 'OPEN' } });
    await waitFor(() => expect(result.current.loading).toBe(false));
    rerender({ s: 'OPEN' });
    rerender({ s: 'OPEN' });
    expect(fetcher).toHaveBeenCalledTimes(1);
  });

  it('al cambiar filtros vuelve a la página 1 con una sola petición', async () => {
    const fetcher = vi.fn(async (_p: PagedParams): Promise<PagedResult<Row>> => ({ items: rows(25), total: 100 }));
    const { result, rerender } = renderHook(({ s }) => usePagedQuery(fetcher, { filters: { status: s } }), { initialProps: { s: 'OPEN' } });
    await waitFor(() => expect(result.current.loading).toBe(false));
    act(() => result.current.setPage(3));
    await waitFor(() => expect(fetcher).toHaveBeenLastCalledWith(expect.objectContaining({ page: 3 })));
    await waitFor(() => expect(result.current.loading).toBe(false));
    fetcher.mockClear();
    rerender({ s: 'CLOSED' });
    await waitFor(() => expect(result.current.loading).toBe(false));
    expect(fetcher).toHaveBeenCalledTimes(1);
    expect(fetcher).toHaveBeenCalledWith({ status: 'CLOSED', page: 1, limit: 25, pageSize: 25 });
    expect(result.current.page).toBe(1);
  });

  it('cambiar el tamaño de página vuelve a la página 1', async () => {
    const fetcher = vi.fn(async (_p: PagedParams): Promise<PagedResult<Row>> => ({ items: rows(10), total: 100 }));
    const { result } = renderHook(() => usePagedQuery(fetcher, { defaultPageSize: 10 }));
    await waitFor(() => expect(result.current.loading).toBe(false));
    act(() => result.current.tableProps.pagination.onChange(4, 10));
    await waitFor(() => expect(result.current.page).toBe(4));
    act(() => result.current.tableProps.pagination.onChange(1, 50));
    await waitFor(() => expect(fetcher).toHaveBeenLastCalledWith({ page: 1, limit: 50, pageSize: 50 }));
    expect(result.current.pageSize).toBe(50);
  });

  it('aplica debounce a la búsqueda, la recorta y omite q vacío', async () => {
    vi.useFakeTimers();
    const fetcher = vi.fn(async (_p: PagedParams): Promise<PagedResult<Row>> => ({ items: [], total: 0 }));
    const { result } = renderHook(() => usePagedQuery(fetcher, { debounceMs: 300 }));
    await act(async () => {});
    expect(fetcher).toHaveBeenCalledTimes(1);
    act(() => result.current.setSearch('po'));
    act(() => result.current.setSearch('pollo '));
    expect(result.current.search).toBe('pollo ');
    await act(async () => {
      vi.advanceTimersByTime(299);
    });
    expect(fetcher).toHaveBeenCalledTimes(1);
    await act(async () => {
      vi.advanceTimersByTime(1);
    });
    expect(fetcher).toHaveBeenCalledTimes(2);
    expect(fetcher).toHaveBeenLastCalledWith({ page: 1, limit: 25, pageSize: 25, q: 'pollo' });
    act(() => result.current.setSearch('  '));
    await act(async () => {
      vi.advanceTimersByTime(300);
    });
    expect(fetcher).toHaveBeenLastCalledWith({ page: 1, limit: 25, pageSize: 25 });
  });

  it('descarta respuestas viejas que llegan tarde', async () => {
    const first = deferred<PagedResult<Row>>();
    const second = deferred<PagedResult<Row>>();
    const fetcher = vi.fn().mockReturnValueOnce(first.promise).mockReturnValueOnce(second.promise);
    const { result, rerender } = renderHook(({ s }) => usePagedQuery<Row>(fetcher, { filters: { s } }), { initialProps: { s: 'a' } });
    rerender({ s: 'b' });
    await waitFor(() => expect(fetcher).toHaveBeenCalledTimes(2));
    await act(async () => second.resolve({ items: rows(1, 200), total: 1 }));
    await act(async () => first.resolve({ items: rows(1, 100), total: 1 }));
    expect(result.current.items).toEqual([{ id: 200 }]);
    expect(result.current.loading).toBe(false);
  });

  it('expone el error y reintenta con reload', async () => {
    const fetcher = vi
      .fn()
      .mockRejectedValueOnce({ response: { data: { message: 'Sin permiso' } } })
      .mockResolvedValueOnce({ items: rows(1), total: 1 });
    const { result } = renderHook(() => usePagedQuery<Row>(fetcher));
    await waitFor(() => expect(result.current.error).toBe('Sin permiso'));
    act(() => result.current.tableProps.onRetry());
    await waitFor(() => expect(result.current.items).toEqual(rows(1)));
    expect(result.current.error).toBeNull();
  });

  it('retrocede si la página quedó vacía más allá del final', async () => {
    const fetcher = vi.fn(async (p: PagedParams): Promise<PagedResult<Row>> => (p.page === 3 ? { items: [], total: 30 } : { items: rows(5), total: 30 }));
    const { result } = renderHook(() => usePagedQuery(fetcher, { defaultPageSize: 25 }));
    await waitFor(() => expect(result.current.loading).toBe(false));
    act(() => result.current.setPage(3));
    await waitFor(() => expect(result.current.page).toBe(2));
    await waitFor(() => expect(result.current.loading).toBe(false));
    expect(result.current.items).toHaveLength(5);
  });

  it('no pide mientras enabled es false', async () => {
    const fetcher = vi.fn(async (): Promise<PagedResult<Row>> => ({ items: [], total: 0 }));
    const { rerender } = renderHook(({ on }) => usePagedQuery(fetcher, { enabled: on }), { initialProps: { on: false } });
    await act(async () => {});
    expect(fetcher).not.toHaveBeenCalled();
    rerender({ on: true });
    await waitFor(() => expect(fetcher).toHaveBeenCalledTimes(1));
  });
});
