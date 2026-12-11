import { AxiosError } from 'axios';
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { TablesScreen } from './TablesScreen';
import { activeOrders, makeApi, makeRealtime, result, userSession, type FakeTablesApi } from './testkit';
import { PrinterError } from '@web/printing/transport';
import { TableHasLocalOrderError } from '../../../data/waiterApi';

const ALL = ['orders.view', 'orders.create', 'payments.process', 'invoices.issue', 'tables.transfer', 'tables.group.manage'];

function setup(opts: { api?: FakeTablesApi; permissions?: string[] } = {}) {
    const api = opts.api ?? makeApi();
    const props = {
        session: userSession(opts.permissions ?? ALL),
        api,
        realtime: makeRealtime(),
        queue: null,
        invalidate: vi.fn().mockResolvedValue(undefined),
        onOpenOrder: vi.fn(),
        onSwitchUser: vi.fn(),
    };
    render(<TablesScreen {...props} />);
    return { ...props, api };
}

const tile = (id: number) => screen.getByTestId(`tile-${id}`);

/** Hold a tile for 500 ms (pointer down, wait, release). */
async function longPress(el: HTMLElement) {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    try {
        fireEvent.pointerDown(el);
        await act(async () => {
            vi.advanceTimersByTime(500);
        });
        fireEvent.pointerUp(el);
    } finally {
        vi.useRealTimers();
    }
}

function setOnline(online: boolean) {
    vi.spyOn(navigator, 'onLine', 'get').mockReturnValue(online);
    act(() => {
        window.dispatchEvent(new Event(online ? 'online' : 'offline'));
    });
}

afterEach(() => {
    vi.restoreAllMocks();
});

