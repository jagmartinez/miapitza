// @vitest-environment jsdom
import { render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter } from 'react-router-dom';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import ProductionRecipes from './ProductionRecipes';

const mocks = vi.hoisted(() => ({ getAll: vi.fn(), getById: vi.fn(), get: vi.fn() }));

vi.mock('../hooks/useAuth', () => ({ useAuth: () => ({ user: { id: 1, role: 'ADMIN', roles: ['ADMIN'] } }) }));
vi.mock('../context/ConfirmContext', () => ({ useConfirmDialog: () => ({ confirm: vi.fn() }) }));
vi.mock('../context/ToastContext', () => ({ useAppToast: () => ({ error: vi.fn(), warning: vi.fn(), success: vi.fn() }) }));
vi.mock('../services/api', () => {
  const ok = (data: unknown) => Promise.resolve({ data: { success: true, data } });
  return {
    default: { get: (url: string, cfg?: unknown) => mocks.get(url, cfg) },
    productionRecipesAPI: { getAll: (params?: Record<string, unknown>) => mocks.getAll(params), getById: (id: number) => mocks.getById(id) },
    productsAPI: { getAll: () => ok([]) },
    unitsAPI: { getAll: () => ok([]) },
  };
});

const line = (componentProductId: number, componentName: string, totalCost: number) => ({
  componentProductId, componentName, componentType: 'INGREDIENT', unit: 'kg', baseUnit: 'kg', quantity: 1, baseQuantity: 1, unitCost: totalCost, totalCost,
});
const recipe = (id: number, productId: number, version: number, status: string, lines: ReturnType<typeof line>[] | null, componentIds: number[]) => ({
  id, companyId: 1, productId, name: '', version, status, yieldQuantity: 10, yieldUnitAbbreviation: 'kg', yieldUnitSource: 'RECIPE',
  product: { id: productId, name: `Producto ${productId}`, sku: `SKU${productId}`, type: 'INTERMEDIATE', unit: 'kg' },
  createdAt: '2026-11-01T00:00:00Z', updatedAt: '2026-11-01T00:00:00Z',
  components: componentIds.map((c) => ({ id: c, componentProductId: c, quantity: 1, componentProduct: { name: `Insumo ${c}`, unit: 'kg' } })),
  cost: lines ? { batchCost: lines.reduce((s, l) => s + l.totalCost, 0), yieldBaseQuantity: 10, yieldBaseUnit: 'kg', unitCost: lines.reduce((s, l) => s + l.totalCost, 0) / 10, lines } : null,
  costError: lines ? null : 'Unidad sin conversión',
});

