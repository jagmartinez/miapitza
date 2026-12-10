import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { PrinterError } from '@web/printing/transport';
import { OrderScreen } from './OrderScreen';
import { makeApi, makeDrafts, makeRealtime, orderOf, serverItem, userSession, ALL_PERMISSIONS } from './testkit';

const snapshot = { invoiceNumber: 'PRE-9', orderId: 102 };

function setup(opts: { order?: unknown; permissions?: string[]; printer?: Record<string, unknown> | null } = {}) {
    const api = makeApi({
        orderDetail: vi.fn().mockResolvedValue(opts.order ?? orderOf([serverItem(1, 1, 'Pizza Margarita', { quantity: 2, subtotal: '200.00' }), serverItem(2, 2, 'Cola', { seat: 2, subtotal: '30.00' })], { total: '264.50', tax: '34.50' })),
        preinvoice: vi.fn().mockResolvedValue(snapshot),
    });
    const printer =
        opts.printer === null
            ? { configured: vi.fn().mockResolvedValue(false), printOrder: vi.fn(), printInvoice: vi.fn() }
            : { configured: vi.fn().mockResolvedValue(true), printOrder: vi.fn().mockResolvedValue(undefined), printInvoice: vi.fn().mockResolvedValue(undefined), ...(opts.printer ?? {}) };
    const invalidate = vi.fn().mockResolvedValue(undefined);
    const realtime = makeRealtime();
    render(
        <OrderScreen
            session={userSession(opts.permissions ?? ALL_PERMISSIONS)}
            api={api}
            drafts={makeDrafts()}
            realtime={realtime}
            queue={null}
            orderId={102}
            tableId={2}
            intent="view"
            invalidate={invalidate}
            onBack={vi.fn()}
            branchName="Sucursal Centro"
            printer={printer as never}
        />,
    );
    return { api, printer, invalidate, realtime };
}

async function openMore() {
    await screen.findAllByText('Pizza Margarita');
    fireEvent.click(screen.getAllByRole('button', { name: 'Más acciones' })[0]);
    return screen.findByRole('dialog', { name: 'Más acciones' });
}

afterEach(() => {
    cleanup();
    vi.restoreAllMocks();
});

