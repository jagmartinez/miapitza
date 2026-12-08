interface PageMetadata {
  page: number;
  totalPages: number;
}

interface PageResult<T> {
  items: T[];
  pagination?: PageMetadata;
}

/**
 * Loads every server page of an HR list.
 *
 * Use it ONLY when a calculation needs the complete set (payroll KPIs, form catalogs such as
 * payroll rules/periods, exports). Visible tables must page on the server with `usePagedQuery`
 * + `DataTable` pagination mode 'server' instead of collecting everything and paging in memory.
 */
export async function collectAllPages<T>(
  loadPage: (page: number) => Promise<PageResult<T>>
): Promise<T[]> {
  const first = await loadPage(1);
  const totalPages = Math.max(1, first.pagination?.totalPages ?? 1);
  if (totalPages === 1) return first.items;

  const items = [...first.items];
  for (let page = 2; page <= totalPages; page += 1) {
    const result = await loadPage(page);
    items.push(...result.items);
  }
  return items;
}