describe('ProductionRecipes', () => {
  const v1 = recipe(1, 100, 1, 'INACTIVE', [line(1, 'Harina', 50), line(2, 'Aceite', 30)], [1, 2]);
  const v2 = { ...recipe(2, 100, 2, 'ACTIVE', [line(1, 'Harina', 50), line(2, 'Aceite', 60)], [1, 2]), previousVersion: { id: 1, version: 1, status: 'INACTIVE', cost: v1.cost, costError: null } };
  const parent = recipe(3, 200, 1, 'ACTIVE', [line(100, 'Masa', 20)], [100]);
  const broken = recipe(4, 300, 1, 'DRAFT', null, [1]);
  const all = [v1, v2, parent, broken];

  /** Simula GET /production-recipes paginado: estado y focus se filtran en el servidor; counts por estado. */
  const serverPage = (params: Record<string, unknown> = {}) => {
    let rows: Array<Record<string, unknown>> = all;
    if (params.focus === 'nocost') rows = [broken];
    if (params.focus === 'rising') rows = [v2];
    if (params.status) rows = rows.filter((r) => r.status === params.status);
    const counts: Record<string, number> = { all: all.length, ACTIVE: 2, DRAFT: 1, INACTIVE: 1 };
    return Promise.resolve({ data: { success: true, data: rows, counts, pagination: { page: 1, limit: 25, pageSize: 25, total: rows.length, totalPages: 1 } } });
  };

  beforeEach(() => {
    mocks.getAll.mockReset().mockImplementation(serverPage);
    mocks.get.mockReset().mockImplementation((url: string) => Promise.resolve({
      data: url === '/production-recipes/alerts' ? { success: true, data: { rising: 1, nocost: 1 } } : { success: true, data: [] },
    }));
    mocks.getById.mockReset().mockImplementation((id: number) => Promise.resolve({ data: { data: {
      ...all.find((r) => r.id === id),
      ...(id === 2 ? { usedIn: [{ id: 3, productId: 200, name: '', version: 1, status: 'ACTIVE', product: parent.product }] } : { usedIn: [] }),
    } } }));
  });

  it('muestra N/D en vez de 0 cuando una receta no tiene costo y ofrece el filtro de alertas de costo sin tarjetas', async () => {
    render(<MemoryRouter><ProductionRecipes /></MemoryRouter>);
    const table = await screen.findByRole('table', { name: 'Recetas de producción' });
    const brokenRow = (await within(table).findByText('Producto 300')).closest('tr') as HTMLElement;
    expect(within(brokenRow).getAllByText('Revisar UOM').length).toBeGreaterThan(0);
    expect(screen.queryByRole('region', { name: 'Recetas sin costo calculable' })).toBeNull();
    expect(screen.queryByRole('region', { name: 'Recetas activas con costo al alza' })).toBeNull();
    // Los conteos de alertas vienen del servidor (todo el catálogo), no de la página cargada.
    await userEvent.click(screen.getByLabelText('Filtrar por alerta de costo'));
    expect(await screen.findByText('Costo al alza (1)')).toBeInTheDocument();
    await userEvent.click(screen.getByText('Sin costo calculable (1)'));
    await waitFor(() => expect(within(table).queryByText('Producto 200')).toBeNull());
    expect(within(table).getByText('Producto 300')).toBeInTheDocument();
    expect(mocks.getAll).toHaveBeenLastCalledWith(expect.objectContaining({ focus: 'nocost', page: 1 }));
  });

  it('las pestañas de estado usan los conteos del servidor', async () => {
    render(<MemoryRouter><ProductionRecipes /></MemoryRouter>);
    const tabs = await screen.findByRole('tablist', { name: 'Filtrar recetas por estado' });
    expect(await within(tabs).findByRole('tab', { name: /Todas\s*4/ })).toBeInTheDocument();
    await userEvent.click(within(tabs).getByRole('tab', { name: /Activas\s*2/ }));
    await waitFor(() => expect(mocks.getAll).toHaveBeenLastCalledWith(expect.objectContaining({ status: 'ACTIVE' })));
  });

  it('el detalle abre en un modal sin partir la tabla, con las acciones en el pie', async () => {
    render(<MemoryRouter><ProductionRecipes /></MemoryRouter>);
    const table = await screen.findByRole('table', { name: 'Recetas de producción' });
    await within(table).findAllByText('Producto 100');
    const row = within(table).getAllByText('Producto 100').map((el) => el.closest('tr') as HTMLElement).find((tr) => within(tr).queryByText(/· v2/))!;
    await userEvent.click(within(row).getByText(/· v2/));
    const dialog = await screen.findByRole('dialog', { name: 'Producto 100' });
    await within(dialog).findByTestId('production-recipe-detail');
    // La lista conserva todas sus columnas (ya no hay maestro-detalle).
    expect(within(table).getByRole('columnheader', { name: /Rendimiento/ })).toBeInTheDocument();
    expect(within(table).getByRole('columnheader', { name: /Costo lote/ })).toBeInTheDocument();
    expect(within(dialog).getByText('SKU SKU100')).toBeInTheDocument();
    const footer = dialog.querySelector('.ui-fsm__footer') as HTMLElement;
    expect(within(footer).getByRole('button', { name: 'Nueva versión' })).toBeInTheDocument();
    await userEvent.click(within(footer).getByRole('button', { name: 'Cerrar' }));
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
  });

  it('el detalle avisa la variación contra la versión anterior, el insumo causante y dónde se usa', async () => {
    render(<MemoryRouter><ProductionRecipes /></MemoryRouter>);
    const table = await screen.findByRole('table', { name: 'Recetas de producción' });
    await within(table).findAllByText('Producto 100');
    const row = within(table).getAllByText('Producto 100').map((el) => el.closest('tr') as HTMLElement).find((tr) => within(tr).queryByText(/· v2/))!;
    await userEvent.click(within(row).getByText(/· v2/));
    const panel = await screen.findByTestId('production-recipe-detail');
    await waitFor(() => expect(within(panel).getByRole('status')).toHaveTextContent('subió'));
    expect(within(panel).getByRole('status')).toHaveTextContent('Aceite');
    expect(within(panel).getByText('Producto 200 · v1')).toBeInTheDocument();
    // Peso de cada insumo: Aceite 60 de 110.
    expect(within(panel).getByText('54.55 %')).toBeInTheDocument();
  });
});
