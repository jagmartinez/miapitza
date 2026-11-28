import { readFileSync } from 'node:fs';
import { act, cleanup, configure, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { InventoryHome } from './InventoryHome';
import { NewCountScreen } from './NewCountScreen';
import { OfflineError } from './inventoryApi';
import type { CountWarehouse, RecentSheet, WarehouseCategory } from './inventoryTypes';

configure({ asyncUtilTimeout: 5000 });
afterEach(cleanup);

const sheet = (o: Partial<RecentSheet>): RecentSheet => ({
    id: 1,
    warehouseName: 'Bodega Central',
    startedAt: '2026-11-20T15:00:00.000Z',
    startedByName: 'Ana',
    status: 'DRAFT',
    displayStatus: 'EN_CURSO',
    productCount: 40,
    countedCount: 12,
    scopeLabel: 'Todo',
    result: null,
    ...o,
});
const user = { name: 'Ana Perez', color: null };

const pageOf = (list: RecentSheet[]) => vi.fn((_status: string, _page: number, _size: number) => Promise.resolve({ items: list, total: list.length }));

function renderHome(list: RecentSheet[], extra: Partial<Parameters<typeof InventoryHome>[0]> = {}) {
    const recent = vi.fn(() => Promise.resolve(list));
    const recentPage = pageOf(list);
    const props = { onNew: vi.fn(), onContinue: vi.fn(), onSwitchUser: vi.fn(), ...extra };
    render(<InventoryHome api={{ recent, recentPage }} user={user} {...props} />);
    return { recent, recentPage, ...props };
}

describe('InventoryHome', () => {
    it('shows the branch next to Inventario, and plain Inventario without it', async () => {
        renderHome([], { branchName: 'Bamboo' });
        expect(await screen.findByText('Inventario · Bamboo')).toBeInTheDocument();
        cleanup();
        renderHome([]);
        expect(await screen.findByText('Inventario')).toBeInTheDocument();
    });

    it('home shows En curso card with warehouse, start, scope, progress and Continuar', async () => {
        const { onContinue } = renderHome([sheet({ id: 5, scopeLabel: 'Lácteos, Carnes' })]);
        const card = await screen.findByTestId('open-sheet');
        expect(within(card).getByText('Bodega Central')).toBeInTheDocument();
        expect(within(card).getByText(/Inicio .*Lácteos, Carnes/)).toBeInTheDocument();
        expect(within(card).getByText('12 de 40 contados')).toBeInTheDocument();
        fireEvent.click(within(card).getByRole('button', { name: 'Continuar' }));
        expect(onContinue).toHaveBeenCalledWith(5);
    });

    it('recent table filters Todos / En revisión / Aprobados', async () => {
        const { recentPage } = renderHome([
            sheet({ id: 1, warehouseName: 'Cocina', status: 'SUBMITTED', displayStatus: 'EN_REVISION' }),
            sheet({ id: 2, warehouseName: 'Bar', status: 'APPROVED', displayStatus: 'APROBADO', result: { differences: 0, value: 0 } }),
        ]);
        await screen.findAllByTestId('recent-row');
        expect(screen.getAllByTestId('recent-row')).toHaveLength(2);
        fireEvent.click(screen.getByRole('button', { name: 'En revisión' }));
        await waitFor(() => expect(screen.getAllByTestId('recent-row').map((r) => r.textContent)).toEqual([expect.stringContaining('Cocina')]));
        fireEvent.click(screen.getByRole('button', { name: 'Aprobados' }));
        await waitFor(() => expect(screen.getAllByTestId('recent-row').map((r) => r.textContent)).toEqual([expect.stringContaining('Bar')]));
        fireEvent.click(screen.getByRole('button', { name: 'Todos' }));
        await waitFor(() => expect(screen.getAllByTestId('recent-row')).toHaveLength(2));
        // The filter is applied by the server, from page 1.
        expect(recentPage.mock.calls.map((c) => c[0])).toEqual(['all', 'review', 'approved', 'all']);
        expect(recentPage.mock.calls.every((c) => c[1] === 1)).toBe(true);
    });

    it('recent result shows Sin diferencias, N diferencias · value, N a recontar, and — while in review', async () => {
        renderHome([
            sheet({ id: 1, warehouseName: 'A', status: 'APPROVED', displayStatus: 'APROBADO', result: { differences: 0, value: 0 } }),
            sheet({ id: 2, warehouseName: 'B', status: 'APPROVED', displayStatus: 'APROBADO', result: { differences: 3, value: 1250 } }),
            sheet({ id: 3, warehouseName: 'C', status: 'SUBMITTED', displayStatus: 'EN_REVISION', result: null }),
        ]);
        const rows = await screen.findAllByTestId('recent-row');
        expect(rows[0]).toHaveTextContent('Sin diferencias');
        expect(rows[1]).toHaveTextContent(/3 diferencias · C\$\s?1,250/);
        expect(rows[2]).not.toHaveTextContent('diferencia');
        expect(rows[2]).toHaveTextContent('En revisión');
    });

    it('Devuelto sheet appears as En curso with Recontar count', async () => {
        renderHome([sheet({ id: 9, displayStatus: 'DEVUELTO', result: { recount: 4 } })]);
        const card = await screen.findByTestId('open-sheet');
        expect(within(card).getByText('Devuelto')).toBeInTheDocument();
        expect(within(card).getByText(/4 a recontar/)).toBeInTheDocument();
        expect(within(card).getByRole('button', { name: 'Continuar' })).toBeInTheDocument();
        expect(screen.getByTestId('recent-row')).toHaveTextContent('4 a recontar');
    });

    it('a slow category answer for the previous warehouse is ignored after switching warehouse', async () => {
        let resolveA!: (v: WarehouseCategory[]) => void;
        const catsB: WarehouseCategory[] = [{ categoryId: 9, name: 'Licores', productCount: 3 }];
        const api = {
            warehouses: vi.fn().mockResolvedValue([wh({ id: 1, name: 'Bodega A' }), wh({ id: 2, name: 'Bodega B' })]),
            categories: vi.fn((id: number) => (id === 1 ? new Promise<WarehouseCategory[]>((r) => { resolveA = r; }) : Promise.resolve(catsB))),
            start: vi.fn(),
        };
        render(<NewCountScreen api={api} onStarted={vi.fn()} onBack={vi.fn()} />);
        fireEvent.click(await screen.findByRole('button', { name: /Bodega A/ }));
        fireEvent.click(screen.getByRole('button', { name: 'Elegir categorías' }));
        fireEvent.click(screen.getByRole('button', { name: /Bodega B/ }));
        const grid = await screen.findByTestId('category-grid');
        expect(within(grid).getByRole('checkbox', { name: /Licores/ })).toBeInTheDocument();
        await act(async () => { resolveA(cats); });
        expect(within(screen.getByTestId('category-grid')).getAllByRole('checkbox')).toHaveLength(1);
        expect(screen.queryByRole('checkbox', { name: /Lácteos/ })).toBeNull();
    });

    it('load error shows inline retry, never an empty list', async () => {
        const recent = vi.fn().mockResolvedValue([sheet({ warehouseName: 'Bar' })]);
        const recentPage = vi.fn().mockRejectedValueOnce(new Error('x')).mockResolvedValue({ items: [sheet({ warehouseName: 'Bar' })], total: 1 });
        render(<InventoryHome api={{ recent, recentPage }} user={user} onNew={vi.fn()} onContinue={vi.fn()} onSwitchUser={vi.fn()} />);
        await screen.findByRole('alert');
        expect(screen.queryByText('Sin conteos.')).toBeNull();
        expect(screen.queryByRole('table')).toBeNull();
        fireEvent.click(screen.getByRole('button', { name: 'Reintentar' }));
        await screen.findByTestId('open-sheet');
        expect(screen.queryByRole('alert')).toBeNull();
    });

    it('recent counts are cards with warehouse, date · who · products, result and status', async () => {
        renderHome([sheet({ id: 2, status: 'APPROVED', displayStatus: 'APROBADO', startedByName: 'Luis', productCount: 33, result: { differences: 1, value: 20 } })]);
        const row = await screen.findByTestId('recent-row');
        expect(screen.queryByRole('table')).toBeNull();
        expect(row).toHaveTextContent(/· Luis · 33 productos/);
        expect(row).toHaveTextContent('Aprobado');
        expect(row).toHaveTextContent(/1 diferencia · C\$\s?20/);
    });

    it('En curso card has a progress bar', async () => {
        renderHome([sheet({ productCount: 40, countedCount: 10 })]);
        const bar = await screen.findByRole('progressbar');
        expect(bar).toHaveAttribute('aria-valuenow', '10');
        expect(bar).toHaveAttribute('aria-valuemax', '40');
        expect((bar.firstChild as HTMLElement).style.width).toBe('25%');
    });

    it('header: Nuevo conteo, lock, and Mesas only with onBack', async () => {
        const a = renderHome([]);
        await screen.findByText('Sin conteos.');
        fireEvent.click(screen.getByRole('button', { name: 'Nuevo conteo' }));
        fireEvent.click(screen.getByRole('button', { name: 'Cambiar usuario' }));
        expect(a.onNew).toHaveBeenCalled();
        expect(a.onSwitchUser).toHaveBeenCalled();
        expect(screen.queryByRole('button', { name: 'Mesas' })).toBeNull();
        cleanup();
        const b = renderHome([], { onBack: vi.fn() });
        await screen.findByText('Sin conteos.');
        fireEvent.click(screen.getByRole('button', { name: 'Mesas' }));
        expect(b.onBack).toHaveBeenCalled();
    });
});

const wh = (o: Partial<CountWarehouse>): CountWarehouse => ({ id: 1, name: 'Bodega Central', type: 'CENTRAL', productCount: 40, lastCountAt: null, openSheet: null, ...o });
const cats: WarehouseCategory[] = [
    { categoryId: 1, name: 'Lácteos', productCount: 10 },
    { categoryId: 2, name: 'Carnes', productCount: 20 },
    { categoryId: null, name: 'Sin categoría', productCount: 5 },
];

function renderNew(warehouses: CountWarehouse[], start = vi.fn().mockResolvedValue({ id: 77, status: 'DRAFT', warehouseId: 1, productCount: 40 })) {
    const api = { warehouses: vi.fn().mockResolvedValue(warehouses), categories: vi.fn().mockResolvedValue(cats), start };
    const onStarted = vi.fn();
    const onBack = vi.fn();
    render(<NewCountScreen api={api} onStarted={onStarted} onBack={onBack} />);
    return { api, onStarted, onBack };
}

describe('NewCountScreen', () => {
    it('warehouse in review is disabled; with a draft it offers Continuar', async () => {
        const { onStarted } = renderNew([wh({ id: 1, name: 'Cocina', openSheet: { id: 3, status: 'SUBMITTED' } }), wh({ id: 2, name: 'Bar', openSheet: { id: 8, status: 'DRAFT' } })]);
        const cocina = await screen.findByRole('button', { name: /Cocina/ });
        expect(cocina).toBeDisabled();
        expect(within(cocina).getByText('En revisión')).toBeInTheDocument();
        fireEvent.click(screen.getByRole('button', { name: 'Continuar' }));
        expect(onStarted).toHaveBeenCalledWith(8);
        expect(screen.getByRole('button', { name: 'Iniciar conteo' })).toBeDisabled();
    });

    it('Todo selects whole warehouse; Elegir categorías shows 3-column grid with Seleccionar todas and N categorías · N productos', async () => {
        const { api } = renderNew([wh({})]);
        fireEvent.click(await screen.findByRole('button', { name: /Bodega Central/ }));
        expect(screen.getByRole('button', { name: 'Todo' })).toHaveAttribute('aria-pressed', 'true');
        expect(screen.getByRole('button', { name: 'Iniciar conteo' })).toBeEnabled();
        fireEvent.click(screen.getByRole('button', { name: 'Elegir categorías' }));
        const grid = await screen.findByTestId('category-grid');
        expect(api.categories).toHaveBeenCalledWith(1);
        expect(within(grid).getAllByRole('checkbox')).toHaveLength(3);
        expect(screen.getByRole('button', { name: 'Seleccionar todas' })).toBeInTheDocument();
        expect(screen.getByText('3 categorías · 35 productos')).toBeInTheDocument();
        fireEvent.click(within(grid).getByRole('checkbox', { name: /Carnes/ }));
        expect(screen.getByText('2 categorías · 15 productos')).toBeInTheDocument();
        fireEvent.click(screen.getByRole('button', { name: 'Seleccionar todas' }));
        expect(screen.getByText('3 categorías · 35 productos')).toBeInTheDocument();
        expect(screen.getByText('Conteo ciego')).toBeInTheDocument();
    });

    it('starts with Todo omitting categories', async () => {
        const { api, onStarted } = renderNew([wh({})]);
        fireEvent.click(await screen.findByRole('button', { name: /Bodega Central/ }));
        fireEvent.click(screen.getByRole('button', { name: 'Iniciar conteo' }));
        await waitFor(() => expect(onStarted).toHaveBeenCalledWith(77));
        expect(api.start).toHaveBeenLastCalledWith({ warehouseId: 1, categoryIds: null });
    });

    it('starts with a chosen subset (null = Sin categoría)', async () => {
        const { api, onStarted } = renderNew([wh({})]);
        fireEvent.click(await screen.findByRole('button', { name: /Bodega Central/ }));
        fireEvent.click(screen.getByRole('button', { name: 'Elegir categorías' }));
        const grid = await screen.findByTestId('category-grid');
        fireEvent.click(within(grid).getByRole('checkbox', { name: /Lácteos/ }));
        fireEvent.click(within(grid).getByRole('checkbox', { name: /Carnes/ }));
        fireEvent.click(screen.getByRole('button', { name: 'Iniciar conteo' }));
        await waitFor(() => expect(onStarted).toHaveBeenCalledWith(77));
        expect(api.start).toHaveBeenCalledWith({ warehouseId: 1, categoryIds: [null] });
    });

    it('warehouse cards show icon, product count and last count date', async () => {
        renderNew([wh({ lastCountAt: '2026-11-10T12:00:00.000Z' }), wh({ id: 2, name: 'Bar', lastCountAt: null })]);
        const card = await screen.findByRole('button', { name: /Bodega Central/ });
        expect(card).toHaveTextContent('40 productos');
        expect(card).toHaveTextContent(/Último conteo .*2026/);
        expect(screen.getByRole('button', { name: /Bar/ })).toHaveTextContent('Sin conteos');
    });

    it('category cells show a visible checkbox state', async () => {
        renderNew([wh({})]);
        fireEvent.click(await screen.findByRole('button', { name: /Bodega Central/ }));
        fireEvent.click(screen.getByRole('button', { name: 'Elegir categorías' }));
        const grid = await screen.findByTestId('category-grid');
        const carnes = within(grid).getByRole('checkbox', { name: /Carnes/ });
        expect(carnes).toHaveAttribute('aria-checked', 'true');
        expect(carnes.querySelector('.inv-check')).toHaveTextContent('✓');
        fireEvent.click(carnes);
        expect(carnes).toHaveAttribute('aria-checked', 'false');
        expect(carnes.querySelector('.inv-check')).toHaveTextContent('');
    });

    it('compact layout: choices scroll on their own and the summary with Iniciar conteo stays out of that scroll', async () => {
        renderNew([wh({})]);
        const button = await screen.findByRole('button', { name: 'Iniciar conteo' });
        const aside = button.closest('aside') as HTMLElement;
        const main = document.querySelector('.inv-new-main') as HTMLElement;
        expect(aside.parentElement).toBe(main.parentElement);
        expect(main.contains(aside)).toBe(false);
        expect(main.parentElement).toHaveClass('inv-body', 'inv-new');
        const css = readFileSync('src/features/inventory/inventory.css', 'utf8');
        const rule = (sel: string) => css.match(new RegExp(`\n${sel.replace('.', '\\.')} \\{([^}]*)\\}`))?.[1] ?? '';
        expect(rule('.inv-new')).toMatch(/overflow:\s*hidden/);
        expect(rule('.inv-new-main')).toMatch(/overflow-y:\s*auto/);
        expect(rule('.inv-summary')).toMatch(/flex:\s*none/);
        expect(css).toMatch(/@media \(max-height: 520px\)/);
    });

    it('Iniciar conteo disabled with zero categories', async () => {
        renderNew([wh({})]);
        fireEvent.click(await screen.findByRole('button', { name: /Bodega Central/ }));
        fireEvent.click(screen.getByRole('button', { name: 'Elegir categorías' }));
        const grid = await screen.findByTestId('category-grid');
        for (const b of within(grid).getAllByRole('checkbox')) fireEvent.click(b);
        expect(screen.getByText('0 categorías · 0 productos')).toBeInTheDocument();
        expect(screen.getByRole('button', { name: 'Iniciar conteo' })).toBeDisabled();
    });

    it('WAREHOUSE_BUSY on start opens the existing sheet', async () => {
        const busy = Object.assign(new Error('busy'), { response: { status: 409, data: { code: 'INVENTORY_COUNT_WAREHOUSE_BUSY', details: { sheetId: 31 } } } });
        const { onStarted } = renderNew([wh({})], vi.fn().mockRejectedValue(busy));
        fireEvent.click(await screen.findByRole('button', { name: /Bodega Central/ }));
        fireEvent.click(screen.getByRole('button', { name: 'Iniciar conteo' }));
        await waitFor(() => expect(onStarted).toHaveBeenCalledWith(31));
    });

    it('offline start shows a message and keeps the screen usable', async () => {
        const { onStarted } = renderNew([wh({})], vi.fn().mockRejectedValue(new OfflineError()));
        fireEvent.click(await screen.findByRole('button', { name: /Bodega Central/ }));
        fireEvent.click(screen.getByRole('button', { name: 'Iniciar conteo' }));
        expect(await screen.findByRole('alert')).toHaveTextContent('Requiere conexión');
        expect(onStarted).not.toHaveBeenCalled();
        expect(screen.getByRole('button', { name: 'Iniciar conteo' })).toBeEnabled();
    });

    it('load error shows inline retry, never an empty list', async () => {
        const api = { warehouses: vi.fn().mockRejectedValueOnce(new Error('x')).mockResolvedValueOnce([wh({})]), categories: vi.fn(), start: vi.fn() };
        render(<NewCountScreen api={api} onStarted={vi.fn()} onBack={vi.fn()} />);
        await screen.findByRole('alert');
        expect(screen.queryByRole('button', { name: /Bodega Central/ })).toBeNull();
        fireEvent.click(screen.getByRole('button', { name: 'Reintentar' }));
        expect(await screen.findByRole('button', { name: /Bodega Central/ })).toBeInTheDocument();
    });
});

describe('InventoryHome open sheets (M13)', () => {
    it('a returned sheet older than the first page still shows under En curso', async () => {
        const old = sheet({ id: 3, warehouseName: 'Bodega vieja', displayStatus: 'DEVUELTO', status: 'DRAFT' } as Partial<RecentSheet>);
        const recent = vi.fn((status?: string) => Promise.resolve(status === 'open' ? [old] : []));
        const recentPage = pageOf([sheet({ id: 90, warehouseName: 'Bar', displayStatus: 'APROBADO', status: 'APPROVED' } as Partial<RecentSheet>)]);
        render(<InventoryHome api={{ recent, recentPage }} user={user} onNew={vi.fn()} onContinue={vi.fn()} onSwitchUser={vi.fn()} />);
        const card = await screen.findByTestId('open-sheet');
        expect(within(card).getByText('Bodega vieja')).toBeInTheDocument();
        expect(recent).toHaveBeenCalledWith('open');
        expect(recentPage).toHaveBeenCalledWith('all', 1, 20);
    });
});

describe('InventoryHome Recientes paging', () => {
    const many = (from: number, n: number, o: Partial<RecentSheet> = {}) =>
        Array.from({ length: n }, (_, i) => sheet({ id: from + i, warehouseName: `Bodega ${from + i}`, status: 'APPROVED', displayStatus: 'APROBADO', result: { differences: 0, value: 0 }, ...o }));

    it('Cargar más appends the next page, drops repeated rows and ends the list', async () => {
        const recentPage = vi.fn((_s: string, page: number) =>
            // Page 2 repeats the last row of page 1 (a count started meanwhile shifted the offsets).
            Promise.resolve(page === 1 ? { items: many(1, 20), total: 26 } : { items: many(20, 6), total: 26 }),
        );
        render(<InventoryHome api={{ recent: vi.fn().mockResolvedValue([]), recentPage }} user={user} onNew={vi.fn()} onContinue={vi.fn()} onSwitchUser={vi.fn()} />);
        expect(await screen.findAllByTestId('recent-row')).toHaveLength(20);
        fireEvent.click(screen.getByRole('button', { name: /Cargar más/ }));
        await waitFor(() => expect(screen.getAllByTestId('recent-row')).toHaveLength(25));
        expect(recentPage).toHaveBeenLastCalledWith('all', 2, 20);
        // 25 of 26 shown: the server count still says more, the next (short, all repeated) page closes the list.
        fireEvent.click(screen.getByRole('button', { name: /Cargar más/ }));
        expect(await screen.findByText('No hay más conteos · 25 en total')).toBeInTheDocument();
        expect(screen.queryByRole('button', { name: /Cargar más/ })).toBeNull();
    });

    it('rows added on top do not close the list early: a page of repeats moves on to the next page', async () => {
        const all = many(1, 30);
        const recentPage = vi.fn((_s: string, page: number, size: number) => {
            // Page 1 read, then 5 rows landed on top: every later page is shifted down by 5.
            const shift = page === 1 ? 0 : 5;
            const rows = all.slice((page - 1) * size - shift, page * size - shift);
            return Promise.resolve({ items: rows, total: 35 });
        });
        render(<InventoryHome api={{ recent: vi.fn().mockResolvedValue([]), recentPage }} user={user} onNew={vi.fn()} onContinue={vi.fn()} onSwitchUser={vi.fn()} />);
        await screen.findAllByTestId('recent-row');
        fireEvent.click(screen.getByRole('button', { name: /Cargar más/ }));
        await waitFor(() => expect(screen.getAllByTestId('recent-row')).toHaveLength(30));
        expect(screen.queryByText('No hay más conteos', { exact: false })).toBeNull();
    });

    it('a failed page 1 keeps En curso and the filters on screen', async () => {
        const open = sheet({ id: 3, warehouseName: 'Bodega abierta', displayStatus: 'EN_CURSO', status: 'DRAFT' } as Partial<RecentSheet>);
        const recent = vi.fn((status?: string) => Promise.resolve(status === 'open' ? [open] : []));
        const recentPage = vi.fn().mockRejectedValue(new OfflineError());
        render(<InventoryHome api={{ recent, recentPage }} user={user} onNew={vi.fn()} onContinue={vi.fn()} onSwitchUser={vi.fn()} />);
        await screen.findByRole('alert');
        expect(screen.getByTestId('open-sheet')).toBeInTheDocument();
        expect(screen.getByRole('button', { name: 'Todos' })).toBeInTheDocument();
    });

    it('a failed later page keeps the rows and offers a retry', async () => {
        const recentPage = vi
            .fn()
            .mockResolvedValueOnce({ items: many(1, 20), total: 30 })
            .mockRejectedValueOnce(new OfflineError())
            .mockResolvedValueOnce({ items: many(21, 10), total: 30 });
        render(<InventoryHome api={{ recent: vi.fn().mockResolvedValue([]), recentPage }} user={user} onNew={vi.fn()} onContinue={vi.fn()} onSwitchUser={vi.fn()} />);
        await screen.findAllByTestId('recent-row');
        fireEvent.click(screen.getByRole('button', { name: /Cargar más/ }));
        expect(await screen.findByText('Requiere conexión para cargar más conteos.')).toBeInTheDocument();
        expect(screen.getAllByTestId('recent-row')).toHaveLength(20);
        fireEvent.click(screen.getByRole('button', { name: /Reintentar/ }));
        await waitFor(() => expect(screen.getAllByTestId('recent-row')).toHaveLength(30));
    });
});
