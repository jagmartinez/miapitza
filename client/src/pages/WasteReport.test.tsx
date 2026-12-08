// @vitest-environment jsdom
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import WasteReport, { changeText, wastePctTone } from './WasteReport';

const mocks = vi.hoisted(() => ({ get: vi.fn(), post: vi.fn(), page: vi.fn() }));

vi.mock('../hooks/useAuth', () => ({ useAuth: () => ({ user: { id: 1, role: 'ADMIN', roles: ['ADMIN'] } }) }));
const toast = vi.hoisted(() => ({ success: () => undefined, error: () => undefined, warning: () => undefined, info: () => undefined }));
vi.mock('../context/ToastContext', () => ({ useAppToast: () => toast }));
vi.mock('../services/notify', () => ({ notifyError: vi.fn() }));
vi.mock('../components/ProductAsyncSelect', () => ({ default: () => <div data-testid="product-select" /> }));
vi.mock('../services/api', () => ({
  default: { get: (...a: unknown[]) => mocks.get(...a), post: (...a: unknown[]) => mocks.post(...a) },
  branchesAPI: { getAll: () => Promise.resolve({ data: { data: [{ id: 1, name: 'Centro' }] } }) },
  categoriesAPI: { getAll: () => Promise.resolve({ data: { data: [{ id: 3, name: 'Secos' }] } }) },
  unitsAPI: { getProductUnits: () => Promise.resolve({ data: { data: [] } }) },
}));
vi.mock('../services/productionPaged', () => ({ fetchWasteReportPage: (...a: unknown[]) => mocks.page(...a) }));

const pageResult = {
  items: [
    { id: 1, date: '2026-07-10T18:00:00.000Z', product: 'Harina', category: 'Secos', quantity: 2, unit: 'kg', cost: 40, reason: 'Deterioro', warehouse: 'Central', user: 'Ana', entryType: 'WASTE' },
  ],
  total: 1,
  extra: {
    summary: { totalEntries: 1, reversedEntries: 0, totalCost: 40, quantities: [] },
    byReason: [],
    byProduct: [{ productId: 1, product: 'Harina', category: 'Secos', unit: 'kg', count: 1, quantity: 2, cost: 40 }],
    byUser: [{ userId: 7, user: 'Ana', count: 1, cost: 40 }],
    analytics: {
      outboundCost: 800, wastePct: 5, previous: { totalCost: 20, outboundCost: 500, wastePct: 4 }, changePct: 100,
      topReason: { reason: 'Deterioro', count: 1, cost: 40, sharePct: 100 },
      reasons: [{ reason: 'Deterioro', count: 1, cost: 40 }],
      trend: [{ date: '2026-07-10', cost: 40, entries: 1 }],
    },
  },
};

describe('WasteReport', () => {
  beforeEach(() => {
    mocks.get.mockReset().mockImplementation((url: string) => {
      if (url === '/warehouses') return Promise.resolve({ data: { data: [{ id: 2, name: 'Central', branchId: 1 }] } });
      if (url === '/advanced/waste/reasons') return Promise.resolve({ data: { data: ['Deterioro', 'Caducidad'] } });
      return Promise.resolve({ data: new Blob(['x']), headers: {} });
    });
    mocks.page.mockReset().mockResolvedValue(pageResult);
  });

  it('muestra KPIs con contexto, desgloses y detalle del período', async () => {
    render(<MemoryRouter><WasteReport /></MemoryRouter>);
    const cost = await screen.findByRole('region', { name: 'Costo de merma' });
    expect(cost).toHaveTextContent('+100.00 % frente al período anterior');
    expect(screen.getByRole('region', { name: 'Merma sobre consumo' })).toHaveTextContent('5.00 %');
    expect(screen.getByRole('region', { name: 'Merma sobre consumo' })).toHaveTextContent('de consumo de insumos comprados (ventas y producción; sin la merma, intermedios ni traslados');
    expect(screen.getByRole('region', { name: 'Motivo principal' })).toHaveTextContent('Deterioro');
    expect(screen.getByRole('region', { name: 'Merma por producto' })).toBeInTheDocument();
    expect(screen.getByRole('table', { name: 'Merma por responsable' })).toHaveTextContent('Ana');
    expect(screen.getByRole('table', { name: 'Detalle de mermas' })).toHaveTextContent('Harina');
  });

  it('envía los filtros al servidor y filtra por el motivo principal', async () => {
    render(<MemoryRouter><WasteReport /></MemoryRouter>);
    fireEvent.click(await screen.findByRole('button', { name: 'Filtrar por este motivo' }));
    await waitFor(() => expect(mocks.page).toHaveBeenLastCalledWith(expect.objectContaining({ reason: 'Deterioro' })));
  });

  it('exporta a Excel con los filtros activos', async () => {
    const createObjectURL = vi.fn(() => 'blob:x');
    Object.assign(window.URL, { createObjectURL, revokeObjectURL: vi.fn() });
    render(<MemoryRouter><WasteReport /></MemoryRouter>);
    fireEvent.click(await screen.findByRole('button', { name: 'Exportar Excel' }));
    await waitFor(() => expect(mocks.get).toHaveBeenCalledWith(
      '/advanced/waste/report/export',
      expect.objectContaining({ responseType: 'blob', params: expect.objectContaining({ startDate: expect.any(String) }) }),
    ));
  });

  it('abre el registro de merma desde la cabecera', async () => {
    render(<MemoryRouter><WasteReport /></MemoryRouter>);
    fireEvent.click((await screen.findAllByRole('button', { name: 'Registrar merma' }))[0]);
    expect(await screen.findByLabelText(/Cantidad/)).toBeInTheDocument();
  });

  it('tonos y texto de comparación', () => {
    expect(wastePctTone(1.5)).toBe('success');
    expect(wastePctTone(3)).toBe('warning');
    expect(wastePctTone(6)).toBe('danger');
    expect(changeText(null, null, String)).toBe('Sin período anterior comparable.');
    expect(changeText(-25, 100, (n) => `C$ ${n}`)).toBe('-25.00 % frente al período anterior (C$ 100).');
  });
});
