// @vitest-environment jsdom
import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter } from 'react-router-dom';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const ok = <T,>(data: T) => Promise.resolve({ data: { data } });

const mocks = vi.hoisted(() => ({
    purchaseOrdersAPI: {
        getAll: vi.fn(), getById: vi.fn(), create: vi.fn(), update: vi.fn(), addItem: vi.fn(), removeItem: vi.fn(),
        getPayments: vi.fn(), addPayment: vi.fn(), reversePayment: vi.fn(), reverseReceipt: vi.fn(), receive: vi.fn(),
        delete: vi.fn(), getInvoice: vi.fn(), getImportTemplate: vi.fn(), validateImport: vi.fn(), confirmImport: vi.fn(),
    },
    autoPurchaseOrdersAPI: { createFromSuggestions: vi.fn() },
    suppliersAPI: { getAll: vi.fn() },
    productsAPI: { getAll: vi.fn() },
    branchesAPI: { getAll: vi.fn() },
    warehousesAPI: { getAll: vi.fn() },
    unitsAPI: { getProductUnits: vi.fn() },
    ordersAPI: { getAll: vi.fn(), getById: vi.fn() },
    invoicesAPI: { list: vi.fn() },
    settingsAPI: { getAll: vi.fn() },
    paymentsAPI: { getByOrderId: vi.fn() },
    api: { get: vi.fn(), post: vi.fn() },
}));

vi.mock('../services/api', () => ({
    default: mocks.api,
    purchaseOrdersAPI: mocks.purchaseOrdersAPI,
    autoPurchaseOrdersAPI: mocks.autoPurchaseOrdersAPI,
    suppliersAPI: mocks.suppliersAPI,
    productsAPI: mocks.productsAPI,
    branchesAPI: mocks.branchesAPI,
    warehousesAPI: mocks.warehousesAPI,
    unitsAPI: mocks.unitsAPI,
    ordersAPI: mocks.ordersAPI,
    invoicesAPI: mocks.invoicesAPI,
    settingsAPI: mocks.settingsAPI,
    paymentsAPI: mocks.paymentsAPI,
}));
vi.mock('../hooks/useAuth', () => ({
    useAuth: () => ({ user: { id: 1, name: 'Admin', roles: ['ADMIN'] } }),
}));
vi.mock('../context/ConfirmContext', () => ({
    useConfirmDialog: () => ({ confirm: vi.fn().mockResolvedValue(true) }),
}));
vi.mock('../context/ToastContext', () => ({
    useAppToast: () => ({ success: vi.fn(), error: vi.fn(), warning: vi.fn(), info: vi.fn() }),
}));

import PurchaseOrders from './PurchaseOrders';
import PurchaseOrderForm from './PurchaseOrderForm';
import PurchaseOrderImport from '../components/PurchaseOrderImport';
import { clearProductSelectCache } from '../components/ProductAsyncSelect';
import InvoiceHistory from './InvoiceHistory';
import BankReconciliation from './BankReconciliation';

const today = new Date();
const isoDay = (offset: number) => {
    const d = new Date(today);
    d.setDate(d.getDate() + offset);
    return d.toISOString();
};

const orders = [
    { id: 11, branchId: 1, supplierId: 1, date: isoDay(-2), status: 'ISSUED', total: 1234.5, invoiceType: 'CASH', supplier: { id: 1, name: 'Proveedor Uno' } },
    {
        id: 12, branchId: 1, supplierId: 1, date: isoDay(-3), status: 'RECEIVED', total: 800, invoiceType: 'CREDIT', paidAmount: 300,
        paymentStatus: 'PARTIAL', paymentDueDate: isoDay(-5), supplier: { id: 1, name: 'Proveedor Uno' },
    },
];

