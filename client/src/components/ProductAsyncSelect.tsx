import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { AppSelect, type Opt } from '@/ui';
import api from '../services/api';
import type { Product, ProductType } from '../types';
import { normalizePaged } from '../hooks/usePagedQuery';

/**
 * Selector de producto con búsqueda en el servidor (GET /products?search=&limit=20).
 * Reemplaza los lookups que cargaban el catálogo con limit 500/1000 y truncaban en silencio.
 *
 *   <ProductAsyncSelect value={form.productId} onChange={(id, p) => set({ productId: id, unit: p?.unit })} type={['INGREDIENT', 'BOTH']} />
 *
 * - El seleccionado se muestra aunque no esté en los resultados: usa `selectedLabel` si el caller ya
 *   conoce el nombre; si no, lo resuelve con GET /products?ids=… (agrupado y en caché por id).
 * - Cambiar filtros (type/active/warehouseId/categoryId) reinicia las opciones.
 */
export interface ProductAsyncSelectProps {
  value: number | null;
  onChange: (id: number | null, product: Product | null) => void;
  placeholder?: string;
  /** Uno o varios tipos (el servidor acepta type=A,B). */
  type?: ProductType | ProductType[];
  /** Default true. `null` no filtra por estado. */
  active?: boolean | null;
  /** Solo productos con existencia registrada en esa bodega. */
  warehouseId?: number | null;
  categoryId?: number | null;
  /**
   * Ids que no deben ofrecerse (p. ej. ya agregados al documento). El seleccionado actual sí se muestra.
   * Se filtra en el cliente sobre los 20 resultados; pasa solo los ids de las OTRAS filas (cambiar la
   * lista remonta el selector).
   */
  excludeIds?: number[];
  /** Nombre ya conocido del seleccionado: evita pedirlo al servidor. */
  selectedLabel?: string;
  /** Texto de cada opción. Default: nombre; el SKU va como descripción. */
  formatLabel?: (product: Product) => string;
  /** Resultados por búsqueda. Default 20. */
  pageSize?: number;
  inputId?: string;
  'aria-label'?: string;
  'aria-invalid'?: boolean | 'true' | 'false';
  'aria-describedby'?: string;
  invalid?: boolean;
  isDisabled?: boolean;
  isClearable?: boolean;
  size?: 'sm' | 'md';
  menuPlacement?: 'auto' | 'top' | 'bottom';
  noOptionsText?: string;
}

type ProductOpt = Opt<number>;

// Caché de módulo id -> producto para mostrar seleccionados sin repetir peticiones.
const productCache = new Map<number, Product>();
let pendingIds = new Set<number>();
let pendingWaiters: Array<() => void> = [];
let flushTimer: ReturnType<typeof setTimeout> | null = null;

// Peticiones de lista compartidas por clave de params (30 s): 30 filas con el mismo filtro = 1 petición.
const LIST_TTL_MS = 30_000;
const listRequests = new Map<string, { at: number; promise: Promise<Product[]> }>();

function fetchProductList(params: Record<string, unknown>, skipOfflineCache: boolean): Promise<Product[]> {
  const key = JSON.stringify(params);
  const now = Date.now();
  const hit = listRequests.get(key);
  if (hit && now - hit.at < LIST_TTL_MS) return hit.promise;
  const promise = api.get('/products', { params, skipOfflineCache }).then((res) => {
    const items = normalizePaged<Product>(res.data).items;
    items.forEach((p) => productCache.set(p.id, p));
    return items;
  });
  listRequests.set(key, { at: now, promise });
  promise.catch(() => listRequests.delete(key));
  return promise;
}

/** Solo para tests. */
export function clearProductSelectCache() {
  productCache.clear();
  listRequests.clear();
  pendingIds = new Set();
  pendingWaiters = [];
  if (flushTimer) clearTimeout(flushTimer);
  flushTimer = null;
}

