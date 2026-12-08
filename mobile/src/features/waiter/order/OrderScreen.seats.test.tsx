import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { clearActiveSeatMemory, OrderScreen } from './OrderScreen';
import { clearSeatAccountsCache } from './seats';
import { makeApi, makeDrafts, makeRealtime, orderOf, result, serverItem, userSession, ALL_PERMISSIONS } from './testkit';

const plan = { tables: [{ id: 2, number: '2', capacity: 3, activeTableGroup: null }] };
const seatsOn = { values: { 'tables.seatAccounts': { value: 'true' } } };

function setup(over: Record<string, unknown> = {}, orderId = 102, userId = 7) {
    const api = makeApi({
        resolvedSettings: vi.fn().mockResolvedValue(seatsOn),
        floorPlan: vi.fn().mockResolvedValue(result(plan)),
        setItemsSeat: vi.fn().mockResolvedValue([]),
        ...over,
    });
    render(
        <OrderScreen
            session={userSession(ALL_PERMISSIONS, userId)}
            api={api}
            drafts={makeDrafts()}
            realtime={makeRealtime()}
            queue={null}
            orderId={orderId}
            tableId={2}
            intent="view"
            invalidate={vi.fn().mockResolvedValue(undefined)}
            onBack={vi.fn()}
        />,
    );
    return { api };
}

const product = async (name: string) => {
    const el = await within(await screen.findByRole('region', { name: 'Productos' })).findByRole('button', { name: new RegExp(`^${name}`) });
    await waitFor(() => expect(el).toBeEnabled());
    return el;
};
const ticket = () => screen.getByRole('region', { name: 'Ticket' });

beforeEach(() => {
    clearSeatAccountsCache();
    clearActiveSeatMemory();
});
afterEach(() => {
    cleanup();
    vi.restoreAllMocks();
});