const bankWorkspace = {
    period: { key: '2026-11', year: 2026, month: 11, start: isoDay(-20), end: isoDay(5), timeZone: 'America/Managua', bankAccount: 'BAC 1' },
    tolerance: 0,
    closed: null,
    pending: [
        { key: 'POS:7', source: 'POS', id: 7, date: isoDay(-2), dateKey: '2026-11-10', amount: 2000, reference: 'V-77', kind: 'CARD', method: 'Visa', description: 'Orden #70', carriedOver: false },
    ],
    matched: [
        {
            group: 'g1', mode: 'AUTO', bankLine: { date: '2026-11-05', amount: 500, reference: 'DEP-1', description: 'Depósito' }, voucher: null, note: null,
            matchedAt: isoDay(-1), matchedBy: 'Ana', systemAmount: 500, bankAmount: 500, difference: 0,
            items: [{ key: 'DEP:3', source: 'DEP', id: 3, dateKey: '2026-11-04', amount: 500, reference: 'DEP-1', description: 'Depósito de caja', kind: 'DEPOSIT' }],
        },
    ],
    summary: {
        systemTotal: 2500, systemCount: 2, matchedSystem: 500, matchedBank: 500, matchDifferences: 0, inTransit: 2000, inTransitCount: 1,
        carriedOverPending: 0, carriedOverMatched: 0, matchedElsewhere: 0, matchedCount: 1, pendingCount: 1, reconciledPercent: 50,
        byKind: [{ kind: 'CARD', system: 2000, pending: 2000 }, { kind: 'BANK_TRANSFER', system: 0, pending: 0 }, { kind: 'DEPOSIT', system: 500, pending: 0 }],
    },
};

const renderInRouter = (ui: React.ReactElement) => render(<MemoryRouter>{ui}</MemoryRouter>);

const noNativeControls = () => {
    expect(document.querySelector('select')).toBeNull();
    document.querySelectorAll('table').forEach((t) => expect(t).toHaveClass('ui-table'));
};

beforeEach(() => {
    vi.clearAllMocks();
    clearProductSelectCache();
    mocks.api.get.mockImplementation((url: string, opts?: { params?: Record<string, unknown> }) => {
        if (url === '/settings') return ok({ currency_symbol: 'C$' });
        if (url === '/purchase-orders') return Promise.resolve({ data: { success: true, data: [], pagination: { total: 0 }, counts: {} } });
        if (url === '/products') {
            const catalog = [
                { id: 101, name: 'Harina', unit: 'kg', sku: 'H-1' },
                { id: 102, name: 'Aceite', unit: 'l', sku: 'A-1' },
                { id: 103, name: 'Sal', unit: 'kg', sku: 'S-1' },
            ];
            const term = String(opts?.params?.search ?? '').toLowerCase();
            const rows = catalog.filter((p) => !term || p.name.toLowerCase().includes(term));
            return Promise.resolve({ data: { success: true, data: rows, pagination: { page: 1, limit: 20, pageSize: 20, total: rows.length, totalPages: 1 } } });
        }
        if (url === '/advanced/reconciliation/bank/accounts') return ok([{ bankAccount: 'BAC 1', deposits: 2, lastDepositDate: isoDay(-1) }]);
        if (url === '/advanced/reconciliation/bank/workspace') return ok(bankWorkspace);
        if (url.startsWith('/advanced/reconciliation/pending')) return ok([
            { shiftId: 5, date: isoDay(-1), cashRegister: 'Caja 1', user: 'Ana', startAmount: 100, endAmount: 1234.5, difference: 0, status: 'BALANCED' },
        ]);
        if (url.startsWith('/advanced/reconciliation/deposits')) return ok([]);
        if (url.startsWith('/advanced/reconciliation')) return ok({
            period: { start: isoDay(-7), end: isoDay(0) }, shifts: 3,
            totals: { totalSales: 5000, byMethod: { cash: 1234.5, card: 2000, transfer: 1000, other: 765.5 }, cashInRegisters: 1500 },
            reconciliation: { cashExpected: 1500, cashActual: 1400, difference: -100, status: 'PENDING' },
        });
        return ok({});
    });
    mocks.purchaseOrdersAPI.getAll.mockReturnValue(Promise.resolve({ data: {
        success: true,
        data: orders,
        pagination: { page: 1, limit: 25, pageSize: 25, total: 2, totalPages: 1 },
        counts: { all: 2, DRAFT: 0, ISSUED: 1, PARTIALLY_RECEIVED: 0, RECEIVED: 1, CANCELLED: 0 },
    } }));
    mocks.suppliersAPI.getAll.mockReturnValue(ok([{ id: 1, name: 'Proveedor Uno' }]));
    mocks.branchesAPI.getAll.mockReturnValue(ok([{ id: 1, name: 'Sucursal Central' }]));
    mocks.warehousesAPI.getAll.mockReturnValue(ok([]));
    mocks.productsAPI.getAll.mockReturnValue(ok([
        { id: 101, name: 'Harina', unit: 'kg' },
        { id: 102, name: 'Aceite', unit: 'l' },
        { id: 103, name: 'Sal', unit: 'kg' },
    ]));
    mocks.unitsAPI.getProductUnits.mockReturnValue(ok([]));
    mocks.settingsAPI.getAll.mockReturnValue(ok({ currency_symbol: 'C$' }));
    mocks.ordersAPI.getAll.mockReturnValue(ok([
        {
            id: 7, invoiceNumber: 'F-0007', invoicedAt: isoDay(-1), createdAt: isoDay(-1), total: 1234.5, status: 'DELIVERED',
            financialStatus: 'PAID', branchId: 1, invoiceFiscalStatus: 'ISSUED', user: { name: 'Mesero' },
            payments: [{ status: 'ACTIVE', paymentMethod: { name: 'Efectivo', type: 'CASH' } }],
        },
    ]));
    mocks.invoicesAPI.list.mockReturnValue(ok([
        {
            id: 7, invoiceNumber: 'F-0007', invoicedAt: isoDay(-1), createdAt: isoDay(-1), total: 1234.5, status: 'DELIVERED',
            financialStatus: 'PAID', branchId: 1, invoiceFiscalStatus: 'ISSUED', user: { name: 'Mesero' },
            payments: [{ status: 'ACTIVE', paymentMethod: { name: 'Efectivo', type: 'CASH' } }],
        },
    ]));
});

