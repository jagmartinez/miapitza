// @vitest-environment jsdom
import { render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter } from 'react-router-dom';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({ api: { get: vi.fn() }, showError: vi.fn() }));

vi.mock('../../services/api', () => ({ default: mocks.api }));
vi.mock('../../context/ToastContext', () => ({
    useAppToast: () => ({ success: vi.fn(), error: mocks.showError, warning: vi.fn(), info: vi.fn() }),
}));

import SupplierPriceIntelModal from './SupplierPriceIntelModal';

const summary = {
    period: { dateFrom: null, dateTo: null },
    kpis: {
        totalSpend: 500, previousSpend: 400, spendChangePct: 25, paretoProducts: 1, productsCount: 2,
        weightedInflationPct: 20, productsWithTrend: 1, potentialSavings: 60, savingsPctOfSpend: 12,
        productsWithSavings: 1, productsAboveThreshold: 1, threshold: 10,
    },
    products: [
        {
            productId: 10, productName: 'Harina', productSku: 'H-1', unit: 'g', purchases: 3, quantity: 40, spend: 450,
            sharePct: 90, cumulativeSharePct: 90, paretoClass: 'A', lastPrice: 12, lastDate: '2026-11-01T12:00:00Z',
            lastSupplierId: 1, lastSupplierName: 'Proveedor A', firstPrice: 10, avgPrice: 11.25, minPrice: 10, maxPrice: 12,
            varVsAvgPct: 6.67, inflationPct: 20, volatilityPct: 7.42,
            cheapestSupplier: { supplierId: 2, supplierName: 'Proveedor B', price: 10.5, date: '2026-10-15T12:00:00Z' },
            bestAlternative: { supplierId: 2, supplierName: 'Proveedor B', price: 10.5, date: '2026-10-15T12:00:00Z' },
            potentialSavings: 60, alerts: { strongIncrease: true, pricierThanAlternative: true },
        },
        {
            productId: 20, productName: 'Aceite', productSku: null, unit: 'ml', purchases: 1, quantity: 10, spend: 50,
            sharePct: 10, cumulativeSharePct: 100, paretoClass: 'B', lastPrice: 0.0045, lastDate: '2026-10-01T12:00:00Z',
            lastSupplierId: 1, lastSupplierName: 'Proveedor A', firstPrice: 0.0045, avgPrice: 0.0045, minPrice: 0.0045, maxPrice: 0.0045,
            varVsAvgPct: null, inflationPct: null, volatilityPct: null,
            cheapestSupplier: { supplierId: 1, supplierName: 'Proveedor A', price: 0.0045, date: '2026-10-01T12:00:00Z' },
            bestAlternative: null, potentialSavings: null, alerts: { strongIncrease: false, pricierThanAlternative: false },
        },
    ],
};

const renderModal = (supplier: { id: number; name: string } | null = { id: 5, name: 'Proveedor A' }) =>
    render(<MemoryRouter><SupplierPriceIntelModal isOpen supplier={supplier} onClose={vi.fn()} /></MemoryRouter>);

beforeEach(() => {
    vi.clearAllMocks();
    mocks.api.get.mockImplementation((url: string) => {
        if (url.endsWith('/summary')) return Promise.resolve({ data: { success: true, data: summary } });
        if (url.endsWith('/export')) return Promise.resolve({ data: new Blob(['x']), headers: { 'content-disposition': 'attachment; filename="Historial.xlsx"' } });
        if (url === '/suppliers/5/price-history/rows') return Promise.resolve({ data: { success: true, data: [
            { itemId: 1, productName: 'Harina', productSku: 'H-1', unitCost: 12, unit: 'g', quantity: 20, subtotal: 240, date: '2026-11-01T12:00:00Z', purchaseOrderId: 33, variationPct: 20 },
        ] } });
        return Promise.resolve({ data: { data: [] } });
    });
});

