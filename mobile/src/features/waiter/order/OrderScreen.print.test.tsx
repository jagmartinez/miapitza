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
            ? { configured: vi.fn().mockResolvedValue(false), printComanda: vi.fn(), printInvoice: vi.fn() }
            : { configured: vi.fn().mockResolvedValue(true), printComanda: vi.fn().mockResolvedValue(undefined), printInvoice: vi.fn().mockResolvedValue(undefined), ...(opts.printer ?? {}) };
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

/** "Imprimir comanda" (action row of the panel, or of `scope`), then the comment sheet. */
async function printComandaFrom(comment = '', scope: HTMLElement | null = null) {
    await screen.findAllByText('Pizza Margarita');
    const where = scope ? within(scope) : screen;
    fireEvent.click((await where.findAllByRole('button', { name: 'Imprimir comanda' }))[0]);
    const sheet = await screen.findByRole('dialog', { name: 'Imprimir comanda' });
    if (comment) fireEvent.change(within(sheet).getByLabelText('Comentario (opcional)'), { target: { value: comment } });
    fireEvent.click(within(sheet).getByRole('button', { name: 'Imprimir' }));
}

afterEach(() => {
    cleanup();
    vi.restoreAllMocks();
});

describe('OrderScreen printing', () => {
    it('without a configured printer there are no print actions', async () => {
        const { printer } = setup({ printer: null });
        await waitFor(() => expect(printer.configured).toHaveBeenCalled());
        expect(screen.queryByRole('button', { name: 'Imprimir comanda' })).not.toBeInTheDocument();
        const sheet = await openMore();
        expect(within(sheet).queryByRole('button', { name: 'Imprimir cuenta' })).not.toBeInTheDocument();
    });

    it('Imprimir comanda asks for an optional comment and prints the saved lines without money, issuing nothing', async () => {
        const { printer, api } = setup();
        await printComandaFrom('  no agregar mariscos  ');
        await waitFor(() => expect(printer.printComanda).toHaveBeenCalledTimes(1));
        const data = printer.printComanda.mock.calls[0][0];
        expect(data).toMatchObject({ branchName: 'Sucursal Centro', table: 'Mesa 2', orderNumber: '102', waiter: 'Ana Perez', guests: 3, comment: 'no agregar mariscos' });
        for (const k of ['subtotal', 'tax', 'total', 'currencySymbol']) expect(data).not.toHaveProperty(k);
        expect(data.items).toEqual([
            expect.objectContaining({ quantity: 2, name: 'Pizza Margarita', seat: null }),
            expect.objectContaining({ quantity: 1, name: 'Cola', seat: 2 }),
        ]);
        expect(data.items[0]).not.toHaveProperty('subtotal');
        expect(await screen.findByRole('status')).toHaveTextContent('Comanda impresa.');
        expect(api.preinvoice).not.toHaveBeenCalled();
        expect(printer.printInvoice).not.toHaveBeenCalled();
    });

    it('an empty comment prints none; Cancelar on the sheet prints nothing', async () => {
        const { printer } = setup();
        await screen.findAllByText('Pizza Margarita');
        fireEvent.click(screen.getByRole('button', { name: 'Imprimir comanda' }));
        const sheet = await screen.findByRole('dialog', { name: 'Imprimir comanda' });
        expect(within(sheet).getByLabelText('Comentario (opcional)')).toHaveAttribute('maxlength', '200');
        expect(within(sheet).getByLabelText('Comentario (opcional)')).toHaveAttribute('placeholder', 'Ej. no agregar mariscos, cliente alérgico');
        fireEvent.click(within(sheet).getByRole('button', { name: 'Cancelar' }));
        expect(screen.queryByRole('dialog', { name: 'Imprimir comanda' })).not.toBeInTheDocument();
        expect(printer.printComanda).not.toHaveBeenCalled();
        await printComandaFrom('   ');
        await waitFor(() => expect(printer.printComanda).toHaveBeenCalledTimes(1));
        expect(printer.printComanda.mock.calls[0][0].comment).toBeNull();
    });

    it('unsent drafts are left out and the message says so', async () => {
        const { printer } = setup();
        await screen.findByText('Pizza Margarita');
        const grid = await screen.findByRole('region', { name: 'Productos' });
        const pizza = await within(grid).findByRole('button', { name: /^Pizza Margarita/ });
        await waitFor(() => expect(pizza).toBeEnabled());
        fireEvent.click(pizza);
        await screen.findByRole('button', { name: /Enviar a cocina · 1/ });
        await printComandaFrom();
        await waitFor(() => expect(printer.printComanda).toHaveBeenCalledTimes(1));
        expect(printer.printComanda.mock.calls[0][0].items).toHaveLength(2);
        expect(await screen.findByRole('status')).toHaveTextContent('Comanda impresa: no incluye 1 producto nuevo del ticket.');
    });

    it('saved lines not sent to the kitchen print marked; a moved line without seat never reads "Otra mesa"', async () => {
        const { printer } = setup({
            order: orderOf([serverItem(1, 1, 'Pizza Margarita', { originTableId: 9 }), serverItem(3, 2, 'Cola', { sentAt: null })], { total: '115.00' }),
        });
        await printComandaFrom();
        await waitFor(() => expect(printer.printComanda).toHaveBeenCalledTimes(1));
        const [pizza, cola] = printer.printComanda.mock.calls[0][0].items;
        expect(pizza).toMatchObject({ unsent: false, originTableNumber: null });
        expect(cola).toMatchObject({ unsent: true });
        expect(await screen.findByRole('status')).toHaveTextContent('Comanda impresa: 1 producto marcado (sin enviar).');
    });

    it('the full ticket screen offers the print actions and shows their result', async () => {
        const { printer } = setup();
        await screen.findAllByText('Pizza Margarita');
        fireEvent.click(screen.getByRole('button', { name: /Ver ticket completo|Ticket completo|Ampliar/ }));
        const full = await screen.findByRole('region', { name: 'Ticket completo' });
        await printComandaFrom('', full);
        await waitFor(() => expect(printer.printComanda).toHaveBeenCalledTimes(1));
        expect(await within(full).findByRole('status')).toHaveTextContent('Comanda impresa.');
        // The sidebar keeps only the filters; the actions sit in the bottom row.
        const side = full.querySelector('.full-side') as HTMLElement;
        for (const name of ['Cobrar', 'Dividir', 'Más acciones']) expect(within(side).queryByRole('button', { name })).not.toBeInTheDocument();
        const row = within(full).getByRole('group', { name: 'Acciones del ticket' });
        expect(within(row).getAllByRole('button').map((b) => b.getAttribute('aria-label'))).toEqual(['Enviar a cocina', 'Imprimir comanda', 'Cobrar', 'Dividir', 'Más acciones']);
    });

    it('a printer failure is explained', async () => {
        setup({ printer: { printComanda: vi.fn().mockRejectedValue(new PrinterError('unavailable')) } });
        await printComandaFrom();
        expect(await screen.findByRole('alert')).toHaveTextContent(/^No se pudo imprimir la comanda: /);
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

    it('without invoices.issue: Imprimir comanda in the row, no Imprimir cuenta in the menu, no Cobrar/Dividir', async () => {
        setup({ permissions: ['orders.view', 'orders.edit'] });
        expect(await screen.findByRole('button', { name: 'Imprimir comanda' })).toBeInTheDocument();
        for (const name of ['Cobrar', 'Dividir']) expect(screen.queryByRole('button', { name })).not.toBeInTheDocument();
        const sheet = await openMore();
        expect(within(sheet).queryByRole('button', { name: 'Imprimir cuenta' })).not.toBeInTheDocument();
        expect(within(sheet).queryByRole('button', { name: 'Imprimir comanda' })).not.toBeInTheDocument();
    });

    it('a waiter without orders.edit still gets Imprimir comanda; nothing else to put in "···"', async () => {
        setup({ permissions: ['orders.view'] });
        expect(await screen.findByRole('button', { name: 'Imprimir comanda' })).toBeInTheDocument();
        expect(screen.queryByRole('button', { name: 'Enviar a cocina' })).not.toBeInTheDocument();
        expect(screen.queryByRole('button', { name: 'Más acciones' })).not.toBeInTheDocument();
    });

    it('the panel action row is icon-only, in order, with full names as aria-label and title', async () => {
        setup();
        const rows = await screen.findAllByRole('group', { name: 'Acciones del ticket' });
        const buttons = within(rows[0]).getAllByRole('button');
        expect(buttons.map((b) => b.getAttribute('aria-label'))).toEqual(['Enviar a cocina', 'Imprimir comanda', 'Cobrar', 'Dividir', 'Más acciones']);
        for (const b of buttons) {
            expect(b.getAttribute('title')).toBe(b.getAttribute('aria-label'));
            expect(b.textContent?.trim()).toBe(''); // icon only (a send count badge is the only text)
        }
    });
});