describe('Compras: PurchaseOrders', () => {
    it('usa PageHeader, pestañas de estado con conteo, DataTable con importes a la derecha y sin tarjetas KPI', async () => {
        renderInRouter(<PurchaseOrders />);
        expect(await screen.findByRole('heading', { level: 1, name: 'Órdenes de Compra' })).toHaveClass('ui-pageheader__title');
        const table = await screen.findByRole('table', { name: 'Órdenes de compra' });
        expect(table).toHaveClass('ui-table');
        const money = within(table).getByText('1,234.50');
        expect(money).toHaveClass('ui-cell--numeric');
        // Vista operativa: sin tarjetas KPI; el estado se filtra con pestañas con conteo.
        expect(screen.queryByRole('region', { name: 'Comprometido sin recibir' })).not.toBeInTheDocument();
        expect(screen.queryByRole('region', { name: 'Por pagar a proveedores' })).not.toBeInTheDocument();
        const tabs = screen.getByRole('tablist', { name: 'Filtrar por estado de la orden' });
        expect(within(tabs).getByRole('tab', { name: /Todas\s*2/ })).toHaveAttribute('aria-selected', 'true');
        expect(within(tabs).getByRole('tab', { name: /Emitida\s*1/ })).toBeInTheDocument();
        noNativeControls();
    });

    it('pide la página al servidor con filtros y búsqueda (sin filtrar en el cliente)', async () => {
        renderInRouter(<PurchaseOrders />);
        await screen.findByRole('table', { name: 'Órdenes de compra' });
        const first = mocks.purchaseOrdersAPI.getAll.mock.calls[0][0] as Record<string, unknown>;
        expect(first).toEqual(expect.objectContaining({ page: 1, limit: 25, pageSize: 25, startDate: expect.any(String), endDate: expect.any(String) }));
        expect(first.status).toBeUndefined();
        await userEvent.click(within(screen.getByRole('tablist', { name: 'Filtrar por estado de la orden' })).getByRole('tab', { name: /Emitida/ }));
        await waitFor(() => expect(mocks.purchaseOrdersAPI.getAll).toHaveBeenLastCalledWith(expect.objectContaining({ status: 'ISSUED', page: 1 })));
        await userEvent.type(screen.getByRole('searchbox', { name: 'Buscar orden' }), 'Uno');
        // La búsqueda va al servidor sin guardarse en la caché offline.
        await waitFor(() => expect(mocks.api.get).toHaveBeenCalledWith('/purchase-orders', {
            params: expect.objectContaining({ q: 'Uno', status: 'ISSUED', page: 1 }),
            skipOfflineCache: true,
        }));
    });

    it('muestra aviso con reintento si la carga falla y no inventa ceros', async () => {
        mocks.purchaseOrdersAPI.getAll.mockReturnValueOnce(Promise.reject(new Error('boom')));
        renderInRouter(<PurchaseOrders />);
        expect(await screen.findByRole('alert')).toHaveTextContent(/No se pudieron cargar las órdenes/);
        // Sin datos no se muestran conteos en cero en las pestañas de estado.
        const tabs = screen.getByRole('tablist', { name: 'Filtrar por estado de la orden' });
        expect(within(tabs).queryByText('0')).not.toBeInTheDocument();
        expect(within(tabs).getByRole('tab', { name: 'Todas' })).toBeInTheDocument();
        await userEvent.click(screen.getByRole('button', { name: 'Reintentar' }));
        await waitFor(() => expect(screen.queryByRole('alert')).not.toBeInTheDocument());
    });

    it('abre el formulario de orden en un FullScreenModal', async () => {
        renderInRouter(<PurchaseOrders />);
        await userEvent.click(await screen.findByRole('button', { name: /Nueva orden/ }));
        const dialog = await screen.findByRole('dialog', { name: 'Nueva Orden de Compra' });
        expect(dialog).toHaveClass('ui-fsm');
        expect(within(dialog).getByRole('tab', { name: 'Datos generales' })).toBeInTheDocument();
        expect(within(dialog).getByRole('tab', { name: 'Productos (0)' })).toBeInTheDocument();
        expect(within(dialog).getByRole('tab', { name: 'Recepción' })).toBeInTheDocument();
        expect(within(dialog).getByRole('tab', { name: 'Adjuntos' })).toBeInTheDocument();
        expect(within(dialog).getByRole('tab', { name: 'Historial' })).toBeInTheDocument();
    });
});

