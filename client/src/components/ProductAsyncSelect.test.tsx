// @vitest-environment jsdom
import { render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { ProductAsyncSelect, clearProductSelectCache } from './ProductAsyncSelect';

const get = vi.hoisted(() => vi.fn());
vi.mock('../services/api', () => ({ default: { get } }));

const product = (id: number, name: string, sku?: string) => ({ id, name, sku, unit: 'kg', type: 'INGREDIENT', active: true, cost: 1, minStock: 0 });
const page = (items: unknown[], total = items.length) => ({ data: { success: true, data: items, pagination: { page: 1, limit: 20, pageSize: 20, total, totalPages: 1 } } });

describe('ProductAsyncSelect', () => {
  beforeEach(() => {
    clearProductSelectCache();
    get.mockReset();
  });

  it('busca en el servidor con filtros y devuelve id y producto', async () => {
    get.mockImplementation(async (_url: string, cfg: { params: Record<string, unknown> }) =>
      cfg.params.search === 'que' ? page([product(7, 'Queso mozzarella', 'QM-1')]) : page([product(1, 'Arroz')]),
    );
    const onChange = vi.fn();
    render(<ProductAsyncSelect aria-label="Producto" value={null} onChange={onChange} type={['INGREDIENT', 'BOTH']} warehouseId={3} />);
    const box = screen.getByRole('combobox', { name: 'Producto' });
    await userEvent.click(box);
    await userEvent.type(box, 'que');
    await userEvent.click(await screen.findByText('Queso mozzarella'));
    expect(onChange).toHaveBeenCalledWith(7, expect.objectContaining({ id: 7, name: 'Queso mozzarella' }));
    expect(get).toHaveBeenCalledWith('/products', {
      params: { page: 1, limit: 20, search: 'que', type: 'INGREDIENT,BOTH', active: true, warehouseId: 3 },
      skipOfflineCache: true,
    });
  });

  it('muestra el seleccionado aunque no esté en la página, agrupando ids', async () => {
    get.mockImplementation(async (_url: string, cfg: { params: Record<string, unknown> }) =>
      cfg.params.ids ? page([product(41, 'Harina'), product(42, 'Sal')]) : page([]),
    );
    render(
      <>
        <ProductAsyncSelect aria-label="A" value={41} onChange={() => {}} />
        <ProductAsyncSelect aria-label="B" value={42} onChange={() => {}} />
      </>,
    );
    expect(await screen.findByText('Harina')).toBeInTheDocument();
    expect(await screen.findByText('Sal')).toBeInTheDocument();
    const byIds = get.mock.calls.filter(([, cfg]) => cfg.params.ids);
    expect(byIds).toHaveLength(1);
    expect(byIds[0][1].params).toEqual({ ids: '41,42', page: 1, limit: 2 });
  });

  it('usa selectedLabel sin pedir el producto', async () => {
    get.mockResolvedValue(page([]));
    render(<ProductAsyncSelect aria-label="P" value={9} selectedLabel="Tomate" onChange={() => {}} />);
    expect(screen.getByText('Tomate')).toBeInTheDocument();
    await waitFor(() => expect(get).toHaveBeenCalled()); // opciones por defecto
    expect(get.mock.calls.some(([, cfg]) => cfg.params.ids)).toBe(false);
  });

  it('varias instancias con los mismos filtros comparten la petición inicial', async () => {
    get.mockResolvedValue(page([product(1, 'Arroz')]));
    render(
      <>
        <ProductAsyncSelect aria-label="A" value={null} onChange={() => {}} />
        <ProductAsyncSelect aria-label="B" value={null} onChange={() => {}} />
        <ProductAsyncSelect aria-label="C" value={null} onChange={() => {}} />
      </>,
    );
    await waitFor(() => expect(get).toHaveBeenCalled());
    await new Promise((r) => setTimeout(r, 400));
    expect(get.mock.calls.filter(([, cfg]) => !cfg.params.ids)).toHaveLength(1);
  });

  it('excluye ids ya usados', async () => {
    get.mockResolvedValue(page([product(1, 'Arroz'), product(2, 'Frijol')]));
    render(<ProductAsyncSelect aria-label="P" value={null} excludeIds={[1]} onChange={() => {}} />);
    await userEvent.click(screen.getByRole('combobox', { name: 'P' }));
    expect(await screen.findByText('Frijol')).toBeInTheDocument();
    expect(screen.queryByText('Arroz')).toBeNull();
  });
});
