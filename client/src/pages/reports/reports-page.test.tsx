// @vitest-environment jsdom
import { render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter, Route, Routes } from 'react-router-dom';
import Reports from '../Reports';

const api = vi.hoisted(() => ({
    getSalesByCategory: vi.fn(),
    exportSalesByCategory: vi.fn(),
    getSalesByProduct: vi.fn(),
    branches: vi.fn(),
}));

vi.mock('../../services/api', () => ({
    branchesAPI: { getAll: api.branches },
    categoriesAPI: { getAll: vi.fn().mockResolvedValue({ data: { data: [{ id: 1, name: 'Bebidas' }] } }) },
    suppliersAPI: { getAll: vi.fn().mockResolvedValue({ data: { data: [] } }) },
    warehousesAPI: { getAll: vi.fn().mockResolvedValue({ data: { data: [] } }) },
    menuBrandsAPI: { getAll: vi.fn().mockResolvedValue({ data: { data: [] } }) },
    productionReportsAPI: {},
    reportsAPI: {
        getSalesByCategory: api.getSalesByCategory,
        getSalesByProduct: api.getSalesByProduct,
        exportSalesByCategory: api.exportSalesByCategory,
    },
}));

const renderAt = (path: string) =>
    render(
        <MemoryRouter initialEntries={[path]}>
            <Routes>
                <Route path="/reporteria" element={<Reports />} />
                <Route path="/reporteria/:reportId" element={<Reports />} />
            </Routes>
        </MemoryRouter>,
    );

beforeEach(() => {
    try { window.localStorage.clear(); } catch { /* sin almacenamiento */ }
    api.branches.mockResolvedValue({ data: { data: [{ id: 1, name: 'Centro' }] } });
    api.getSalesByCategory.mockResolvedValue({
        data: {
            data: {
                summary: { totalSales: 1500, totalCategories: 3 },
                items: [
                    { categoryName: 'Bebidas', unitsSold: 10, totalSales: 1000, percentOfTotal: 66.6667 },
                    { categoryName: 'Postres', unitsSold: 5, totalSales: 500, percentOfTotal: 33.3333 },
                    { categoryName: 'Sin dato', unitsSold: 1, totalSales: null, percentOfTotal: null },
                ],
            },
        },
    });
});