describe('Compras: PurchaseOrderForm', () => {
    const pick = async (inputId: string, text: string) => {
        const input = document.getElementById(inputId) as HTMLInputElement;
        await userEvent.click(input);
        await userEvent.type(input, text);
        await userEvent.keyboard('{Enter}');
    };

    it('envía el mismo cuerpo que antes para una orden de 3 líneas', async () => {
        mocks.purchaseOrdersAPI.create.mockReturnValue(ok({ id: 99 }));
        const onSaved = vi.fn();
        renderInRouter(<PurchaseOrderForm onClose={vi.fn()} onSaved={onSaved} />);
        await screen.findByRole('dialog');

        await pick('po-supplier', 'Proveedor');
        await userEvent.click(screen.getByRole('tab', { name: /^Productos/ }));
        const lines: Array<[string, string, string]> = [['Harina', '2', '10.5'], ['Aceite', '3', '4'], ['Sal', '1', '2.25']];
        for (const [name, qty, cost] of lines) {
            const productInput = document.getElementById('po-item-product') as HTMLInputElement;
            await userEvent.click(productInput);
            await userEvent.type(productInput, name);
            await userEvent.click(await screen.findByRole('option', { name: new RegExp(name) }, { timeout: 2000 }));
            fireEvent.change(document.getElementById('po-item-quantity') as HTMLInputElement, { target: { value: qty } });
            fireEvent.change(document.getElementById('po-item-cost') as HTMLInputElement, { target: { value: cost } });
            await userEvent.click(screen.getByRole('button', { name: /Agregar ítem/ }));
        }
        const table = screen.getByRole('table', { name: 'Ítems de la orden' });
        expect(within(table).getAllByRole('row')).toHaveLength(5); // encabezado + 3 líneas + totales
        expect(screen.getByRole('tab', { name: 'Productos (3)' })).toBeInTheDocument();
        // Resumen lateral: 2×10.5 + 3×4 + 1×2.25
        expect(screen.getAllByText('C$ 35.25').length).toBeGreaterThan(0);

        await userEvent.click(screen.getByRole('button', { name: 'Guardar' }));
        await waitFor(() => expect(mocks.purchaseOrdersAPI.create).toHaveBeenCalledTimes(1));

        const body = mocks.purchaseOrdersAPI.create.mock.calls[0][0] as FormData;
        const entries = Object.fromEntries(Array.from(body.entries()).map(([k, v]) => [k, typeof v === 'string' ? v : 'FILE']));
        expect(entries).toEqual({
            branchId: '1',
            supplierId: '1',
            notes: '',
            invoiceNumber: '',
            invoiceDate: expect.stringMatching(/^\d{4}-\d{2}-\d{2}$/),
            invoiceType: 'CASH',
            bank: '',
            transferNumber: '',
            items: JSON.stringify([
                { productId: 101, quantity: 2, cost: 10.5 },
                { productId: 102, quantity: 3, cost: 4 },
                { productId: 103, quantity: 1, cost: 2.25 },
            ]),
        });
        expect(onSaved).toHaveBeenCalled();
    });

    it('no deja pasar una orden sin ítems', async () => {
        renderInRouter(<PurchaseOrderForm onClose={vi.fn()} onSaved={vi.fn()} />);
        await screen.findByRole('dialog');
        await pick('po-supplier', 'Proveedor');
        await userEvent.click(screen.getByRole('button', { name: 'Guardar' }));
        expect(mocks.purchaseOrdersAPI.create).not.toHaveBeenCalled();
        // Lleva a la pestaña con el error y la marca.
        const itemsTab = screen.getByRole('tab', { name: /^Productos \(0\)/ });
        expect(itemsTab).toHaveAttribute('aria-selected', 'true');
        expect(itemsTab).toHaveTextContent('!');
    });

    it('marca «Datos generales» si falta el proveedor y lleva al usuario allí', async () => {
        renderInRouter(<PurchaseOrderForm onClose={vi.fn()} onSaved={vi.fn()} />);
        await screen.findByRole('dialog');
        await userEvent.click(screen.getByRole('tab', { name: /^Productos/ }));
        await userEvent.click(screen.getByRole('button', { name: 'Guardar' }));
        expect(mocks.purchaseOrdersAPI.create).not.toHaveBeenCalled();
        const generalTab = screen.getByRole('tab', { name: /^Datos generales/ });
        expect(generalTab).toHaveAttribute('aria-selected', 'true');
        expect(generalTab).toHaveTextContent('!');
        expect(screen.getByText('Seleccione el proveedor')).toBeInTheDocument();
    });
});