describe('open table', () => {
    it('opening sends guests and navigates to the order', async () => {
        const { api, onOpenOrder } = setup();
        await screen.findByTestId('tile-1');
        fireEvent.click(tile(1));
        const sheet = await screen.findByRole('dialog', { name: /Abrir mesa 1/ });
        expect(within(sheet).getByText('Salón · capacidad 4')).toBeInTheDocument();
        const open = within(sheet).getByRole('button', { name: 'Abrir y tomar pedido' });
        expect(open).toBeDisabled(); // pick the guests first
        fireEvent.click(within(sheet).getByRole('button', { name: '3' }));
        fireEvent.click(open);
        await waitFor(() => expect(api.createOrder).toHaveBeenCalledWith({ tableId: 1, guests: 3, orderType: 'DINE_IN' }, expect.objectContaining({ actionId: expect.any(String), meta: { label: 'Abrir mesa 1' } })));
        await waitFor(() => expect(onOpenOrder).toHaveBeenCalledWith(555, undefined, 1, '1'));
    });

    it('warns when the selected party exceeds the table capacity', async () => {
        setup();
        await screen.findByTestId('tile-1');
        fireEvent.click(tile(1));
        const sheet = await screen.findByRole('dialog', { name: /Abrir mesa 1/ });
        fireEvent.click(within(sheet).getByRole('button', { name: '4' }));
        expect(within(sheet).queryByText(/Supera la capacidad/)).toBeNull();
        fireEvent.click(within(sheet).getByRole('button', { name: '6' }));
        expect(within(sheet).getByText('Supera la capacidad de la mesa (4)')).toBeInTheDocument();
    });

    it('an order created offline opens with its temp id', async () => {
        const api = makeApi({ createOrder: vi.fn().mockResolvedValue({ success: true, _offline: true, entityTempId: 'order-1700-abcd1234', queueId: 1 }) });
        const { onOpenOrder } = setup({ api });
        await screen.findByTestId('tile-1');
        fireEvent.click(tile(1));
        fireEvent.click(await screen.findByRole('button', { name: '2' }));
        fireEvent.click(screen.getByRole('button', { name: 'Abrir y tomar pedido' }));
        await waitFor(() => expect(onOpenOrder).toHaveBeenCalledWith('order-1700-abcd1234', undefined, 1, '1'));
    });

    it('a table this device already opened offline opens that order instead of failing', async () => {
        const api = makeApi({ createOrder: vi.fn().mockRejectedValue(new TableHasLocalOrderError('order-1700-held0001')) });
        const { onOpenOrder } = setup({ api });
        await screen.findByTestId('tile-1');
        fireEvent.click(tile(1));
        fireEvent.click(await screen.findByRole('button', { name: '2' }));
        fireEvent.click(screen.getByRole('button', { name: 'Abrir y tomar pedido' }));
        await waitFor(() => expect(onOpenOrder).toHaveBeenCalledWith('order-1700-held0001', undefined, 1, '1'));
    });

    it('double tap on the open button creates one order', async () => {
        const { api } = setup();
        await screen.findByTestId('tile-1');
        fireEvent.click(tile(1));
        fireEvent.click(await screen.findByRole('button', { name: '2' }));
        const open = screen.getByRole('button', { name: 'Abrir y tomar pedido' });
        fireEvent.click(open);
        fireEvent.click(open);
        await waitFor(() => expect(api.createOrder).toHaveBeenCalledTimes(1));
    });

    it('dims guest counts above the capacity and suggests joining tables', async () => {
        setup();
        await screen.findByTestId('tile-1');
        fireEvent.click(tile(1));
        const sheet = await screen.findByRole('dialog');
        expect(within(sheet).getByRole('button', { name: '4' })).not.toHaveAttribute('data-over-capacity');
        expect(within(sheet).getByRole('button', { name: '5' })).toHaveAttribute('data-over-capacity', 'true');
        expect(within(sheet).getByText(/unir con otra mesa/i)).toBeInTheDocument();
        fireEvent.click(within(sheet).getByRole('button', { name: 'Más' }));
        expect(within(sheet).getByRole('button', { name: '9' })).toBeInTheDocument();
    });

    it('shows the server message when opening fails', async () => {
        const api = makeApi({ createOrder: vi.fn().mockRejectedValue(new AxiosError('fail', '400', undefined, null, { status: 400, data: { success: false, message: 'La mesa no está disponible' }, statusText: '', headers: {}, config: {} as never })) });
        setup({ api });
        await screen.findByTestId('tile-1');
        fireEvent.click(tile(1));
        fireEvent.click(await screen.findByRole('button', { name: '2' }));
        fireEvent.click(screen.getByRole('button', { name: 'Abrir y tomar pedido' }));
        expect(await screen.findByText('La mesa no está disponible')).toBeInTheDocument();
    });

    it('without orders.create the sheet has no open button', async () => {
        setup({ permissions: ['orders.view'] });
        await screen.findByTestId('tile-1');
        fireEvent.click(tile(1));
        const sheet = await screen.findByRole('dialog');
        expect(within(sheet).queryByRole('button', { name: 'Abrir y tomar pedido' })).toBeNull();
        expect(within(sheet).getByText(/permiso/i)).toBeInTheDocument();
    });

    it('tapping an occupied table opens its order', async () => {
        const { onOpenOrder } = setup();
        await screen.findByTestId('tile-2');
        fireEvent.click(tile(2));
        expect(onOpenOrder).toHaveBeenCalledWith(102, undefined, 2, '2');
    });
});

