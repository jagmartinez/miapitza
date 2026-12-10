import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { createOfflineQueue } from '../../../data/offlineQueue';
import { makeEnv, sessionFor } from '../../../data/testkit';
import { OrderScreen } from './OrderScreen';
import { makeApi, makeDrafts, makeRealtime, orderOf, serverItem, userSession } from './testkit';

function setup(opts: { order?: unknown; queue?: unknown; permissions?: string[] } = {}) {
    const api = makeApi(opts.order ? { orderDetail: vi.fn().mockResolvedValue(opts.order) } : {});
    render(
        <OrderScreen
            session={userSession(opts.permissions)}
            api={api}
            drafts={makeDrafts()}
            realtime={makeRealtime()}
            queue={(opts.queue ?? null) as never}
            orderId={102}
            tableId={2}
            intent="view"
            invalidate={vi.fn()}
            onBack={vi.fn()}
        />,
    );
    return { api };
}

const ticket = () => screen.getByRole('region', { name: 'Ticket' });
const product = async (name: string) => {
    const el = await within(await screen.findByRole('region', { name: 'Productos' })).findByRole('button', { name: new RegExp(`^${name}`) });
    await waitFor(() => expect(el).toBeEnabled());
    return el;
};
async function writeNote(row: HTMLElement, text: string, button: 'Agregar nota' | 'Editar nota' = 'Agregar nota', confirm = 'Guardar') {
    fireEvent.click(within(row).getByRole('button', { name: button }));
    const sheet = await screen.findByRole('dialog', { name: 'Nota' });
    const field = within(sheet).getByLabelText('Nota');
    expect(field).toHaveAttribute('maxlength', '200');
    expect(field).toHaveAttribute('placeholder', 'Ej. sin mariscos, cliente alérgico');
    fireEvent.change(field, { target: { value: text } });
    fireEvent.click(within(sheet).getByRole('button', { name: confirm }));
}

afterEach(cleanup);