describe('OrderScreen con cuentas por silla', () => {
    it('muestra Mesa y una silla por plaza; el producto va a la silla elegida', async () => {
        const { api } = setup();
        const bar = await screen.findByRole('radiogroup', { name: 'Agregar productos a' });
        expect(within(bar).getAllByRole('radio').map((b) => b.textContent)).toEqual(['Mesa', '1', '2', '3']);
        expect(within(bar).getByRole('radio', { name: 'Mesa' })).toHaveAttribute('aria-checked', 'true');
        fireEvent.click(within(bar).getByRole('radio', { name: 'Silla 2' }));
        fireEvent.click(await product('Pizza Margarita'));
        await within(ticket()).findByText('Silla 2');
        fireEvent.click(within(ticket()).getByRole('button', { name: /^Enviar a cocina/ }));
        await waitFor(() => expect(api.addItem).toHaveBeenCalled());
        expect(api.addItem.mock.calls[0][1]).toMatchObject({ menuItemId: 1, seat: 2 });
    });

    it('cambia la silla de una línea ya en el servidor', async () => {
        const { api } = setup({ orderDetail: vi.fn().mockResolvedValue(orderOf([serverItem(501, 1, 'Pizza Margarita', { sentAt: null, seat: 1 })])) });
        const row = await within(ticket()).findByTestId('unsent-501');
        expect(within(ticket()).getByRole('heading', { name: 'Silla 1' })).toBeInTheDocument();
        fireEvent.click(within(row).getByRole('button', { name: /Pizza Margarita/ }));
        fireEvent.click(within(row).getByRole('button', { name: 'Silla' }));
        const sheet = await screen.findByRole('dialog', { name: 'Cambiar silla de Pizza Margarita' });
        expect(within(sheet).getByRole('button', { name: 'Silla 1' })).toBeDisabled();
        fireEvent.click(within(sheet).getByRole('button', { name: 'Silla 3' }));
        await waitFor(() => expect(api.setItemsSeat).toHaveBeenCalledWith(102, [501], 3));
    });

    it('en el ticket completo se ve la silla y se cambia en una línea ya enviada', async () => {
        const sentAt = new Date(Date.now() - 60_000).toISOString();
        const { api } = setup({ orderDetail: vi.fn().mockResolvedValue(orderOf([serverItem(501, 1, 'Pizza Margarita', { sentAt, seat: 2 })])) });
        await screen.findByRole('radiogroup', { name: 'Agregar productos a' });
        fireEvent.click(within(ticket()).getByRole('button', { name: 'Ver ticket completo' }));
        const full = await screen.findByRole('region', { name: 'Ticket completo' });
        expect(within(full).getByText('Silla 2')).toBeInTheDocument();
        fireEvent.click(within(full).getByRole('button', { name: 'Cambiar silla de Pizza Margarita' }));
        const sheet = await screen.findByRole('dialog', { name: 'Cambiar silla de Pizza Margarita' });
        fireEvent.click(within(sheet).getByRole('button', { name: 'Mesa' }));
        await waitFor(() => expect(api.setItemsSeat).toHaveBeenCalledWith(102, [501], null));
    });

    it('en el ticket completo una línea lista muestra Entregar en vez de Silla', async () => {
        const sentAt = new Date(Date.now() - 60_000).toISOString();
        setup({ orderDetail: vi.fn().mockResolvedValue(orderOf([serverItem(501, 1, 'Pizza Margarita', { sentAt, seat: 2, status: 'DONE', finishedAt: sentAt })])) });
        await screen.findByRole('radiogroup', { name: 'Agregar productos a' });
        fireEvent.click(within(ticket()).getByRole('button', { name: 'Ver ticket completo' }));
        const full = await screen.findByRole('region', { name: 'Ticket completo' });
        expect(within(full).getByRole('button', { name: 'Entregar Pizza Margarita' })).toBeInTheDocument();
        expect(within(full).queryByRole('button', { name: /Cambiar silla/ })).toBeNull();
    });

    it('con la orden facturada no se cambia la silla', async () => {
        const sentAt = new Date(Date.now() - 60_000).toISOString();
        setup({ orderDetail: vi.fn().mockResolvedValue({ ...orderOf([serverItem(501, 1, 'Pizza Margarita', { sentAt, seat: 2 })]), invoiceNumber: 'F-1' }) });
        await screen.findByRole('radiogroup', { name: 'Agregar productos a' });
        fireEvent.click(within(ticket()).getByRole('button', { name: 'Ver ticket completo' }));
        const full = await screen.findByRole('region', { name: 'Ticket completo' });
        expect(within(full).getByText('Silla 2')).toBeInTheDocument();
        expect(within(full).queryByRole('button', { name: /Cambiar silla/ })).toBeNull();
    });

    it('sin el ajuste no hay fila de sillas', async () => {
        setup({ resolvedSettings: vi.fn().mockResolvedValue({ values: {} }) });
        await product('Pizza Margarita');
        expect(screen.queryByRole('radiogroup', { name: 'Agregar productos a' })).toBeNull();
    });

    it('una mesa de una plaza no usa sillas', async () => {
        setup({ floorPlan: vi.fn().mockResolvedValue(result({ tables: [{ id: 2, number: '2', capacity: 1 }] })) });
        await product('Pizza Margarita');
        expect(screen.queryByRole('radiogroup', { name: 'Agregar productos a' })).toBeNull();
    });

    it('con mesas unidas la Silla 1 de la otra mesa va en su propio grupo, con el número de su mesa', async () => {
        const joined = { tables: [{ id: 2, number: '2', capacity: 3, activeTableGroup: null }, { id: 7, number: '7', capacity: 2, activeTableGroup: null }] };
        setup({
            floorPlan: vi.fn().mockResolvedValue(result(joined)),
            orderDetail: vi.fn().mockResolvedValue(orderOf([serverItem(501, 1, 'Pizza Margarita', { sentAt: null, seat: 1 }), serverItem(502, 2, 'Cola', { sentAt: null, seat: 1, originTableId: 7 })])),
        });
        await within(ticket()).findByTestId('unsent-502');
        await within(ticket()).findByRole('heading', { name: '7 · Silla 1' });
        expect(within(ticket()).getAllByRole('heading', { level: 4 }).map((h) => h.textContent)).toEqual(['Silla 1', '7 · Silla 1']);
    });

    it('sin modo sillas (mesa de una plaza) las líneas con silla igual distinguen esta mesa de la otra', async () => {
        const joined = { tables: [{ id: 2, number: '2', capacity: 1, activeTableGroup: null }, { id: 7, number: '7', capacity: 2, activeTableGroup: null }] };
        setup({
            floorPlan: vi.fn().mockResolvedValue(result(joined)),
            orderDetail: vi.fn().mockResolvedValue(orderOf([serverItem(501, 1, 'Pizza Margarita', { sentAt: null, seat: 1, originTableId: 2 }), serverItem(502, 2, 'Cola', { sentAt: null, seat: 1, originTableId: 7 })])),
        });
        await within(ticket()).findByRole('heading', { name: '7 · Silla 1' });
        expect(within(ticket()).getAllByRole('heading', { level: 4 }).map((h) => h.textContent)).toEqual(['Silla 1', '7 · Silla 1']);
        expect(screen.queryByRole('radiogroup', { name: 'Agregar productos a' })).toBeNull();
    });

    it('recuerda la silla activa de la orden al volver a abrirla; otra orden empieza en Mesa', async () => {
        const first = setup();
        const bar = await screen.findByRole('radiogroup', { name: 'Agregar productos a' });
        fireEvent.click(within(bar).getByRole('radio', { name: 'Silla 2' }));
        expect(within(bar).getByRole('radio', { name: 'Silla 2' })).toHaveAttribute('aria-checked', 'true');
        cleanup();
        expect(first.api.floorPlan).toHaveBeenCalled();

        setup();
        const again = await screen.findByRole('radiogroup', { name: 'Agregar productos a' });
        expect(within(again).getByRole('radio', { name: 'Silla 2' })).toHaveAttribute('aria-checked', 'true');
        fireEvent.click(await product('Pizza Margarita'));
        await within(ticket()).findByRole('heading', { name: 'Silla 2' });
        cleanup();

        setup({ orderDetail: vi.fn().mockResolvedValue(orderOf([], { id: 103 })) }, 103);
        const other = await screen.findByRole('radiogroup', { name: 'Agregar productos a' });
        expect(within(other).getByRole('radio', { name: 'Mesa' })).toHaveAttribute('aria-checked', 'true');
    });

    it('otro mesero en la misma tableta no hereda la silla activa; el primero la conserva', async () => {
        setup();
        const bar = await screen.findByRole('radiogroup', { name: 'Agregar productos a' });
        fireEvent.click(within(bar).getByRole('radio', { name: 'Silla 2' }));
        cleanup();

        setup({}, 102, 8);
        const other = await screen.findByRole('radiogroup', { name: 'Agregar productos a' });
        expect(within(other).getByRole('radio', { name: 'Mesa' })).toHaveAttribute('aria-checked', 'true');
        cleanup();

        setup();
        const again = await screen.findByRole('radiogroup', { name: 'Agregar productos a' });
        expect(within(again).getByRole('radio', { name: 'Silla 2' })).toHaveAttribute('aria-checked', 'true');
    });

    it('volver a Mesa también se recuerda', async () => {
        setup();
        const bar = await screen.findByRole('radiogroup', { name: 'Agregar productos a' });
        fireEvent.click(within(bar).getByRole('radio', { name: 'Silla 2' }));
        fireEvent.click(within(bar).getByRole('radio', { name: 'Mesa' }));
        cleanup();
        setup();
        const again = await screen.findByRole('radiogroup', { name: 'Agregar productos a' });
        expect(within(again).getByRole('radio', { name: 'Mesa' })).toHaveAttribute('aria-checked', 'true');
    });
});
