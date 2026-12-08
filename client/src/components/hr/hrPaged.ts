import { useEffect, useRef, useState } from 'react';
import type { PagedResult } from '../../hooks/usePagedQuery';

/** Lista de RH ya normalizada por su cliente (`{ items, pagination? }`). */
interface HrListLike<T> {
  items: T[];
  pagination?: { total: number };
}

/** Convierte la lista de un cliente de RH al resultado que espera `usePagedQuery`. */
export function hrPaged<T>(list: HrListLike<T>): PagedResult<T> {
  return { items: list.items, total: list.pagination?.total ?? list.items.length };
}

/**
 * Total del servidor para un filtro (p. ej. pendientes por estado) pidiendo una sola fila.
 * Sirve para los contadores de pestañas sin descargar la lista completa.
 */
export async function hrCount(load: (params: { page: number; limit: number }) => Promise<HrListLike<unknown>>): Promise<number> {
  const list = await load({ page: 1, limit: 1 });
  return list.pagination?.total ?? list.items.length;
}

/**
 * Contadores de pestañas resueltos en el servidor. `depsKey` agrupa los filtros que afectan a los
 * conteos; `reloadTick` fuerza una nueva consulta tras una mutación. Un conteo fallido queda sin valor.
 */
export function useHrCounts<K extends string>(
  loaders: Record<K, () => Promise<number>>,
  depsKey: string,
  reloadTick = 0,
  enabled = true,
): Partial<Record<K, number>> {
  const [counts, setCounts] = useState<Partial<Record<K, number>>>({});
  const loadersRef = useRef(loaders);
  loadersRef.current = loaders;

  useEffect(() => {
    if (!enabled) return;
    let cancelled = false;
    const entries = Object.entries(loadersRef.current) as Array<[K, () => Promise<number>]>;
    void Promise.all(entries.map(([key, load]) => load().then((value) => [key, value] as const, () => [key, undefined] as const)))
      .then((results) => {
        if (cancelled) return;
        const next: Partial<Record<K, number>> = {};
        results.forEach(([key, value]) => { if (value !== undefined) next[key] = value; });
        setCounts(next);
      });
    return () => { cancelled = true; };
  }, [depsKey, reloadTick, enabled]);

  return counts;
}