describe('Compras: PurchaseOrderImport', () => {
    it('abre en un FullScreenModal con pasos y sin controles nativos', async () => {
        render(<PurchaseOrderImport onClose={vi.fn()} onSaved={vi.fn()} settings={{}} />);
        const dialog = await screen.findByRole('dialog', { name: 'Carga Masiva desde Excel' });
        expect(dialog).toHaveClass('ui-fsm');
        expect(within(dialog).getByText(/Paso 1 de 3/)).toBeInTheDocument();
        expect(within(dialog).getByRole('button', { name: 'Procesar Archivo' })).toBeDisabled();
        noNativeControls();
    });

    it('la vista previa es un DataTable con importes formateados', async () => {
        mocks.purchaseOrdersAPI.validateImport.mockReturnValue(ok({
            items: [{
                rowNumber: 2, sku: 'H-1', name: 'Harina', productId: 101, unit: 'kg', purchaseUnit: null,
                quantity: 2, unitCost: 1234.5, total: 2469, errors: [], isValid: true,
            }],
            summary: { valid: 1, invalid: 0, totalRows: 1, totalCost: 2469 },
        }));
        render(<PurchaseOrderImport onClose={vi.fn()} onSaved={vi.fn()} settings={{}} />);
        const input = await screen.findByLabelText('Archivo Excel');
        await userEvent.upload(input, new File(['x'], 'ordenes.xlsx'));
        await userEvent.click(screen.getByRole('button', { name: 'Procesar Archivo' }));
        const table = await screen.findByRole('table', { name: 'Vista previa de la importación' });
        expect(within(table).getByText('1,234.50')).toHaveClass('ui-cell--numeric');
        expect(within(table).getByText('2,469.00')).toBeInTheDocument();
    });
});