describe('table actions', () => {
    it('long press opens the sheet with table, area, waiter, unpaid total and chips', async () => {
        const { onOpenOrder } = setup();
        await screen.findByTestId('tile-2');
        await longPress(tile(2));
        const sheet = await screen.findByRole('dialog', { name: /Acciones de la mesa 2/ });
        expect(onOpenOrder).not.toHaveBeenCalled(); // the release after a long press is not a tap
        expect(within(sheet).getByText('Salón · Ana Perez')).toBeInTheDocument();
        expect(within(sheet).getByText('Mesa 2')).toBeInTheDocument();
        expect(await within(sheet).findByText('C$ 350')).toBeInTheDocument();
        for (const chip of ['3 personas', '25 min', '3 productos', '1 en cocina']) expect(within(sheet).getByText(chip)).toBeInTheDocument();
    });

    it('subtracts payments from the unpaid total', async () => {
        let release: (v: unknown) => void = () => undefined;
        const slow = new Promise((resolve) => {
            release = resolve;
        });
        setup({ api: makeApi({ orderDetail: vi.fn().mockReturnValue(slow) }) });
        await screen.findByTestId('tile-4');
        await longPress(tile(4));
        const sheet = await screen.findByRole('dialog');
        expect(within(sheet).getByText('—')).toBeInTheDocument(); // while the paid amount loads
        // /orders/active has no payments: the paid amount comes from the order detail (ACTIVE payments only)
        release({ id: 104, payments: [{ amount: '100.00', status: 'ACTIVE' }, { amount: '50.00', status: 'REVERSED' }] });
        expect(await within(sheet).findByText('C$ 400')).toBeInTheDocument();
    });

    it('actions sheet hides buttons without permission', async () => {
        setup({ permissions: ['orders.view'] });
        await screen.findByTestId('tile-2');
        await longPress(tile(2));
        const sheet = await screen.findByRole('dialog');
        expect(within(sheet).getByRole('button', { name: 'Ver pedido' })).toBeInTheDocument();
        for (const name of ['Cobrar', 'Trasladar', 'Unir', 'Factura']) expect(within(sheet).queryByRole('button', { name })).toBeNull();
    });

    it('Cobrar needs both payments.process and invoices.issue', async () => {
        setup({ permissions: ['orders.view', 'payments.process'] });
        await screen.findByTestId('tile-2');
        await longPress(tile(2));
        const sheet = await screen.findByRole('dialog');
        expect(within(sheet).queryByRole('button', { name: 'Cobrar' })).toBeNull();
    });

    it('Ver pedido and Cobrar open the order with their intent', async () => {
        const { onOpenOrder } = setup();
        await screen.findByTestId('tile-2');
        await longPress(tile(2));
        fireEvent.click(within(await screen.findByRole('dialog')).getByRole('button', { name: 'Cobrar' }));
        expect(onOpenOrder).toHaveBeenCalledWith(102, 'pay', 2, '2');
    });

    it('transfer completes by tapping a destination table', async () => {
        const { api } = setup();
        await screen.findByTestId('tile-2');
        await longPress(tile(2));
        fireEvent.click(within(await screen.findByRole('dialog')).getByRole('button', { name: /Trasladar/ }));
        expect(screen.queryByRole('dialog')).toBeNull();
        expect(screen.getByText(/Elige la mesa destino/)).toBeInTheDocument();
        fireEvent.click(tile(7)); // reserved: the server rejects it, so it is not offered
        expect(api.transfer).not.toHaveBeenCalled();
        fireEvent.click(tile(1));
        await waitFor(() => expect(api.transfer).toHaveBeenCalledWith({ sourceTableId: 2, destinationTableId: 1, orderId: 102 }));
        expect(await screen.findByText('Mesa 2 trasladada a la mesa 1')).toBeInTheDocument();
        expect(screen.queryByText(/Elige la mesa destino/)).toBeNull();
    });

    it('Unir joins the chosen free table to this one', async () => {
        const { api } = setup();
        await screen.findByTestId('tile-2');
        await longPress(tile(2));
        fireEvent.click(within(await screen.findByRole('dialog')).getByRole('button', { name: /Unir/ }));
        fireEvent.click(tile(1));
        await waitFor(() => expect(api.groupTables).toHaveBeenCalledWith({ primaryTableId: 2, memberTableIds: [1] }));
    });

    it('cancelling the destination mode leaves everything as it was', async () => {
        const { api } = setup();
        await screen.findByTestId('tile-2');
        await longPress(tile(2));
        fireEvent.click(within(await screen.findByRole('dialog')).getByRole('button', { name: /Trasladar/ }));
        fireEvent.click(screen.getByRole('button', { name: 'Cancelar' }));
        expect(screen.queryByText(/Elige la mesa destino/)).toBeNull();
        expect(api.transfer).not.toHaveBeenCalled();
    });

    it('offline shows "requiere conexión" for transfer', async () => {
        const { api } = setup();
        await screen.findByTestId('tile-2');
        setOnline(false);
        await longPress(tile(2));
        const sheet = await screen.findByRole('dialog');
        const transfer = within(sheet).getByRole('button', { name: /Trasladar/ });
        expect(transfer).toBeDisabled();
        expect(within(transfer).getByText('requiere conexión')).toBeInTheDocument();
        expect(within(sheet).getByRole('button', { name: /Unir/ })).toBeDisabled();
        fireEvent.click(transfer);
        expect(api.transfer).not.toHaveBeenCalled();
    });

    it('transfer of an order that has not synced explains it needs a connection', async () => {
        const err = Object.assign(new Error('El pedido aún no se sincroniza; esta operación requiere conexión'), { name: 'OrderNotSyncedError' });
        const api = makeApi({ transfer: vi.fn().mockRejectedValue(err) });
        setup({ api });
        await screen.findByTestId('tile-2');
        await longPress(tile(2));
        fireEvent.click(within(await screen.findByRole('dialog')).getByRole('button', { name: /Trasladar/ }));
        fireEvent.click(tile(1));
        expect(await screen.findByText(/requiere conexión/)).toBeInTheDocument();
    });
    it('offline shows a dash instead of a total it cannot know', async () => {
        const { api } = setup();
        await screen.findByTestId('tile-4');
        setOnline(false);
        await longPress(tile(4));
        const sheet = await screen.findByRole('dialog');
        expect(within(sheet).getByText('—')).toBeInTheDocument();
        expect(api.orderDetail).not.toHaveBeenCalled();
    });

    it('a failed paid-amount lookup keeps the dash', async () => {
        const api = makeApi({ orderDetail: vi.fn().mockRejectedValue(new Error('x')) });
        setup({ api });
        await screen.findByTestId('tile-4');
        await longPress(tile(4));
        const sheet = await screen.findByRole('dialog');
        await waitFor(() => expect(api.orderDetail).toHaveBeenCalledWith(104));
        expect(within(sheet).getByText('—')).toBeInTheDocument();
    });

    it('destination mode ignores Mis mesas so free tables can be picked', async () => {
        const { api } = setup();
        await screen.findByTestId('tile-2');
        fireEvent.click(screen.getByRole('button', { name: 'Mis mesas' }));
        expect(screen.queryByTestId('tile-1')).toBeNull();
        await longPress(tile(2));
        fireEvent.click(within(await screen.findByRole('dialog')).getByRole('button', { name: /Trasladar/ }));
        fireEvent.click(await screen.findByTestId('tile-1'));
        await waitFor(() => expect(api.transfer).toHaveBeenCalledWith({ sourceTableId: 2, destinationTableId: 1, orderId: 102 }));
    });

    it('transfer also accepts an occupied destination, like the server', async () => {
        const { api } = setup();
        await screen.findByTestId('tile-2');
        await longPress(tile(2));
        fireEvent.click(within(await screen.findByRole('dialog')).getByRole('button', { name: /Trasladar/ }));
        fireEvent.click(tile(3));
        await waitFor(() => expect(api.transfer).toHaveBeenCalledWith({ sourceTableId: 2, destinationTableId: 3, orderId: 102 }));
    });

    it('Unir only offers ungrouped, available tables', async () => {
        const { api } = setup();
        await screen.findByTestId('tile-2');
        await longPress(tile(2));
        fireEvent.click(within(await screen.findByRole('dialog')).getByRole('button', { name: /Unir/ }));
        fireEvent.click(tile(7)); // reserved
        expect(api.groupTables).not.toHaveBeenCalled();
    });

    it('a press shorter than 500 ms is a tap, not a long press', async () => {
        const { onOpenOrder } = setup();
        await screen.findByTestId('tile-2');
        vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
        try {
            fireEvent.pointerDown(tile(2));
            await act(async () => {
                vi.advanceTimersByTime(499);
            });
            fireEvent.pointerUp(tile(2));
            fireEvent.click(tile(2));
            await act(async () => {
                vi.advanceTimersByTime(1000);
            });
        } finally {
            vi.useRealTimers();
        }
        expect(screen.queryByRole('dialog')).toBeNull();
        expect(onOpenOrder).toHaveBeenCalledWith(102, undefined, 2, '2');
    });
});