describe('line notes on every unsent product', () => {
    it('a product without modifiers gets a note; it can be edited, cancelled and cleared', async () => {
        setup();
        fireEvent.click(await product('Pizza Margarita')); // no modifier groups
        const row = () => within(ticket()).getByTestId(/^draft-/);
        await waitFor(() => expect(row()).toBeInTheDocument());
        await writeNote(row(), '  sin mariscos ');
        await waitFor(() => expect(row()).toHaveTextContent('sin mariscos'));
        expect(within(row()).getByRole('button', { name: 'Editar nota' })).toBeInTheDocument();

        await writeNote(row(), 'sin queso', 'Editar nota', 'Cancelar');
        expect(row()).toHaveTextContent('sin mariscos');

        await writeNote(row(), 'sin queso', 'Editar nota');
        await waitFor(() => expect(row()).toHaveTextContent('sin queso'));

        await writeNote(row(), '   ', 'Editar nota');
        await waitFor(() => expect(within(row()).getByRole('button', { name: 'Agregar nota' })).toBeInTheDocument());
        expect(row()).not.toHaveTextContent('sin queso');
    });

    it('two identical products with different notes stay two lines', async () => {
        setup();
        const pizza = await product('Pizza Margarita');
        fireEvent.click(pizza);
        await waitFor(() => expect(within(ticket()).getAllByTestId(/^draft-/)).toHaveLength(1));
        await writeNote(within(ticket()).getByTestId(/^draft-/), 'sin cebolla');
        await waitFor(() => expect(within(ticket()).getByTestId(/^draft-/)).toHaveTextContent('sin cebolla'));
        fireEvent.click(pizza);
        await waitFor(() => expect(within(ticket()).getAllByTestId(/^draft-/)).toHaveLength(2));
    });

    it('a line saved on the order but not sent uses updateItem; sent lines are read-only', async () => {
        const { api } = setup({ order: orderOf([serverItem(1, 1, 'Pizza Margarita'), serverItem(3, 2, 'Cola', { sentAt: null })]) });
        const unsent = await within(ticket()).findByTestId('unsent-3');
        await writeNote(unsent, 'sin hielo');
        await waitFor(() => expect(api.updateItem).toHaveBeenCalledWith(3, { notes: 'sin hielo' }));
        // The full ticket: only the unsent line has a note button.
        fireEvent.click(screen.getByRole('button', { name: 'Ver ticket completo' }));
        const full = await screen.findByRole('region', { name: 'Ticket completo' });
        expect(within(full).getAllByRole('button', { name: /nota$/ })).toHaveLength(1);
        const colaRow = within(full).getByText('Cola').closest('.frow') as HTMLElement;
        await writeNote(colaRow, '');
        await waitFor(() => expect(api.updateItem).toHaveBeenCalledWith(3, { notes: '' }));
        const pizzaRow = within(full).getByText('Pizza Margarita').closest('.frow') as HTMLElement;
        expect(within(pizzaRow).queryByRole('button', { name: /nota$/ })).toBeNull();
    });

    it('without orders.edit no line offers a note', async () => {
        setup({ permissions: ['orders.view'], order: orderOf([serverItem(3, 2, 'Cola', { sentAt: null })]) });
        const unsent = await within(ticket()).findByTestId('unsent-3');
        expect(within(unsent).queryByRole('button', { name: /nota$/ })).toBeNull();
        // No printer, no edit, no pay: no empty "Acciones del ticket" group.
        expect(screen.queryByRole('group', { name: 'Acciones del ticket' })).toBeNull();
    });

    it('line breaks become spaces on every path (draft and saved line)', async () => {
        const { api } = setup({ order: orderOf([serverItem(3, 2, 'Cola', { sentAt: null })]) });
        await writeNote(await within(ticket()).findByTestId('unsent-3'), ' sin\n\nhielo\t y limón ');
        await waitFor(() => expect(api.updateItem).toHaveBeenCalledWith(3, { notes: 'sin hielo y limón' }));
        fireEvent.click(await product('Pizza Margarita'));
        await waitFor(() => expect(within(ticket()).getByTestId(/^draft-/)).toBeInTheDocument());
        await writeNote(within(ticket()).getByTestId(/^draft-/), 'sin\ncebolla');
        await waitFor(() => expect(within(ticket()).getByTestId(/^draft-/)).toHaveTextContent('sin cebolla'));
    });

    it('a saved line note that could not be saved keeps the sheet open with the text', async () => {
        const { api } = setup({ order: orderOf([serverItem(3, 2, 'Cola', { sentAt: null })]) });
        const unsent = await within(ticket()).findByTestId('unsent-3');
        const onLine = Object.getOwnPropertyDescriptor(Navigator.prototype, 'onLine');
        Object.defineProperty(navigator, 'onLine', { value: false, configurable: true });
        try {
            await writeNote(unsent, 'sin hielo');
            expect(await screen.findByText('Editar el pedido requiere conexión.')).toBeInTheDocument();
            const sheet = screen.getByRole('dialog', { name: 'Nota' });
            expect(within(sheet).getByLabelText('Nota')).toHaveValue('sin hielo');
            expect(api.updateItem).not.toHaveBeenCalled();
        } finally {
            delete (navigator as unknown as Record<string, unknown>).onLine;
            if (onLine) Object.defineProperty(Navigator.prototype, 'onLine', onLine);
        }
        // Server error: still open with the text.
        (api.updateItem as ReturnType<typeof vi.fn>).mockRejectedValueOnce(new Error('boom'));
        fireEvent.click(within(screen.getByRole('dialog', { name: 'Nota' })).getByRole('button', { name: 'Guardar' }));
        await waitFor(() => expect(api.updateItem).toHaveBeenCalledTimes(1));
        expect(within(screen.getByRole('dialog', { name: 'Nota' })).getByLabelText('Nota')).toHaveValue('sin hielo');
        // Saved: the sheet closes.
        fireEvent.click(within(screen.getByRole('dialog', { name: 'Nota' })).getByRole('button', { name: 'Guardar' }));
        await waitFor(() => expect(api.updateItem).toHaveBeenCalledTimes(2));
        await waitFor(() => expect(screen.queryByRole('dialog', { name: 'Nota' })).toBeNull());
    });

    it('an offline pending line changes its queued note; once tried it is read-only', async () => {
        const env = makeEnv();
        await env.sessions.save(sessionFor(7));
        env.setOnline(false);
        const queue = createOfflineQueue({ db: env.db, http: env.http, sessions: env.sessions, isOnline: env.isOnline });
        setup({ queue });
        const item = await queue.enqueue({ url: '/orders/102/items', method: 'POST', data: { menuItemId: 2, quantity: 1 }, operationType: 'ADD_ORDER_ITEM', meta: { name: 'Cola', unitPrice: 30, modifierNames: [] } });
        const row = await within(ticket()).findByTestId(`queued-${item.id}`);
        await writeNote(row, 'sin hielo');
        await waitFor(() => expect(within(ticket()).getByTestId(`queued-${item.id}`)).toHaveTextContent('sin hielo'));
        expect(((await env.db.syncQueue.get(item.id!))?.data as { notes?: string }).notes).toBe('sin hielo');

        const tried = await queue.enqueue({ url: '/orders/102/items', method: 'POST', data: { menuItemId: 1, quantity: 1 }, operationType: 'ADD_ORDER_ITEM', meta: { name: 'Pizza Margarita', unitPrice: 100, modifierNames: [] } });
        await env.db.syncQueue.update(tried.id!, { retryCount: 1 });
        await queue.setQueuedNote(item.id!, 'sin hielo'); // nudges the listeners so the ticket re-reads the queue
        const triedRow = await within(ticket()).findByTestId(`queued-${tried.id}`);
        expect(within(triedRow).queryByRole('button', { name: /nota$/ })).toBeNull();
    });
});