describe('OrderScreen printing', () => {
    it('without a configured printer there are no print actions', async () => {
        const { printer } = setup({ printer: null });
        await waitFor(() => expect(printer.configured).toHaveBeenCalled());
        const sheet = await openMore();
        expect(within(sheet).queryByRole('button', { name: 'Imprimir pedido' })).not.toBeInTheDocument();
        expect(within(sheet).queryByRole('button', { name: 'Imprimir cuenta' })).not.toBeInTheDocument();
    });

    it('Imprimir pedido prints the saved lines with the order header and totals, issuing nothing', async () => {
        const { printer, api } = setup();
        const sheet = await openMore();
        fireEvent.click(await within(sheet).findByRole('button', { name: 'Imprimir pedido' }));
        await waitFor(() => expect(printer.printOrder).toHaveBeenCalledTimes(1));
        const data = printer.printOrder.mock.calls[0][0];
        expect(data).toMatchObject({ branchName: 'Sucursal Centro', table: 'Mesa 2', orderNumber: '102', waiter: 'Ana Perez', guests: 3, currencySymbol: 'C$', subtotal: 230, tax: 34.5, total: 264.5 });
        expect(data.items).toEqual([
            expect.objectContaining({ quantity: 2, name: 'Pizza Margarita', subtotal: 200, seat: null }),
            expect.objectContaining({ quantity: 1, name: 'Cola', subtotal: 30, seat: 2 }),
        ]);
        expect(await screen.findByRole('status')).toHaveTextContent('Pedido impreso.');
        expect(api.preinvoice).not.toHaveBeenCalled();
        expect(printer.printInvoice).not.toHaveBeenCalled();
    });

    it('unsent drafts are left out and the message says so', async () => {
        const { printer } = setup();
        await screen.findByText('Pizza Margarita');
        const grid = await screen.findByRole('region', { name: 'Productos' });
        const pizza = await within(grid).findByRole('button', { name: /^Pizza Margarita/ });
        await waitFor(() => expect(pizza).toBeEnabled());
        fireEvent.click(pizza);
        await screen.findByRole('button', { name: /Enviar a cocina · 1/ });
        const sheet = await openMore();
        fireEvent.click(await within(sheet).findByRole('button', { name: 'Imprimir pedido' }));
        await waitFor(() => expect(printer.printOrder).toHaveBeenCalledTimes(1));
        expect(printer.printOrder.mock.calls[0][0].items).toHaveLength(2);
        expect(await screen.findByRole('status')).toHaveTextContent('Pedido impreso: no incluye 1 producto nuevo del ticket.');
    });

    it('saved lines not sent to the kitchen print marked; a moved line without seat never reads "Otra mesa"', async () => {
        const { printer } = setup({
            order: orderOf([serverItem(1, 1, 'Pizza Margarita', { originTableId: 9 }), serverItem(3, 2, 'Cola', { sentAt: null })], { total: '115.00' }),
        });
        const sheet = await openMore();
        fireEvent.click(await within(sheet).findByRole('button', { name: 'Imprimir pedido' }));
        await waitFor(() => expect(printer.printOrder).toHaveBeenCalledTimes(1));
        const [pizza, cola] = printer.printOrder.mock.calls[0][0].items;
        expect(pizza).toMatchObject({ unsent: false, originTableNumber: null });
        expect(cola).toMatchObject({ unsent: true });
        expect(await screen.findByRole('status')).toHaveTextContent('Pedido impreso: 1 producto marcado (sin enviar).');
    });

    it('the full ticket screen offers the print actions and shows their result', async () => {
        const { printer } = setup();
        await screen.findAllByText('Pizza Margarita');
        fireEvent.click(screen.getByRole('button', { name: /Ver ticket completo|Ticket completo|Ampliar/ }));
        const full = await screen.findByRole('region', { name: 'Ticket completo' });
        fireEvent.click(within(full).getByRole('button', { name: 'Más acciones' }));
        fireEvent.click(await within(await screen.findByRole('dialog', { name: 'Más acciones' })).findByRole('button', { name: 'Imprimir pedido' }));
        await waitFor(() => expect(printer.printOrder).toHaveBeenCalledTimes(1));
        expect(await within(full).findByRole('status')).toHaveTextContent('Pedido impreso.');
    });

    it('a printer failure is explained', async () => {
        setup({ printer: { printOrder: vi.fn().mockRejectedValue(new PrinterError('unavailable')) } });
        const sheet = await openMore();
        fireEvent.click(await within(sheet).findByRole('button', { name: 'Imprimir pedido' }));
        expect(await screen.findByRole('alert')).toHaveTextContent(/^No se pudo imprimir el pedido: /);
    });

    it('a print failure after the pre-invoice survives later order reloads', async () => {
        const { api, realtime } = setup({ printer: { printInvoice: vi.fn().mockRejectedValue(new PrinterError('unavailable')) } });
        const sheet = await openMore();
        fireEvent.click(await within(sheet).findByRole('button', { name: 'Imprimir cuenta' }));
        fireEvent.click(within(await screen.findByRole('alertdialog', { name: 'Imprimir cuenta' })).getByRole('button', { name: 'Continuar' }));
        expect(await screen.findByRole('alert')).toHaveTextContent(/^No se pudo imprimir la cuenta: /);
        const loads = api.orderDetail.mock.calls.length;
        realtime.emit('TABLE_STATUS_CHANGED', { tableId: 9 });
        await waitFor(() => expect(api.orderDetail.mock.calls.length).toBeGreaterThan(loads));
        await new Promise((r) => setTimeout(r, 50));
        expect(screen.getByRole('alert')).toHaveTextContent(/^No se pudo imprimir la cuenta: /);
    });

    it('Imprimir cuenta confirms, issues the pre-invoice and prints the cuenta', async () => {
        const { printer, api, invalidate } = setup();
        const sheet = await openMore();
        fireEvent.click(await within(sheet).findByRole('button', { name: 'Imprimir cuenta' }));
        const confirm = await screen.findByRole('alertdialog', { name: 'Imprimir cuenta' });
        expect(confirm).toHaveTextContent('Se emitirá la prefactura');
        expect(api.preinvoice).not.toHaveBeenCalled();
        fireEvent.click(within(confirm).getByRole('button', { name: 'Continuar' }));
        await waitFor(() => expect(printer.printInvoice).toHaveBeenCalledTimes(1));
        expect(api.preinvoice).toHaveBeenCalledWith(102);
        expect(printer.printInvoice.mock.calls[0][1]).toBe('cuenta');
        await expect(printer.printInvoice.mock.calls[0][0]()).resolves.toBe(snapshot);
        expect(await screen.findByRole('status')).toHaveTextContent('Cuenta impresa.');
        expect(invalidate).toHaveBeenCalled();
    });

    it('Cancelar on the confirmation issues nothing', async () => {
        const { api } = setup();
        const sheet = await openMore();
        fireEvent.click(await within(sheet).findByRole('button', { name: 'Imprimir cuenta' }));
        fireEvent.click(within(await screen.findByRole('alertdialog', { name: 'Imprimir cuenta' })).getByRole('button', { name: 'Cancelar' }));
        expect(screen.queryByRole('alertdialog', { name: 'Imprimir cuenta' })).not.toBeInTheDocument();
        expect(api.preinvoice).not.toHaveBeenCalled();
    });

    it('an order already pre-invoiced reprints without asking', async () => {
        const { printer } = setup({ order: orderOf([serverItem(1, 1, 'Pizza Margarita')], { total: '57.50', preInvoicedAt: new Date().toISOString() }) });
        const sheet = await openMore();
        fireEvent.click(await within(sheet).findByRole('button', { name: 'Imprimir cuenta' }));
        await waitFor(() => expect(printer.printInvoice).toHaveBeenCalledTimes(1));
        expect(screen.queryByRole('alertdialog', { name: 'Imprimir cuenta' })).not.toBeInTheDocument();
    });

    it('Imprimir cuenta waits until the new products are sent', async () => {
        const { api } = setup({ order: orderOf([serverItem(1, 1, 'Pizza Margarita'), serverItem(3, 2, 'Cola', { sentAt: null })], { total: '115.00' }) });
        const sheet = await openMore();
        fireEvent.click(await within(sheet).findByRole('button', { name: 'Imprimir cuenta' }));
        expect(await screen.findByRole('alert')).toHaveTextContent('Envía a cocina los productos nuevos antes de imprimir la cuenta.');
        expect(api.preinvoice).not.toHaveBeenCalled();
    });

    it('without invoices.issue only Imprimir pedido is offered', async () => {
        setup({ permissions: ['orders.view', 'orders.edit'] });
        const sheet = await openMore();
        expect(await within(sheet).findByRole('button', { name: 'Imprimir pedido' })).toBeInTheDocument();
        expect(within(sheet).queryByRole('button', { name: 'Imprimir cuenta' })).not.toBeInTheDocument();
    });

    it('a waiter without orders.edit still reaches the print actions', async () => {
        setup({ permissions: ['orders.view'] });
        const sheet = await openMore();
        expect(await within(sheet).findByRole('button', { name: 'Imprimir pedido' })).toBeInTheDocument();
    });
});
