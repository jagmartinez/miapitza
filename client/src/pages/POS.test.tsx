// @vitest-environment jsdom
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { MemoryRouter } from 'react-router-dom';

const m = vi.hoisted(() => ({
    online: { value: true },
    tables: [{ id: 1, number: '1', capacity: 4, status: 'OCCUPIED', branchId: 1 }],
    menu: [
        { id: 10, name: 'Pizza', price: 100, active: true, categoryId: 1, category: { id: 1, name: 'Platos' } },
        { id: 11, name: 'Soda', price: 20, active: true, categoryId: 1, category: { id: 1, name: 'Platos' } },
    ],
    getActive: vi.fn(),
    getById: vi.fn(),
    addItem: vi.fn(),
    create: vi.fn(),
    sendToKitchen: vi.fn(),
    updatePricing: vi.fn(),
    updateFiscalCustomer: vi.fn(),
    issuePreInvoice: vi.fn(),
}));

vi.mock('../services/api', () => ({
    tablesAPI: { getAll: vi.fn().mockResolvedValue({ data: { data: m.tables } }) },
    menuAPI: {
        getAll: vi.fn().mockResolvedValue({ data: { data: m.menu } }),
        getAvailability: vi.fn().mockResolvedValue({ data: { data: null } }),
        getById: vi.fn(),
    },
    settingsAPI: { getAll: vi.fn().mockResolvedValue({ data: { data: {} } }) },
    categoriesAPI: { getAll: vi.fn().mockResolvedValue({ data: { data: [{ id: 1, name: 'Platos', active: true }] } }) },
    menuBrandsAPI: { getAll: vi.fn().mockResolvedValue({ data: { data: [] } }) },
    cashShiftsAPI: { getActiveStatus: vi.fn().mockResolvedValue({ data: { data: { hasActiveShift: true, shift: null, requiresClose: false, message: null } } }) },
    warehousesAPI: { getAll: vi.fn().mockResolvedValue({ data: { data: [] } }) },
    promotionsAPI: { validate: vi.fn() },
    invoicesAPI: { issuePreInvoice: (...a: unknown[]) => m.issuePreInvoice(...a) },
    ordersAPI: {
        getActive: (...a: unknown[]) => m.getActive(...a),
        getById: (...a: unknown[]) => m.getById(...a),
        addItem: (...a: unknown[]) => m.addItem(...a),
        create: (...a: unknown[]) => m.create(...a),
        sendToKitchen: (...a: unknown[]) => m.sendToKitchen(...a),
        updatePricing: (...a: unknown[]) => m.updatePricing(...a),
        updateFiscalCustomer: (...a: unknown[]) => m.updateFiscalCustomer(...a),
        cancel: vi.fn(),
    },
}));
vi.mock('../services/offlineManager', () => ({ offlineManager: { getStatus: () => m.online.value } }));
const auth = vi.hoisted(() => ({ user: { id: 1, branchId: 1, companyId: 1, roles: [{ name: 'ADMIN' }], role: { name: 'ADMIN' } } }));
vi.mock('../hooks/useAuth', () => ({ useAuth: () => auth }));
const toast = vi.hoisted(() => ({ error: vi.fn(), warning: vi.fn(), success: vi.fn(), info: vi.fn() }));
vi.mock('../context/ToastContext', () => ({ useAppToast: () => toast }));
const confirmCtx = vi.hoisted(() => ({ confirm: vi.fn().mockResolvedValue(true) }));
vi.mock('../context/ConfirmContext', () => ({ useConfirmDialog: () => confirmCtx }));
const currency = vi.hoisted(() => ({ symbol: 'C$', formatMoney: (n: number) => `C$${Number(n)}` }));
vi.mock('../hooks/useCurrency', () => ({ useCurrency: () => currency }));
vi.mock('../hooks/useSeatAccounts', () => ({ useSeatAccounts: () => false }));
vi.mock('../utils/websocket', () => ({ initializeWebSocket: vi.fn(), subscribeWebSocket: () => () => undefined, WS_EVENTS: {} }));
vi.mock('../services/notify', () => ({ notifyError: vi.fn() }));
vi.mock('../components/PaymentModal', () => ({ default: () => null }));
vi.mock('../components/TableSelectionModal', () => ({ default: () => null }));
vi.mock('../components/KitchenLineVoidModal', () => ({ default: () => null }));
vi.mock('../components/ThemeToggle', () => ({ default: () => null }));
vi.mock('../components/POSProductCard', () => ({
    default: ({ item, onClick }: { item: { name: string }; onClick: (item: unknown) => void }) => (
        <button type="button" onClick={() => onClick(item)}>{`Agregar ${item.name}`}</button>
    ),
}));
vi.mock('../components/OrderCart', () => ({
    default: ({ cart, footerActions }: { cart: Array<{ lineId: string; menuItem: { name: string }; quantity: number }>; footerActions: React.ReactNode }) => (
        <section aria-label="Carrito">
            <ul>{cart.map((line) => <li key={line.lineId}>{`${line.quantity} x ${line.menuItem.name}`}</li>)}</ul>
            {footerActions}
        </section>
    ),
}));

import POS from './POS';

const order = {
    id: 50, tableId: 1, table: { id: 1, number: '1' }, branchId: 1, status: 'SENT_TO_KITCHEN',
    total: 500, items: [{ id: 1, menuItemId: 10, quantity: 5, price: 100, subtotal: 500 }],
};