async function flushPending() {
  flushTimer = null;
  const ids = Array.from(pendingIds);
  const waiters = pendingWaiters;
  pendingIds = new Set();
  pendingWaiters = [];
  try {
    const res = await api.get('/products', { params: { ids: ids.join(','), page: 1, limit: Math.min(500, ids.length) } });
    for (const p of normalizePaged<Product>(res.data).items) productCache.set(p.id, p);
  } catch {
    // Sin etiqueta: el selector muestra "Producto #id".
  } finally {
    waiters.forEach((w) => w());
  }
}

/** Resuelve productos por id, agrupando las peticiones del mismo tick (una tabla de 30 filas = 1 petición). */
function resolveProduct(id: number): Promise<Product | undefined> {
  const hit = productCache.get(id);
  if (hit) return Promise.resolve(hit);
  return new Promise((resolve) => {
    pendingIds.add(id);
    pendingWaiters.push(() => resolve(productCache.get(id)));
    if (!flushTimer) flushTimer = setTimeout(() => void flushPending(), 0);
  });
}

export function ProductAsyncSelect({
  value,
  onChange,
  placeholder = 'Buscar producto…',
  type,
  active = true,
  warehouseId,
  categoryId,
  excludeIds,
  selectedLabel,
  formatLabel,
  pageSize = 20,
  noOptionsText = 'Sin productos',
  ...rest
}: ProductAsyncSelectProps) {
  const toOpt = useCallback(
    (p: Product): ProductOpt => ({ value: p.id, label: formatLabel ? formatLabel(p) : p.name, description: p.sku || undefined }),
    [formatLabel],
  );

  const types = type == null ? '' : Array.isArray(type) ? type.join(',') : type;
  const filterKey = JSON.stringify({ types, active, warehouseId: warehouseId ?? null, categoryId: categoryId ?? null, pageSize });
  const excludeKey = (excludeIds ?? []).join(',');
  const latest = useRef(value);
  latest.current = value;

  const loadOptions = useCallback(
    async (q: string): Promise<ProductOpt[]> => {
      const search = q.trim();
      const params: Record<string, unknown> = { page: 1, limit: pageSize };
      if (search) params.search = search;
      if (types) params.type = types;
      if (active != null) params.active = active;
      if (warehouseId) params.warehouseId = warehouseId;
      if (categoryId) params.categoryId = categoryId;
      // Cada término de búsqueda no se guarda en la caché offline (solo la lista inicial).
      const items = await fetchProductList(params, Boolean(search));
      const exclude = new Set(excludeKey ? excludeKey.split(',').map(Number) : []);
      return items.filter((p) => !exclude.has(p.id) || p.id === latest.current).map(toOpt);
    },
    // filterKey resume types/active/warehouseId/categoryId/pageSize.
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [filterKey, excludeKey, toOpt],
  );

  // Etiqueta del seleccionado: selectedLabel > caché > petición agrupada.
  const [resolved, setResolved] = useState<{ id: number; product?: Product } | null>(null);
  useEffect(() => {
    if (value == null || selectedLabel || productCache.has(value)) return;
    let alive = true;
    void resolveProduct(value).then((product) => {
      if (alive && latest.current === value) setResolved({ id: value, product });
    });
    return () => {
      alive = false;
    };
  }, [value, selectedLabel]);

  const selected = useMemo<ProductOpt | null>(() => {
    if (value == null) return null;
    const cached = productCache.get(value) ?? (resolved?.id === value ? resolved.product : undefined);
    if (selectedLabel) return { value, label: selectedLabel, description: cached?.sku || undefined };
    if (cached) return toOpt(cached);
    return { value, label: resolved?.id === value ? `Producto #${value}` : 'Cargando…' };
  }, [value, selectedLabel, resolved, toOpt]);

  return (
    <AppSelect<number>
      // Remontar al cambiar filtros: AsyncSelect guarda en caché las opciones por término.
      key={`${filterKey}|${excludeKey}`}
      {...rest}
      kind="async"
      placeholder={placeholder}
      noOptionsText={noOptionsText}
      loadOptions={loadOptions}
      value={selected}
      onChange={(o) => onChange(o ? o.value : null, o ? productCache.get(o.value) ?? null : null)}
    />
  );
}

export default ProductAsyncSelect;
