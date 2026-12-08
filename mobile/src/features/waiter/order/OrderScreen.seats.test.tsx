import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { clearActiveSeatMemory, OrderScreen } from './OrderScreen';
import { clearSeatAccountsCache } from './seats';
import { makeApi, makeDrafts, makeRealtime, orderOf, result, serverItem, userSession, ALL_PERMISSIONS } from './testkit';

const plan = { tables: [{ id: 2, number: '2', capacity: 3, activeTableGroup: null }] };
const seatsOn = { values: { 'tables.seatAccounts': { value: 'true' } } };

function setup(over: Record<string, unknown> = {}, orderId: number | string = 102, userId = 7, props: Record<string, unknown> = {}) {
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
            {...props}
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
    localStorage.clear(); // the setting is also kept on the device: "off" must not inherit an earlier "on"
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

    const seated = (id: number, name: string, originTableId: number | null) => serverItem(id, id - 500, name, { sentAt: null, seat: 1, originTableId });
    const headings = () => within(ticket()).getAllByRole('heading', { level: 4 }).map((h) => h.textContent);
    const two = { tables: [{ id: 2, number: '2', capacity: 3, activeTableGroup: null }, { id: 7, number: '7', capacity: 2, activeTableGroup: null }] };

    it('la mesa de la orden manda sobre la de la ruta: en un grupo la orden puede estar en otra mesa del grupo', async () => {
        // The route opened table 2 (primary of the group) but the order sits on table 7.
        setup({
            floorPlan: vi.fn().mockResolvedValue(result(two)),
            orderDetail: vi.fn().mockResolvedValue(orderOf([seated(501, 'Pizza Margarita', 7), seated(502, 'Cola', 2)], { tableId: 7, table: { id: 7, number: '7' } })),
        });
        await within(ticket()).findByRole('heading', { name: '2 · Silla 1' });
        expect(headings()).toEqual(['Silla 1', '2 · Silla 1']);
    });

    it('la mesa de la orden también sale de order.table.id cuando no trae tableId', async () => {
        setup({
            floorPlan: vi.fn().mockResolvedValue(result(two)),
            orderDetail: vi.fn().mockResolvedValue(orderOf([seated(501, 'Pizza Margarita', 7), seated(502, 'Cola', 2)], { tableId: undefined, table: { id: 7, number: '7' } })),
        });
        await within(ticket()).findByRole('heading', { name: '2 · Silla 1' });
        expect(headings()).toEqual(['Silla 1', '2 · Silla 1']);
    });

    it('con el ajuste apagado una línea de otra mesa igual lleva el número de su mesa', async () => {
        const { api } = setup({
            resolvedSettings: vi.fn().mockResolvedValue({ values: {} }),
            floorPlan: vi.fn().mockResolvedValue(result(two)),
            orderDetail: vi.fn().mockResolvedValue(orderOf([seated(501, 'Pizza Margarita', null), seated(502, 'Cola', 7)])),
        });
        await within(ticket()).findByRole('heading', { name: '7 · Silla 1' });
        expect(headings()).toEqual(['Silla 1', '7 · Silla 1']);
        expect(screen.queryByRole('radiogroup', { name: 'Agregar productos a' })).toBeNull(); // the seat count still needs the setting
        expect(api.floorPlan).toHaveBeenCalledTimes(1);
    });

    it('con el ajuste apagado y sin líneas de otra mesa no se pide el plano', async () => {
        const { api } = setup({
            resolvedSettings: vi.fn().mockResolvedValue({ values: {} }),
            orderDetail: vi.fn().mockResolvedValue(orderOf([seated(501, 'Pizza Margarita', 2)])),
        });
        await within(ticket()).findByRole('heading', { name: 'Silla 1' });
        await product('Pizza Margarita');
        expect(api.floorPlan).not.toHaveBeenCalled();
    });

    it('con el ajuste encendido y una línea de otra mesa el plano se pide una sola vez', async () => {
        const { api } = setup({
            floorPlan: vi.fn().mockResolvedValue(result(two)),
            orderDetail: vi.fn().mockResolvedValue(orderOf([seated(501, 'Pizza Margarita', null), seated(502, 'Cola', 7)])),
        });
        await within(ticket()).findByRole('heading', { name: '7 · Silla 1' });
        await screen.findByRole('radiogroup', { name: 'Agregar productos a' });
        expect(api.floorPlan).toHaveBeenCalledTimes(1);
    });

    it('una mesa con número en blanco se nombra "Otra mesa"', async () => {
        setup({
            floorPlan: vi.fn().mockResolvedValue(result({ tables: [two.tables[0], { ...two.tables[1], number: '   ' }] })),
            orderDetail: vi.fn().mockResolvedValue(orderOf([seated(501, 'Pizza Margarita', null), seated(502, 'Cola', 7)])),
        });
        await screen.findByRole('radiogroup', { name: 'Agregar productos a' });
        await within(ticket()).findByRole('heading', { name: 'Otra mesa · Silla 1' });
    });

    describe('orden creada sin conexión (id temporal)', () => {
        const TEMP = 'order-1700-abcd1234';
        const snap = { pending: 0, failed: 0 };
        const fakeQueue = (map: Record<string, number | null>) => ({
            getSnapshot: () => snap,
            subscribe: () => () => undefined,
            resolveTemp: vi.fn(async (temp: string) => map[temp] ?? null),
            onSynced: vi.fn(() => () => undefined),
        });
        const real = { orderDetail: vi.fn().mockResolvedValue(orderOf([], { id: 777 })) };
        // one mock for the whole describe: forget earlier calls so each waitFor checks this test's reads
        beforeEach(() => real.orderDetail.mockClear());
        const checked = async (name: string) => {
            const bar = await screen.findByRole('radiogroup', { name: 'Agregar productos a' });
            await waitFor(() => expect(within(bar).getByRole('radio', { name })).toHaveAttribute('aria-checked', 'true'));
            return bar;
        };

        it('la silla elegida sigue a la orden cuando se sincroniza con la pantalla cerrada', async () => {
            const map: Record<string, number | null> = { [TEMP]: null };
            setup({}, TEMP, 7, { queue: fakeQueue(map) });
            fireEvent.click(within(await checked('Mesa')).getByRole('radio', { name: 'Silla 2' }));
            cleanup();

            map[TEMP] = 777; // synced while the screen was closed
            setup(real, 777, 7, { queue: fakeQueue(map) });
            const bar = await checked('Silla 2');

            // One entry per order: going back to Mesa on the real order is not undone by the old temp entry.
            fireEvent.click(within(bar).getByRole('radio', { name: 'Mesa' }));
            cleanup();
            setup(real, 777, 7, { queue: fakeQueue(map) });
            await checked('Mesa');
            await new Promise((r) => setTimeout(r, 20));
            await checked('Mesa');
        });

        it('la silla de otra orden temporal o de otro mesero no se hereda', async () => {
            const map: Record<string, number | null> = { [TEMP]: null };
            setup({}, TEMP, 7, { queue: fakeQueue(map) });
            fireEvent.click(within(await checked('Mesa')).getByRole('radio', { name: 'Silla 2' }));
            cleanup();

            map[TEMP] = 778; // it became another order
            setup(real, 777, 7, { queue: fakeQueue(map) });
            await checked('Mesa');
            await new Promise((r) => setTimeout(r, 20));
            await checked('Mesa');
            cleanup();

            map[TEMP] = 777;
            setup(real, 777, 8, { queue: fakeQueue(map) }); // another waiter
            await checked('Mesa');
            await new Promise((r) => setTimeout(r, 20));
            await checked('Mesa');
        });

        it('elegir antes de que termine la búsqueda gana sobre la silla recordada', async () => {
            const map: Record<string, number | null> = { [TEMP]: null };
            setup({}, TEMP, 7, { queue: fakeQueue(map) });
            fireEvent.click(within(await checked('Mesa')).getByRole('radio', { name: 'Silla 2' }));
            cleanup();

            let finish: (v: number | null) => void = () => undefined;
            const slow = { ...fakeQueue(map), resolveTemp: vi.fn(() => new Promise<number | null>((r) => (finish = r))) };
            setup(real, 777, 7, { queue: slow });
            const bar = await checked('Mesa');
            fireEvent.click(within(bar).getByRole('radio', { name: 'Silla 3' }));
            finish(777);
            await new Promise((r) => setTimeout(r, 20));
            await checked('Silla 3');
        });

        it('si la pantalla se cierra antes de que termine la búsqueda, la silla igual pasa a la orden real', async () => {
            const map: Record<string, number | null> = { [TEMP]: null };
            setup({}, TEMP, 7, { queue: fakeQueue(map) });
            fireEvent.click(within(await checked('Mesa')).getByRole('radio', { name: 'Silla 2' }));
            cleanup();

            let finish: (v: number | null) => void = () => undefined;
            const slow = { ...fakeQueue(map), resolveTemp: vi.fn(() => new Promise<number | null>((r) => (finish = r))) };
            setup(real, 777, 7, { queue: slow });
            await checked('Mesa');
            cleanup();
            finish(777);
            await new Promise((r) => setTimeout(r, 20));

            map[TEMP] = 777;
            setup(real, 777, 7, { queue: fakeQueue(map) });
            await checked('Silla 2');
        });

        it('sincronizada con la pantalla abierta: al reabrirla por su id real conserva la silla y Mesa se respeta', async () => {
            const map: Record<string, number | null> = { [TEMP]: null };
            const listeners = new Set<(item: unknown) => void>();
            const queue = { ...fakeQueue(map), onSynced: vi.fn((fn: (item: unknown) => void) => (listeners.add(fn), () => listeners.delete(fn))) };
            setup(real, TEMP, 7, { queue });
            fireEvent.click(within(await checked('Mesa')).getByRole('radio', { name: 'Silla 2' }));
            map[TEMP] = 777;
            listeners.forEach((fn) => fn({ operationType: 'CREATE_ORDER', entityTempId: TEMP }));
            await waitFor(() => expect(real.orderDetail).toHaveBeenCalledWith(777));
            cleanup();

            setup(real, 777, 7, { queue: fakeQueue(map) });
            fireEvent.click(within(await checked('Silla 2')).getByRole('radio', { name: 'Mesa' }));
            cleanup();

            // Reopened by the temp id (a stale route): the real order's choice (Mesa) wins, the old temp entry is gone.
            setup(real, TEMP, 7, { queue: fakeQueue(map) });
            await waitFor(() => expect(real.orderDetail).toHaveBeenCalledWith(777));
            await new Promise((r) => setTimeout(r, 20));
            await checked('Mesa');
        });
    });
});
