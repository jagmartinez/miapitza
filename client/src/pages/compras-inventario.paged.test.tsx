// @vitest-environment jsdom
import { render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter } from 'react-router-dom';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const paged = <T,>(data: T[], extra: Record<string, unknown> = {}, total = data.length) => Promise.resolve({
    data: { success: true, data, pagination: { page: 1, limit: 25, pageSize: 25, total, totalPages: Math.ceil(total / 25) }, ...extra },
});
const ok = <T,>(data: T) => Promise.resolve({ data: { success: true, data } });

const mocks = vi.hoisted(() => ({
    api: { get: vi.fn() },
    suppliersAPI: { getAll: vi.fn(), getPriceHistory: vi.fn(), create: vi.fn(), update: vi.fn(), delete: vi.fn() },
    settingsAPI: { getAll: vi.fn() },
    warehousesAPI: { getAll: vi.fn() },
    productsAPI: { getAll: vi.fn() },
    reportsAPI: { getKardex: vi.fn(), exportKardex: vi.fn() },
}));

vi.mock('../services/api', () => ({
    default: mocks.api,
    suppliersAPI: mocks.suppliersAPI,
    settingsAPI: mocks.settingsAPI,
    warehousesAPI: mocks.warehousesAPI,
    productsAPI: mocks.productsAPI,
    reportsAPI: mocks.reportsAPI,
}));
vi.mock('../hooks/useAuth', () => ({ useAuth: () => ({ user: { id: 1, roles: ['SUPERADMIN'] } }) }));
vi.mock('../context/ConfirmContext', () => ({ useConfirmDialog: () => ({ confirm: vi.fn().mockResolvedValue(true) }) }));
vi.mock('../context/ToastContext', () => ({ useAppToast: () => ({ success: vi.fn(), error: vi.fn(), warning: vi.fn(), info: vi.fn() }) }));

import Suppliers from './Suppliers';
import Kardex from './Kardex';
import { clearProductSelectCache } from '../components/ProductAsyncSelect';

beforeEach(() => {
    vi.clearAllMocks();
    clearProductSelectCache();
    mocks.settingsAPI.getAll.mockReturnValue(ok({}));
    mocks.warehousesAPI.getAll.mockReturnValue(ok([{ id: 2, name: 'Central' }]));
});

describe('Suppliers: paginación en el servidor', () => {
    it('pide página y búsqueda al servidor y no filtra en el cliente', async () => {
        mocks.suppliersAPI.getAll.mockReturnValue(paged([{ id: 1, name: 'Lácteos del Norte', supplyType: 'Lácteos' }], {}, 60));
        mocks.api.get.mockImplementation(() => paged([{ id: 1, name: 'Lácteos del Norte', supplyType: 'Lácteos' }], {}, 1));
        render(<MemoryRouter><Suppliers /></MemoryRouter>);
        const table = await screen.findByRole('table', { name: 'Listado de proveedores' });
        expect(within(table).getByText('Lácteos del Norte')).toBeInTheDocument();
        expect(mocks.suppliersAPI.getAll).toHaveBeenCalledWith(expect.objectContaining({ page: 1, limit: 25 }));
        await userEvent.type(screen.getByRole('searchbox', { name: 'Buscar proveedor' }), 'zzz');
        await waitFor(() => expect(mocks.api.get).toHaveBeenCalledWith('/suppliers', {
            params: expect.objectContaining({ q: 'zzz', page: 1 }),
            skipOfflineCache: true,
        }));
        // La fila que devuelve el servidor se muestra tal cual: el cliente no vuelve a filtrar por texto.
        expect(await within(table).findByText('Lácteos del Norte')).toBeInTheDocument();
    });
});

describe('Kardex: movimientos paginados', () => {
    it('preselecciona con limit=1 y pide la página del kardex con sus filtros', async () => {
        mocks.productsAPI.getAll.mockReturnValue(paged([{ id: 7, name: 'Harina', sku: 'H-1' }], {}, 300));
        mocks.api.get.mockImplementation((url: string) => {
            if (url === '/reports/kardex') {
                return paged([
                    { id: 51, date: '2026-11-02T12:00:00Z', type: 'IN', reference: 'OC-1', reason: '-', in: 3, out: null, balance: 8, unitCost: 1, totalCost: 3, balanceCost: 8, warehouse: 'Central', branch: '-', user: 'Ana' },
                ], {
                    product: { id: 7, name: 'Harina', sku: 'H-1', unit: 'kg' },
                    baseUnitAbbr: 'kg',
                    warehouse: null,
                    dateRange: { from: null, to: null },
                    openingBalance: { quantity: 5, cost: 5 },
                    pageOpeningBalance: { quantity: 5, cost: 5 },
                    closingBalance: { quantity: 40, cost: 40 },
                    totals: { totalIn: 35, totalOut: 0, netChange: 35 },
                }, 30);
            }
            return paged([]);
        });
        render(<MemoryRouter><Kardex /></MemoryRouter>);
        expect(await screen.findByRole('table', { name: 'Movimientos de kardex' })).toBeInTheDocument();
        expect(mocks.productsAPI.getAll).toHaveBeenCalledWith({ active: true, page: 1, limit: 1 });
        await waitFor(() => expect(mocks.api.get).toHaveBeenCalledWith('/reports/kardex', {
            params: expect.objectContaining({ productId: 7, page: 1, limit: 20, dateFrom: expect.any(String), dateTo: expect.any(String) }),
        }));
        // Totales del periodo completo (del servidor), no de la página.
        const summary = (await screen.findByText(/Saldo final/)).closest('p') as HTMLElement;
        expect(summary).toHaveTextContent(/Entradas\s*35/);
        expect(summary).toHaveTextContent(/Saldo final\s*40/);
    });
});