const renderPOS = () => render(<MemoryRouter><POS initialTableId={1} embedded /></MemoryRouter>);
const cartRegion = () => screen.getByRole('region', { name: 'Carrito' });
const addProduct = async (name: string) => userEvent.click(await screen.findByRole('button', { name: `Agregar ${name}` }));

describe('POS: envío de tandas y cobro', () => {
    beforeEach(() => {
        vi.clearAllMocks();
        localStorage.clear();
        m.online.value = true;
        m.getActive.mockResolvedValue({ data: { data: [order] } });
        m.getById.mockResolvedValue({ data: { data: order } });
        m.sendToKitchen.mockResolvedValue({ data: { data: {} } });
    });

    it('si una línea falla de forma definitiva, quita del carrito las ya guardadas y no las duplica al reenviar', async () => {
        m.addItem
            .mockResolvedValueOnce({ data: { data: { id: 2 } } })
            .mockRejectedValueOnce({ response: { status: 400, data: { message: 'Producto inactivo' } } });
        renderPOS();
        await addProduct('Pizza');
        await addProduct('Soda');
        await waitFor(() => expect(m.getActive).toHaveBeenCalled());
        await userEvent.click(within(cartRegion()).getByRole('button', { name: /Enviar a cocina/ }));

        await waitFor(() => expect(within(cartRegion()).queryByText('1 x Pizza')).toBeNull());
        expect(within(cartRegion()).getByText('1 x Soda')).toBeInTheDocument();
        expect(m.getById).toHaveBeenCalledWith(50);
        const messages = [...toast.warning.mock.calls, ...toast.error.mock.calls].map((call) => String(call[0]));
        expect(messages.some((text) => text.includes('1 de 2') && text.includes('Soda'))).toBe(true);

        m.addItem.mockResolvedValue({ data: { data: { id: 3 } } });
        await userEvent.click(within(cartRegion()).getByRole('button', { name: /Enviar a cocina/ }));
        await waitFor(() => expect(m.addItem).toHaveBeenCalledTimes(3));
        expect(m.addItem.mock.calls[2][1]).toMatchObject({ menuItemId: 11 });
    });

    it('un fallo ambiguo (5xx) conserva el carrito completo para reintentar con la misma clave', async () => {
        m.addItem
            .mockResolvedValueOnce({ data: { data: { id: 2 } } })
            .mockRejectedValueOnce({ response: { status: 503 } });
        renderPOS();
        await addProduct('Pizza');
        await addProduct('Soda');
        await waitFor(() => expect(m.getActive).toHaveBeenCalled());
        await userEvent.click(within(cartRegion()).getByRole('button', { name: /Enviar a cocina/ }));
        await waitFor(() => expect(toast.error).toHaveBeenCalled());
        expect(within(cartRegion()).getByText('1 x Pizza')).toBeInTheDocument();
        expect(within(cartRegion()).getByText('1 x Soda')).toBeInTheDocument();
    });

    it('sin conexión, una orden nueva en cola vacía el carrito y un segundo toque no encola otra', async () => {
        m.online.value = false;
        m.create.mockResolvedValue({ data: { success: true, _offline: true } });
        renderPOS();
        await addProduct('Pizza');
        await userEvent.click(within(cartRegion()).getByRole('button', { name: /Enviar a cocina/ }));
        await waitFor(() => expect(m.create).toHaveBeenCalledTimes(1));
        await waitFor(() => expect(within(cartRegion()).queryByText('1 x Pizza')).toBeNull());

        await userEvent.click(within(cartRegion()).getByRole('button', { name: /Cobrar/ }));
        fireEvent.keyDown(window, { key: 'k', ctrlKey: true });
        fireEvent.keyDown(window, { key: 'p', ctrlKey: true });
        expect(m.create).toHaveBeenCalledTimes(1);
    });

    it('Ctrl+K y Ctrl+P no relanzan el guardado mientras un cobro está en curso', async () => {
        let release: (value: unknown) => void = () => undefined;
        m.addItem.mockImplementation(() => new Promise((resolve) => { release = resolve; }));
        renderPOS();
        await addProduct('Pizza');
        await waitFor(() => expect(m.getActive).toHaveBeenCalled());
        await userEvent.click(within(cartRegion()).getByRole('button', { name: /Cobrar/ }));
        await waitFor(() => expect(m.addItem).toHaveBeenCalledTimes(1));

        fireEvent.keyDown(window, { key: 'k', ctrlKey: true });
        fireEvent.keyDown(window, { key: 'p', ctrlKey: true });
        await act(async () => { await Promise.resolve(); });
        expect(m.addItem).toHaveBeenCalledTimes(1);
        await act(async () => { release({ data: { data: { id: 2 } } }); });
    });

    it('el botón Cobrar no muestra solo el total del carrito cuando la mesa ya tiene productos enviados', async () => {
        renderPOS();
        await waitFor(() => expect(m.getActive).toHaveBeenCalled());
        await waitFor(() => expect(within(cartRegion()).getByRole('button', { name: /Cobrar/ })).toHaveTextContent('Cobrar C$500'));
        await addProduct('Pizza');
        const button = within(cartRegion()).getByRole('button', { name: /Cobrar/ });
        expect(button).not.toHaveTextContent('C$100');
        expect(button).toHaveTextContent(/Cobrar/);
    });
});