describe('Reports page', () => {
    it('sin reporte elegido muestra el catálogo lateral por grupo y un estado vacío', () => {
        renderAt('/reporteria');
        expect(screen.getByRole('heading', { level: 1, name: 'Reportería' })).toBeInTheDocument();
        const catalog = screen.getByRole('complementary', { name: 'Catálogo de reportes' });
        expect(within(catalog).getByRole('heading', { name: 'Inventario' })).toBeInTheDocument();
        expect(within(catalog).getByRole('heading', { name: 'Ventas' })).toBeInTheDocument();
        expect(screen.getAllByText('Elige un reporte').length).toBeGreaterThan(0);
    });

    it('el visor trae PageHeader, lectura rápida, gráfico, DataTable y marca N/D sin convertir a 0', async () => {
        renderAt('/reporteria/sales-by-category');
        expect(await screen.findByRole('heading', { level: 1, name: 'Ventas por Categoría' })).toBeInTheDocument();
        expect(await screen.findByRole('table', { name: 'Ventas por Categoría' })).toBeInTheDocument();
        expect(screen.getByRole('region', { name: 'Lectura rápida' })).toHaveTextContent('3 registros');
        expect(screen.getByRole('region', { name: 'Lectura rápida' })).toHaveTextContent('Bebidas');
        expect(screen.getByRole('region', { name: 'Lectura rápida' })).toHaveTextContent('1 fila sin dato');
        expect(screen.getByRole('region', { name: /Top 2 por/ })).toBeInTheDocument();
        expect(screen.getAllByText('N/D').length).toBeGreaterThan(0);
        // La paginación del DataTable existe y los números salen con 2 decimales.
        expect(screen.getByRole('navigation', { name: 'Paginación de Ventas por Categoría' })).toBeInTheDocument();
        expect(screen.getAllByText('66.67').length).toBeGreaterThan(0);
    });

    it('totales: conteos enteros sin decimales y montos con símbolo y 2 decimales', async () => {
        renderAt('/reporteria/sales-by-category');
        const totals = await screen.findByRole('region', { name: 'Totales del reporte' });
        const value = (label: string) => within(totals).getByText(label).nextElementSibling?.textContent;
        expect(value('Total Categorías')).toBe('3');
        expect(value('Ventas netas por lineas')).toMatch(/1,500\.00$/);
    });

    it('las vistas del grupo son pestañas bajo el encabezado y el buscador del catálogo trae icono', async () => {
        renderAt('/reporteria/sales-by-category');
        const tabs = await screen.findByRole('tablist', { name: 'Vista del reporte' });
        expect(within(tabs).getByRole('tab', { name: 'Categoría' })).toHaveAttribute('aria-selected', 'true');
        expect(within(tabs).getByRole('tab', { name: 'General' })).toBeInTheDocument();
        expect(screen.queryByRole('combobox', { name: 'Vista del reporte' })).not.toBeInTheDocument();
        const search = screen.getByRole('searchbox', { name: 'Buscar reportes' });
        expect(search.closest('.ui-input')?.querySelector('.ui-input__affix svg')).not.toBeNull();
    });

    it('el catálogo lateral se puede ocultar para liberar ancho y vuelve a mostrarse', async () => {
        renderAt('/reporteria/sales-by-category');
        await screen.findByRole('table', { name: 'Ventas por Categoría' });
        await userEvent.click(screen.getByRole('button', { name: 'Ocultar catálogo de reportes' }));
        expect(screen.queryByRole('complementary', { name: 'Catálogo de reportes' })).not.toBeInTheDocument();
        await userEvent.click(screen.getByRole('button', { name: 'Mostrar catálogo de reportes' }));
        expect(screen.getByRole('complementary', { name: 'Catálogo de reportes' })).toBeInTheDocument();
    });

    it('tabla compacta: la categoría va bajo el producto, conteos enteros y columna de poco valor oculta con aviso', async () => {
        api.getSalesByProduct.mockResolvedValue({
            data: {
                data: {
                    summary: { totalProducts: 2 },
                    items: [
                        { productName: 'Pizza', categoryName: 'Platos', unitsSold: 3, orderCount: 2, lineCount: 3, averageUnitPrice: 100, totalSales: 300 },
                        { productName: 'Soda', categoryName: 'Bebidas', unitsSold: 1, orderCount: 1, lineCount: 1, averageUnitPrice: 30, totalSales: 30 },
                    ],
                },
            },
        });
        const originalMatchMedia = window.matchMedia;
        onTestFinished(() => { window.matchMedia = originalMatchMedia; });
        window.matchMedia = vi.fn().mockImplementation((query: string) => ({
            matches: query.includes('min-width: 900px'),
            media: query,
            addEventListener: vi.fn(),
            removeEventListener: vi.fn(),
        })) as unknown as typeof window.matchMedia;
        renderAt('/reporteria/sales-by-product');
        const table = await screen.findByRole('table', { name: 'Ventas por Producto' });
        const headers = within(table).getAllByRole('columnheader').map((h) => h.textContent);
        expect(headers).not.toContain('Categoría');
        expect(headers).not.toContain('# Líneas');
        const pizza = within(table).getByText('Pizza').closest('td')!;
        expect(pizza).toHaveTextContent('Platos');
        const row = pizza.closest('tr')!;
        expect(within(row).getByText('2')).toBeInTheDocument();
        expect(screen.getByText(/1 columna oculta/)).toBeInTheDocument();
        await userEvent.click(screen.getByRole('button', { name: 'Ocultar catálogo para verlas' }));
        expect(within(screen.getByRole('table', { name: 'Ventas por Producto' })).getAllByRole('columnheader').map((h) => h.textContent)).toContain('# Líneas');
    });

    it('un filtro que no cargó avisa y permite reintentar', async () => {
        api.branches.mockRejectedValueOnce(new Error('x'));
        renderAt('/reporteria/sales-by-category');
        const warning = await screen.findByText(/No se pudieron cargar filtros: sucursales/);
        expect(warning).toBeInTheDocument();
        await userEvent.click(screen.getByRole('button', { name: 'Reintentar filtros' }));
        await waitFor(() => expect(screen.queryByText(/No se pudieron cargar filtros/)).not.toBeInTheDocument());
    });

    it('si el reporte falla muestra el error con reintento y no una tabla vacía', async () => {
        api.getSalesByCategory.mockRejectedValueOnce({ response: { data: { message: 'Servidor caído' } } });
        renderAt('/reporteria/sales-by-category');
        expect(await screen.findByText('Servidor caído')).toBeInTheDocument();
        expect(screen.queryByRole('table')).not.toBeInTheDocument();
        await userEvent.click(screen.getByRole('button', { name: 'Reintentar' }));
        expect(await screen.findByRole('table', { name: 'Ventas por Categoría' })).toBeInTheDocument();
    });

    it('conserva la exportación a Excel con los mismos parámetros del filtro', async () => {
        api.exportSalesByCategory.mockResolvedValue({ data: new ArrayBuffer(1) });
        URL.createObjectURL = vi.fn(() => 'blob:x');
        URL.revokeObjectURL = vi.fn();
        renderAt('/reporteria/sales-by-category');
        await screen.findByRole('table');
        await userEvent.click(screen.getByRole('button', { name: /Excel/ }));
        await waitFor(() => expect(api.exportSalesByCategory).toHaveBeenCalled());
        const params = api.exportSalesByCategory.mock.calls[0][0];
        expect(params).toHaveProperty('dateFrom');
        expect(params).toHaveProperty('dateTo');
    });
});