describe('SupplierPriceIntelModal', () => {
    it('pide el resumen al servidor con período por defecto y muestra KPIs con contexto', async () => {
        renderModal();
        const spend = await screen.findByRole('region', { name: 'Gasto del período' });
        expect(mocks.api.get).toHaveBeenCalledWith('/suppliers/5/price-history/summary', expect.objectContaining({
            params: expect.objectContaining({ dateFrom: expect.stringMatching(/^\d{4}-\d{2}-\d{2}$/), dateTo: expect.any(String), threshold: 10 }),
        }));
        expect(spend).toHaveTextContent('+25.0 % vs período anterior');
        expect(spend).toHaveTextContent('1 de 2 productos concentran el 80 %');
        expect(screen.getByRole('region', { name: 'Inflación ponderada de precios' })).toHaveTextContent('+20.0 %');
        expect(screen.getByRole('region', { name: 'Ahorro potencial' })).toHaveTextContent('12.0 % del gasto');
        expect(screen.getByRole('region', { name: 'Productos con alza > 10 %' })).toHaveTextContent('de 2 productos comprados');
    });

    it('tabla por producto con alertas, alternativa y precios sub-centavo', async () => {
        renderModal();
        const table = await screen.findByRole('table', { name: 'Indicadores de precio por producto' });
        await within(table).findByText('Harina');
        expect(within(table).getByText('Alza fuerte')).toBeInTheDocument();
        expect(within(table).getByText('Hay más barato')).toBeInTheDocument();
        expect(within(table).getByText('Proveedor B')).toBeInTheDocument();
        expect(within(table).getByText('Sin alternativa')).toBeInTheDocument();
        expect(within(table).getAllByText(/0\.0045/).length).toBeGreaterThan(0);
    });

    it('carga el detalle de compras solo al abrir su pestaña', async () => {
        renderModal();
        await screen.findByRole('table', { name: 'Indicadores de precio por producto' });
        expect(mocks.api.get).not.toHaveBeenCalledWith('/suppliers/5/price-history/rows', expect.anything());
        await userEvent.click(screen.getByRole('tab', { name: 'Compras' }));
        const table = await screen.findByRole('table', { name: 'Historial de precios' });
        expect(await within(table).findByText('#33')).toBeInTheDocument();
        expect(within(table).getByText('+20.0 %')).toBeInTheDocument();
        // Endpoint con scope de sucursal y el mismo período que el resumen.
        expect(mocks.api.get).toHaveBeenCalledWith('/suppliers/5/price-history/rows', expect.objectContaining({
            params: expect.objectContaining({ dateFrom: expect.stringMatching(/^\d{4}-\d{2}-\d{2}$/) }),
        }));
    });

    it('borrar una fecha vuelve al período por defecto (nunca consulta sin límite)', async () => {
        renderModal();
        await screen.findByRole('table', { name: 'Indicadores de precio por producto' });
        const from = screen.getByLabelText('Desde') as HTMLInputElement;
        const initial = from.value;
        await userEvent.clear(from);
        expect(from.value).toBe(initial);
    });

    it('exporta a Excel con los mismos filtros', async () => {
        const createObjectURL = vi.fn(() => 'blob:x');
        Object.assign(window.URL, { createObjectURL, revokeObjectURL: vi.fn() });
        renderModal(null);
        await screen.findByRole('region', { name: 'Gasto del período' });
        await userEvent.click(screen.getByRole('button', { name: /Exportar Excel/ }));
        await waitFor(() => expect(mocks.api.get).toHaveBeenCalledWith('/suppliers/price-intel/export', expect.objectContaining({
            responseType: 'blob',
            params: expect.objectContaining({ threshold: 10 }),
        })));
        expect(createObjectURL).toHaveBeenCalled();
        // Vista global: sin pestaña de compras (el detalle está en el Excel).
        expect(screen.queryByRole('tab', { name: 'Compras' })).not.toBeInTheDocument();
    });
});