describe('Factura tile', () => {
    const INVOICED = (orders = activeOrders) => orders.map((o) => (o.id === 104 ? { ...o, invoiceNumber: 'F-7' } : o));
    const sheetOf = async (tileId: number) => {
        await screen.findByTestId(`tile-${tileId}`);
        await longPress(tile(tileId));
        return screen.findByRole('dialog');
    };
    const setupInvoiced = (permissions: string[], over: { invoicePdf?: ReturnType<typeof vi.fn> } = {}) => {
        const sharePdf = vi.fn().mockResolvedValue(undefined);
        const invoicePdf = over.invoicePdf ?? vi.fn().mockResolvedValue(new Blob(['%PDF']));
        const api = makeApi({ activeOrders: vi.fn().mockResolvedValue(result(INVOICED())), invoicePdf } as never);
        const props = { session: userSession(permissions), api, realtime: makeRealtime(), queue: null, invalidate: vi.fn().mockResolvedValue(undefined), onOpenOrder: vi.fn(), onSwitchUser: vi.fn(), printer: { sharePdf } };
        render(<TablesScreen {...props} />);
        return { sharePdf, invoicePdf };
    };

    it('Factura tile hidden without permission or invoice', async () => {
        // an invoiced order, but the user may only issue (the PDF route needs invoices.view)
        setupInvoiced(ALL);
        expect(within(await sheetOf(4)).queryByRole('button', { name: 'Factura' })).toBeNull();
        cleanup();
        // may view and issue, but table 2's order has no invoice yet
        setupInvoiced([...ALL, 'invoices.view']);
        expect(within(await sheetOf(2)).queryByRole('button', { name: 'Factura' })).toBeNull();
        cleanup();
        // may view but not issue
        setupInvoiced(['orders.view', 'tables.transfer', 'invoices.view']);
        expect(within(await sheetOf(4)).queryByRole('button', { name: 'Factura' })).toBeNull();
    });

    it('opens the invoice PDF of the order from the tile', async () => {
        const { sharePdf, invoicePdf } = setupInvoiced([...ALL, 'invoices.view']);
        const sheet = await sheetOf(4);
        fireEvent.click(within(sheet).getByRole('button', { name: 'Factura' }));
        await waitFor(() => expect(sharePdf).toHaveBeenCalledTimes(1));
        expect(invoicePdf).toHaveBeenCalledWith(104);
        expect(sharePdf.mock.calls[0][1]).toBe('factura-F-7.pdf');
    });

    it('pdf download failure shows a retry message', async () => {
        const invoicePdf = vi.fn().mockRejectedValueOnce(new Error('Network Error')).mockResolvedValue(new Blob(['%PDF']));
        const { sharePdf } = setupInvoiced([...ALL, 'invoices.view'], { invoicePdf });
        const sheet = await sheetOf(4);
        fireEvent.click(within(sheet).getByRole('button', { name: 'Factura' }));
        expect(await within(sheet).findByRole('alert')).toHaveTextContent('No se pudo abrir la factura');
        expect(sharePdf).not.toHaveBeenCalled();
        fireEvent.click(within(sheet).getByRole('button', { name: 'Factura' })); // tapping again retries
        await waitFor(() => expect(sharePdf).toHaveBeenCalledTimes(1));
        expect(within(sheet).queryByRole('alert')).toBeNull();
    });
});