describe('Compras: InvoiceHistory', () => {
    it('usa PageHeader y DataTable paginada con total alineado a la derecha', async () => {
        renderInRouter(<InvoiceHistory />);
        expect(await screen.findByRole('heading', { level: 1, name: 'Historial de Facturas' })).toHaveClass('ui-pageheader__title');
        const table = await screen.findByRole('table', { name: 'Facturas' });
        expect(within(table).getByText('1,234.50')).toHaveClass('ui-cell--numeric');
        expect(screen.getByText('1–1 de 1')).toBeInTheDocument();
        noNativeControls();
    });

    it('avisa con reintento si no pudo cargar las facturas', async () => {
        mocks.invoicesAPI.list.mockReturnValueOnce(Promise.reject(new Error('boom')));
        renderInRouter(<InvoiceHistory />);
        expect(await screen.findByRole('alert')).toHaveTextContent(/No se pudieron cargar las facturas/);
        expect(screen.getByRole('button', { name: 'Reintentar' })).toBeInTheDocument();
    });
});

describe('Compras: BankReconciliation', () => {
    it('usa PageHeader, selector de cuenta/período y tabs Pendientes/Conciliados/Depósitos/Resumen', async () => {
        renderInRouter(<BankReconciliation />);
        expect(await screen.findByRole('heading', { level: 1, name: 'Conciliación Bancaria' })).toHaveClass('ui-pageheader__title');
        const tablist = screen.getByRole('tablist', { name: 'Secciones de conciliación' });
        for (const name of [/Pendientes/, /Conciliados/, /Depósitos/, /Resumen/]) {
            expect(within(tablist).getByRole('tab', { name })).toBeInTheDocument();
        }
        const pending = await screen.findByRole('table', { name: 'Movimientos del sistema pendientes' });
        expect(within(pending).getByText('2,000.00')).toHaveClass('ui-cell--numeric');
        expect(mocks.api.get).toHaveBeenCalledWith('/advanced/reconciliation/bank/workspace', expect.objectContaining({
            params: expect.objectContaining({ bankAccount: 'BAC 1' }),
        }));
        noNativeControls();
    });

    it('concilia manualmente contra la referencia del voucher', async () => {
        mocks.api.post.mockResolvedValue({ data: { success: true, data: { groups: ['g2'], matched: 1 } } });
        renderInRouter(<BankReconciliation />);
        const pending = await screen.findByRole('table', { name: 'Movimientos del sistema pendientes' });
        await userEvent.click(within(pending).getByRole('checkbox', { name: 'Seleccionar Orden #70' }));
        await userEvent.click(screen.getByRole('button', { name: /Conciliar selección \(1\)/ }));
        const dialog = await screen.findByRole('dialog', { name: 'Conciliar movimientos' });
        fireEvent.change(within(dialog).getByLabelText(/Referencia \/ voucher/), { target: { value: 'V-77' } });
        await userEvent.click(within(dialog).getByRole('button', { name: 'Conciliar' }));
        expect(mocks.api.post).toHaveBeenCalledWith('/advanced/reconciliation/bank/match', expect.objectContaining({
            bankAccount: 'BAC 1',
            matches: [expect.objectContaining({ items: [{ source: 'POS', id: 7 }], voucher: 'V-77', mode: 'MANUAL' })],
        }));
    });

    it('con estado de cuenta importado exige elegir su línea en lugar del voucher', async () => {
        const now = new Date();
        const key = `bankRecon.lines:BAC 1:${now.getFullYear()}-${now.getMonth() + 1}`;
        window.sessionStorage.setItem(key, JSON.stringify([
            { id: 'L1', date: '2026-11-11', amount: 2000, reference: 'VISA-1', description: 'Lote Visa' },
            { id: 'L2', date: '2026-11-12', amount: 35, reference: null, description: 'Comisión' },
        ]));
        try {
            mocks.api.post.mockResolvedValue({ data: { success: true, data: { groups: ['g3'], matched: 1 } } });
            renderInRouter(<BankReconciliation />);
            const pending = await screen.findByRole('table', { name: 'Movimientos del sistema pendientes' });
            await userEvent.click(within(pending).getByRole('checkbox', { name: 'Seleccionar Orden #70' }));
            await userEvent.click(screen.getByRole('button', { name: /Conciliar selección \(1\)/ }));
            const dialog = await screen.findByRole('dialog', { name: 'Conciliar movimientos' });
            expect(within(dialog).queryByLabelText(/Referencia \/ voucher/)).toBeNull();
            expect(within(dialog).getByText(/2026-11-11 · VISA-1/)).toBeInTheDocument(); // preseleccionada por monto
            await userEvent.click(within(dialog).getByRole('button', { name: 'Conciliar' }));
            expect(mocks.api.post).toHaveBeenCalledWith('/advanced/reconciliation/bank/match', expect.objectContaining({
                matches: [expect.objectContaining({ items: [{ source: 'POS', id: 7 }], bankLine: { date: '2026-11-11', amount: 2000, reference: 'VISA-1', description: 'Lote Visa' } })],
            }));
        } finally {
            window.sessionStorage.removeItem(key);
        }
    });

    it('advierte los métodos de cobro sin cuenta asignada', async () => {
        mocks.api.get.mockImplementation(((url: string) => (url === '/advanced/reconciliation/bank/workspace'
            ? Promise.resolve({ data: { success: true, data: { ...bankWorkspace, paymentScope: { unassigned: [{ id: 3, name: 'Visa USD' }], assigned: [] } } } })
            : url === '/advanced/reconciliation/bank/accounts'
                ? Promise.resolve({ data: { success: true, data: [{ bankAccount: 'BAC 1', deposits: 2, lastDepositDate: isoDay(-1) }] } })
                : Promise.resolve({ data: { success: true, data: [] } }))) as never);
        renderInRouter(<BankReconciliation />);
        expect(await screen.findByText(/Visa USD no tienen cuenta bancaria asignada/)).toBeInTheDocument();
        // Sin sesión de administrador de empresa no se ofrece la asignación (el PUT la rechazaría).
        expect(screen.queryByRole('button', { name: /Asignar métodos de cobro/ })).toBeNull();
        expect(screen.getByText(/Pide a un administrador/)).toBeInTheDocument();
    });

    it('Conciliados lista los grupos y Resumen muestra indicadores con contexto', async () => {
        renderInRouter(<BankReconciliation />);
        await userEvent.click(await screen.findByRole('tab', { name: /Conciliados/ }));
        const matched = await screen.findByRole('table', { name: 'Partidas conciliadas' });
        expect(within(matched).getByText('DEP-1')).toBeInTheDocument();
        expect(within(matched).getByRole('button', { name: 'Deshacer conciliación' })).toBeEnabled();
        await userEvent.click(screen.getByRole('tab', { name: /Resumen/ }));
        expect(await screen.findByRole('table', { name: 'Composición de la diferencia' })).toBeInTheDocument();
        expect(screen.getByText('1 de 2 partidas · C$ 500.00 conciliado')).toBeInTheDocument();
        expect(screen.getByRole('button', { name: /Exportar Excel/ })).toBeInTheDocument();
        expect(screen.getByRole('button', { name: /Cerrar período/ })).toBeInTheDocument();
    });

    it('el formulario de depósito abre en FullScreenModal y exige monto', async () => {
        renderInRouter(<BankReconciliation />);
        await userEvent.click(await screen.findByRole('button', { name: /Registrar depósito/ }));
        const dialog = await screen.findByRole('dialog', { name: 'Registrar depósito bancario' });
        expect(dialog).toHaveClass('ui-fsm');
        fireEvent.change(within(dialog).getByLabelText(/Cuenta bancaria/), { target: { value: 'BAC 1' } });
        fireEvent.change(within(dialog).getByLabelText(/Referencia/), { target: { value: 'B-1' } });
        await userEvent.click(within(dialog).getByRole('button', { name: 'Registrar depósito' }));
        expect(mocks.api.post).not.toHaveBeenCalled();
    });

    it('en Depósitos un turno sin depositar se puede seleccionar y asociar', async () => {
        renderInRouter(<BankReconciliation />);
        await userEvent.click(await screen.findByRole('tab', { name: /Depósitos/ }));
        await userEvent.click(screen.getByRole('button', { name: /Turnos sin depositar/ }));
        const table = await screen.findByRole('table', { name: 'Turnos sin depositar' });
        expect(within(table).getByText('1,234.50')).toHaveClass('ui-cell--numeric');
        await userEvent.click(within(table).getByRole('checkbox', { name: 'Seleccionar turno 5' }));
        expect(screen.getByRole('button', { name: /Asociar 1 a un depósito/ })).toBeInTheDocument();
    });
});