describe('Bluetooth printing from the sheet', () => {
    const SNAP = { invoiceNumber: 'PRE-9' };
    function setupBt(permissions: string[], over: { printInvoice?: ReturnType<typeof vi.fn>; configured?: boolean; preInvoiced?: boolean; unsent?: boolean } = {}) {
        const sharePdf = vi.fn().mockResolvedValue(undefined);
        const printInvoice = over.printInvoice ?? vi.fn().mockResolvedValue(undefined);
        const preinvoice = vi.fn().mockResolvedValue(SNAP);
        const invoiceData = vi.fn().mockResolvedValue({ invoiceNumber: 'F-7' });
        const invoicePdf = vi.fn().mockResolvedValue(new Blob(['%PDF']));
        const api = makeApi({ activeOrders: vi.fn().mockResolvedValue(result(activeOrders.map((o) => (o.id === 104 ? { ...o, invoiceNumber: 'F-7' } : o.id === 102 && over.preInvoiced ? { ...o, preInvoicedAt: '2026-12-08T10:00:00Z' } : o.id === 102 && !over.unsent ? { ...o, items: o.items.map((i) => ({ ...i, sentAt: i.sentAt ?? '2026-12-08T09:00:00Z' })) } : o)))), preinvoice, invoiceData, invoicePdf } as never);
        const printer = { sharePdf, printInvoice, configured: vi.fn().mockResolvedValue(over.configured ?? true) };
        render(<TablesScreen session={userSession(permissions)} api={api} realtime={makeRealtime()} queue={null} invalidate={vi.fn().mockResolvedValue(undefined)} onOpenOrder={vi.fn()} onSwitchUser={vi.fn()} printer={printer as never} />);
        return { sharePdf, printInvoice, preinvoice, invoiceData, invoicePdf, printer };
    }
    const sheetOf = async (id: number) => {
        await screen.findByTestId(`tile-${id}`);
        await longPress(tile(id));
        return screen.findByRole('dialog');
    };

    it('Imprimir cuenta issues the pre-invoice and prints it as a cuenta', async () => {
        const { printInvoice, preinvoice } = setupBt(ALL);
        const sheet = await sheetOf(2);
        fireEvent.click(await within(sheet).findByRole('button', { name: 'Imprimir cuenta' }));
        const dialog = await screen.findByRole('alertdialog', { name: 'Imprimir cuenta' });
        expect(dialog).toHaveTextContent('Se emitirá la prefactura y la mesa ya no podrá agregar productos, propina ni datos fiscales. ¿Continuar?');
        fireEvent.click(within(dialog).getByRole('button', { name: 'Continuar' }));
        await waitFor(() => expect(printInvoice).toHaveBeenCalledTimes(1));
        expect(preinvoice).toHaveBeenCalledWith(102);
        expect(printInvoice.mock.calls[0][1]).toBe('cuenta');
        await expect(printInvoice.mock.calls[0][0]()).resolves.toBe(SNAP);
    });

    it('Imprimir cuenta con productos sin enviar a cocina no emite la prefactura y lo explica', async () => {
        const { printInvoice, preinvoice } = setupBt(ALL, { unsent: true });
        const sheet = await sheetOf(2);
        fireEvent.click(await within(sheet).findByRole('button', { name: 'Imprimir cuenta' }));
        expect(await within(sheet).findByText('Envía a cocina los productos nuevos antes de imprimir la cuenta.')).toBeInTheDocument();
        expect(screen.queryByRole('alertdialog', { name: 'Imprimir cuenta' })).toBeNull();
        expect(preinvoice).not.toHaveBeenCalled();
        expect(printInvoice).not.toHaveBeenCalled();
    });

    it('a printer failure explains why and the tile retries', async () => {
        const printInvoice = vi.fn().mockRejectedValueOnce(new PrinterError('permission')).mockResolvedValue(undefined);
        setupBt(ALL, { printInvoice });
        const sheet = await sheetOf(2);
        fireEvent.click(await within(sheet).findByRole('button', { name: 'Imprimir cuenta' }));
        const dialog = await screen.findByRole('alertdialog', { name: 'Imprimir cuenta' });
        expect(dialog).toHaveTextContent('Se emitirá la prefactura y la mesa ya no podrá agregar productos, propina ni datos fiscales. ¿Continuar?');
        fireEvent.click(within(dialog).getByRole('button', { name: 'Continuar' }));
        expect(await within(sheet).findByRole('alert')).toHaveTextContent('Sin permiso de Bluetooth');
        fireEvent.click(within(sheet).getByRole('button', { name: 'Imprimir cuenta' }));
        fireEvent.click(within(await screen.findByRole('alertdialog', { name: 'Imprimir cuenta' })).getByRole('button', { name: 'Continuar' }));
        await waitFor(() => expect(printInvoice).toHaveBeenCalledTimes(2));
        await waitFor(() => expect(within(sheet).queryByRole('alert')).toBeNull());
    });

    it('with a printer, Factura prints it and Compartir PDF shares the PDF', async () => {
        const { printInvoice, invoiceData, sharePdf, invoicePdf } = setupBt([...ALL, 'invoices.view']);
        const sheet = await sheetOf(4);
        expect(within(sheet).queryByRole('button', { name: 'Imprimir cuenta' })).toBeNull(); // already invoiced
        fireEvent.click(await within(sheet).findByRole('button', { name: 'Factura' }));
        await waitFor(() => expect(printInvoice).toHaveBeenCalledTimes(1));
        expect(printInvoice.mock.calls[0][1]).toBe('factura');
        await printInvoice.mock.calls[0][0]();
        expect(invoiceData).toHaveBeenCalledWith(104);
        expect(sharePdf).not.toHaveBeenCalled();
        await waitFor(() => expect(within(sheet).getByRole('button', { name: 'Compartir PDF' })).toBeEnabled());
        fireEvent.click(within(sheet).getByRole('button', { name: 'Compartir PDF' }));
        await waitFor(() => expect(sharePdf).toHaveBeenCalledTimes(1));
        expect(invoicePdf).toHaveBeenCalledWith(104);
    });

    it('without a printer there is no Imprimir cuenta and Factura shares the PDF as always', async () => {
        const { sharePdf, printInvoice } = setupBt([...ALL, 'invoices.view'], { configured: false });
        const sheet = await sheetOf(4);
        await within(sheet).findByRole('button', { name: 'Factura' });
        expect(within(sheet).queryByRole('button', { name: /Imprimir cuenta|Compartir PDF/ })).toBeNull();
        fireEvent.click(within(sheet).getByRole('button', { name: 'Factura' }));
        await waitFor(() => expect(sharePdf).toHaveBeenCalledTimes(1));
        expect(printInvoice).not.toHaveBeenCalled();
    });

    it('Cancelar en la confirmación no emite la prefactura ni imprime', async () => {
        const { preinvoice, printInvoice } = setupBt(ALL);
        const sheet = await sheetOf(2);
        fireEvent.click(await within(sheet).findByRole('button', { name: 'Imprimir cuenta' }));
        const dialog = await screen.findByRole('alertdialog', { name: 'Imprimir cuenta' });
        fireEvent.click(within(dialog).getByRole('button', { name: 'Cancelar' }));
        expect(screen.queryByRole('alertdialog')).toBeNull();
        expect(preinvoice).not.toHaveBeenCalled();
        expect(printInvoice).not.toHaveBeenCalled();
    });

    it('con prefactura ya emitida imprime directo, sin confirmación', async () => {
        const { preinvoice, printInvoice } = setupBt(ALL, { preInvoiced: true });
        const sheet = await sheetOf(2);
        fireEvent.click(await within(sheet).findByRole('button', { name: 'Imprimir cuenta' }));
        expect(screen.queryByRole('alertdialog')).toBeNull();
        await waitFor(() => expect(printInvoice).toHaveBeenCalledTimes(1));
        expect(preinvoice).toHaveBeenCalledWith(102);
    });
});

describe('Anular prefactura', () => {
    const FROZEN = '2026-12-08T10:00:00Z';
    function setupReverse(permissions: string[], over: { reverse?: ReturnType<typeof vi.fn>; order?: Record<string, unknown> } = {}) {
        const reversePreinvoice = over.reverse ?? vi.fn().mockResolvedValue(undefined);
        const orders = activeOrders.map((o) => (o.id === 102 ? { ...o, preInvoicedAt: FROZEN, ...over.order } : o));
        const api = makeApi({ activeOrders: vi.fn().mockResolvedValue(result(orders)), reversePreinvoice } as never);
        render(<TablesScreen session={userSession(permissions)} api={api} realtime={makeRealtime()} queue={null} invalidate={vi.fn().mockResolvedValue(undefined)} onOpenOrder={vi.fn()} onSwitchUser={vi.fn()} />);
        return { api, reversePreinvoice };
    }
    const sheetOf = async () => {
        await screen.findByTestId('tile-2');
        await longPress(tile(2));
        return screen.findByRole('dialog', { name: /Acciones de la mesa 2/ });
    };
    const openDialog = async () => {
        const sheet = await sheetOf();
        fireEvent.click(within(sheet).getByRole('button', { name: 'Anular prefactura' }));
        return screen.findByRole('alertdialog', { name: 'Anular prefactura' });
    };

    it('the tile is hidden without preInvoicedAt, with an invoice number, or without invoices.issue', async () => {
        setupReverse(ALL, { order: { preInvoicedAt: null } });
        expect(within(await sheetOf()).queryByRole('button', { name: 'Anular prefactura' })).toBeNull();
        cleanup();
        setupReverse(ALL, { order: { invoiceNumber: 'F-1' } });
        expect(within(await sheetOf()).queryByRole('button', { name: 'Anular prefactura' })).toBeNull();
        cleanup();
        setupReverse(['orders.view', 'tables.transfer']);
        expect(within(await sheetOf()).queryByRole('button', { name: 'Anular prefactura' })).toBeNull();
    });

    it('offline the tile is disabled and says it needs a connection', async () => {
        setupReverse(ALL);
        await screen.findByTestId('tile-2');
        setOnline(false);
        await longPress(tile(2));
        const tileBtn = within(await screen.findByRole('dialog')).getByRole('button', { name: /Anular prefactura/ });
        expect(tileBtn).toBeDisabled();
        expect(within(tileBtn).getByText('requiere conexión')).toBeInTheDocument();
    });

    it('Anular stays disabled until the trimmed reason has 3 characters; the field caps at 500', async () => {
        setupReverse(ALL);
        const dialog = await openDialog();
        const anular = within(dialog).getByRole('button', { name: 'Anular' });
        const motivo = within(dialog).getByLabelText('Motivo');
        expect(motivo).toHaveAttribute('maxlength', '500');
        expect(anular).toBeDisabled();
        fireEvent.change(motivo, { target: { value: '  ab  ' } });
        expect(anular).toBeDisabled();
        fireEvent.change(motivo, { target: { value: '  abc ' } });
        expect(anular).toBeEnabled();
    });

    it('Cancelar closes the dialog without calling the API', async () => {
        const { reversePreinvoice } = setupReverse(ALL);
        const dialog = await openDialog();
        fireEvent.change(within(dialog).getByLabelText('Motivo'), { target: { value: 'error de mesa' } });
        fireEvent.click(within(dialog).getByRole('button', { name: 'Cancelar' }));
        expect(screen.queryByRole('alertdialog')).toBeNull();
        expect(reversePreinvoice).not.toHaveBeenCalled();
    });

    it('Anular sends the trimmed reason once, closes everything, refreshes and tells the waiter', async () => {
        let release: () => void = () => undefined;
        const reverse = vi.fn().mockReturnValue(new Promise<void>((r) => (release = r)));
        const { api } = setupReverse(ALL, { reverse });
        const dialog = await openDialog();
        fireEvent.change(within(dialog).getByLabelText('Motivo'), { target: { value: '  cliente pidió cambios  ' } });
        const anular = within(dialog).getByRole('button', { name: 'Anular' });
        const before = api.activeOrders.mock.calls.length;
        fireEvent.click(anular);
        fireEvent.click(anular); // double tap
        expect(anular).toBeDisabled();
        expect(reverse).toHaveBeenCalledTimes(1);
        expect(reverse).toHaveBeenCalledWith(102, 'cliente pidió cambios');
        await act(async () => release());
        await waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull());
        expect(screen.queryByRole('dialog')).toBeNull();
        expect(await screen.findByText('Prefactura anulada. Ya puedes agregar productos a la misma cuenta.')).toBeInTheDocument();
        await waitFor(() => expect(api.activeOrders.mock.calls.length).toBeGreaterThan(before));
    });

    it('a server error shows inside the dialog, which stays open and can retry', async () => {
        const rejection = new AxiosError('fail', '400', undefined, null, { status: 400, data: { success: false, message: 'El motivo para revertir la prefactura debe tener entre 3 y 500 caracteres' }, statusText: '', headers: {}, config: {} as never });
        const reverse = vi.fn().mockRejectedValueOnce(rejection).mockResolvedValue(undefined);
        setupReverse(ALL, { reverse });
        const dialog = await openDialog();
        fireEvent.change(within(dialog).getByLabelText('Motivo'), { target: { value: 'abc' } });
        fireEvent.click(within(dialog).getByRole('button', { name: 'Anular' }));
        expect(await within(dialog).findByRole('alert')).toHaveTextContent('El motivo para revertir la prefactura debe tener entre 3 y 500 caracteres');
        expect(screen.getByRole('alertdialog', { name: 'Anular prefactura' })).toBeInTheDocument();
        await waitFor(() => expect(within(dialog).getByRole('button', { name: 'Anular' })).toBeEnabled());
        fireEvent.click(within(dialog).getByRole('button', { name: 'Anular' }));
        await waitFor(() => expect(reverse).toHaveBeenCalledTimes(2));
    });
});
