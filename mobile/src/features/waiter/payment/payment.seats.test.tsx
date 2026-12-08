import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { clearSeatAccountsCache } from '../order/seats';
import { userSession } from '../order/testkit';
import { makeServer } from './payment.fake';
import PaymentScreen from './PaymentScreen';

const CASHIER = ['orders.view', 'payments.process', 'invoices.issue', 'bills.split'];

const seatSetting = (on: boolean) => vi.fn().mockResolvedValue({ values: { 'tables.seatAccounts': { value: String(on) } } });

type Lines = NonNullable<Parameters<typeof makeServer>[0]>['lines'];

function mount(lines: Lines, extra: Record<string, unknown> = {}, opts: Omit<NonNullable<Parameters<typeof makeServer>[0]>, 'lines'> = {}) {
    const server = makeServer({ lines, ...opts });
    const api = { ...server.api, resolvedSettings: seatSetting(true), ...extra } as typeof server.api & { resolvedSettings: ReturnType<typeof vi.fn> };
    const session = userSession(CASHIER);
    render(<PaymentScreen api={api} user={session.user} orderId={102} initialMode="split" onClose={vi.fn()} onFinished={vi.fn()} />);
    return api;
}

/** The setting was read and its answer reached the screen: only now "not offered" means something. */
async function settingRead(api: { resolvedSettings: ReturnType<typeof vi.fn> }) {
    await screen.findByRole('region', { name: 'Personas' });
    await waitFor(() => expect(api.resolvedSettings).toHaveBeenCalled());
    await act(async () => {
        await new Promise((r) => setTimeout(r, 0));
    });
}

const SEATED: Lines = [
    { id: 1, name: 'Pizza Margarita', price: 100, seat: 1 },
    { id: 2, name: 'Cola', price: 50, seat: 2, quantity: 2 },
    { id: 3, name: 'Pan', price: 30 },
];
const seatButton = () => screen.queryByRole('button', { name: 'Cada silla paga lo suyo' });

const names = () => within(screen.getByRole('region', { name: 'Personas' })).getAllByRole('textbox', { name: /^Nombre de la persona/ }).map((i) => (i as HTMLInputElement).value);

beforeEach(() => {
    localStorage.clear();
    clearSeatAccountsCache();
});

afterEach(() => {
    cleanup();
    vi.restoreAllMocks();
});

describe('Cada silla paga lo suyo (app)', () => {
    it('arma un comensal por silla con sus productos; lo de la mesa queda sin asignar', async () => {
        mount([
            { id: 1, name: 'Pizza Margarita', price: 100, seat: 1 },
            { id: 2, name: 'Cola', price: 50, seat: 2, quantity: 2 },
            { id: 3, name: 'Pan', price: 30 },
        ]);
        fireEvent.click(await screen.findByRole('button', { name: 'Cada silla paga lo suyo' }));
        expect(names()).toEqual(['Silla 1', 'Silla 2']);
        const people = screen.getByRole('region', { name: 'Personas' });
        expect(within(within(people).getByRole('article', { name: 'Persona 1' })).getByText('Pizza Margarita')).toBeInTheDocument();
        expect(within(within(people).getByRole('article', { name: 'Persona 2' })).getByText('Cola ×2')).toBeInTheDocument();
        const center = screen.getByRole('region', { name: 'Dividir cuenta' });
        expect(within(center).getByRole('button', { name: 'Pan' })).toBeInTheDocument();
        expect(within(center).queryByRole('button', { name: 'Pizza Margarita' })).toBeNull();
    });

    it('las sillas de otra mesa unida llevan el número de esa mesa', async () => {
        mount(
            [
                { id: 1, name: 'Pizza Margarita', price: 100, seat: 1 },
                { id: 2, name: 'Cola', price: 50, seat: 1, originTableId: 7 },
            ],
            { floorPlan: vi.fn().mockResolvedValue({ data: { tables: [{ id: 2, number: '2' }, { id: 7, number: '7' }] } }) },
        );
        fireEvent.click(await screen.findByRole('button', { name: 'Cada silla paga lo suyo' }));
        await screen.findByDisplayValue('Silla 1');
        expect(await screen.findByDisplayValue('7 · Silla 1')).toBeInTheDocument();
    });

    it('si el cajero cambia de forma mientras carga el plano, no pisa lo que hizo', async () => {
        let release: (v: unknown) => void = () => undefined;
        const floorPlan = vi.fn(() => new Promise((r) => (release = r)));
        mount(
            [
                { id: 1, name: 'Pizza Margarita', price: 100, seat: 1 },
                { id: 2, name: 'Cola', price: 50, seat: 1, originTableId: 7 },
            ],
            { floorPlan },
        );
        const btn = await screen.findByRole('button', { name: 'Cada silla paga lo suyo' });
        fireEvent.click(btn);
        await waitFor(() => expect(floorPlan).toHaveBeenCalled());
        fireEvent.click(screen.getByRole('button', { name: 'Por monto' }));
        release({ data: { tables: [{ id: 7, number: '7' }] } });
        await new Promise((r) => setTimeout(r, 20));
        expect(names()).toEqual(['Persona 1', 'Persona 2']);
    });

    it('sin sillas (o una sola) no se ofrece', async () => {
        const api = mount([
            { id: 1, name: 'Pizza Margarita', price: 100, seat: 1 },
            { id: 2, name: 'Cola', price: 50 },
        ]);
        await settingRead(api);
        expect(seatButton()).toBeNull();
    });

    it('con «Cuentas por silla» apagado en la sucursal no se ofrece', async () => {
        const api = mount(SEATED, { resolvedSettings: seatSetting(false) });
        await settingRead(api);
        expect(seatButton()).toBeNull();
    });

    it('sin mesa (pedido para llevar) no se ofrece', async () => {
        const server = makeServer({ lines: SEATED });
        const orderDetail = vi.fn(async () => ({ ...(await server.api.orderDetail(102)), tableId: null, table: null }));
        const api = mount(SEATED, { orderDetail });
        await settingRead(api);
        expect(seatButton()).toBeNull();
    });

    it('con una división guardada en caja no se ofrece', async () => {
        const api = mount(SEATED, {}, { webPlan: [{ payerName: 'Ana', amount: 150 }, { payerName: 'Luis', amount: 114.5 }] });
        await settingRead(api);
        expect(await screen.findByText(/División guardada en caja/)).toBeInTheDocument();
        expect(seatButton()).toBeNull();
    });

    it('una mesa unida que el plano no trae se llama «Otra mesa», nunca por su id', async () => {
        const api = mount(
            [
                { id: 1, name: 'Pizza Margarita', price: 100, seat: 1 },
                { id: 2, name: 'Cola', price: 50, seat: 1, originTableId: 7 },
                { id: 3, name: 'Pan', price: 30, seat: 1, originTableId: 9 },
            ],
            { floorPlan: vi.fn().mockResolvedValue({ data: { tables: [{ id: 2, number: '2' }] } }) },
        );
        fireEvent.click(await screen.findByRole('button', { name: 'Cada silla paga lo suyo' }));
        // two unknown tables are told apart by a counter, never by their database id
        await screen.findByDisplayValue('Otra mesa 1 · Silla 1');
        expect(names()).toEqual(['Silla 1', 'Otra mesa 1 · Silla 1', 'Otra mesa 2 · Silla 1']);
        // the names reach the server as they are shown
        await waitFor(() => expect(api.splitByItems.mock.calls.slice(-1)[0]?.[1].map((a: { personName: string }) => a.personName)).toEqual(['Silla 1', 'Otra mesa 1 · Silla 1', 'Otra mesa 2 · Silla 1']));
    });

    it('una mesa del plano sin número también es «Otra mesa»', async () => {
        mount(
            [
                { id: 1, name: 'Pizza Margarita', price: 100, seat: 1 },
                { id: 2, name: 'Cola', price: 50, seat: 1, originTableId: 7 },
            ],
            { floorPlan: vi.fn().mockResolvedValue({ data: { tables: [{ id: 2, number: '2' }, { id: 7, number: null }] } }) },
        );
        fireEvent.click(await screen.findByRole('button', { name: 'Cada silla paga lo suyo' }));
        await waitFor(() => expect(names()).toEqual(['Silla 1', 'Otra mesa · Silla 1']));
    });

    it('si el plano falla, la otra mesa se llama «Otra mesa»', async () => {
        mount(
            [
                { id: 1, name: 'Pizza Margarita', price: 100, seat: 1 },
                { id: 2, name: 'Cola', price: 50, seat: 1, originTableId: 7 },
            ],
            { floorPlan: vi.fn().mockRejectedValue(new Error('offline')) },
        );
        fireEvent.click(await screen.findByRole('button', { name: 'Cada silla paga lo suyo' }));
        await screen.findByDisplayValue('Otra mesa · Silla 1');
        expect(names()).toEqual(['Silla 1', 'Otra mesa · Silla 1']);
    });

    // Was "tras un traslado ... las sillas no llevan mesa": a full transfer stamps no origin, so these lines came from
    // another table (join or partial transfer) and are named by it, as on the web caja and the printed ticket.
    it('aunque todas las sillas vengan de la misma otra mesa, llevan el número de esa mesa', async () => {
        const floorPlan = vi.fn().mockResolvedValue({ data: { tables: [{ id: 2, number: '2' }, { id: 5, number: '5' }] } });
        mount(
            [
                { id: 1, name: 'Pizza Margarita', price: 100, seat: 1, originTableId: 5 },
                { id: 2, name: 'Cola', price: 50, seat: 2, quantity: 2, originTableId: 5 },
                { id: 3, name: 'Pan', price: 30, originTableId: 5 },
            ],
            { floorPlan },
        );
        fireEvent.click(await screen.findByRole('button', { name: 'Cada silla paga lo suyo' }));
        await waitFor(() => expect(names()).toEqual(['5 · Silla 1', '5 · Silla 2']));
        const people = screen.getByRole('region', { name: 'Personas' });
        expect(within(within(people).getByRole('article', { name: 'Persona 2' })).getByText('Cola ×2')).toBeInTheDocument();
        expect(floorPlan).toHaveBeenCalled();
    });
});

describe('Cada silla paga lo suyo: no pisa el trabajo manual sin preguntar', () => {
    const assign = (line: string | RegExp, person: string) => {
        fireEvent.click(within(screen.getByRole('region', { name: 'Dividir cuenta' })).getByRole('button', { name: line }));
        fireEvent.click(screen.getByRole('button', { name: `Asignar a ${person}` }));
    };
    const prompt = () => screen.queryByText('¿Reemplazar la división actual por sillas?');
    const mineOf = (n: number) => within(screen.getByRole('region', { name: 'Personas' })).getByRole('article', { name: `Persona ${n}` });

    it('con un producto ya asignado pregunta antes; Cancelar deja todo como estaba', async () => {
        mount(SEATED);
        const btn = await screen.findByRole('button', { name: 'Cada silla paga lo suyo' });
        assign('Pan', 'Persona 1');
        fireEvent.click(btn);
        expect(prompt()).toBeInTheDocument();
        expect(seatButton()).toBeNull();
        expect(names()).toEqual(['Persona 1', 'Persona 2']);
        // the tapped button is gone: focus moves into the question, and screen readers hear it
        expect(screen.getByRole('button', { name: 'Cancelar' })).toHaveFocus();
        expect(prompt()).toHaveAttribute('role', 'status');
        fireEvent.click(screen.getByRole('button', { name: 'Cancelar' }));
        expect(prompt()).toBeNull();
        expect(names()).toEqual(['Persona 1', 'Persona 2']);
        expect(within(mineOf(1)).getByText('Pan')).toBeInTheDocument();
        expect(seatButton()).toBeInTheDocument();
    });

    it('Reemplazar arma la división por sillas', async () => {
        mount(SEATED);
        const btn = await screen.findByRole('button', { name: 'Cada silla paga lo suyo' });
        assign('Pan', 'Persona 1');
        fireEvent.click(btn);
        fireEvent.click(screen.getByRole('button', { name: 'Reemplazar' }));
        expect(prompt()).toBeNull();
        expect(names()).toEqual(['Silla 1', 'Silla 2']);
        expect(within(mineOf(1)).queryByText('Pan')).toBeNull();
        expect(within(mineOf(1)).getByText('Pizza Margarita')).toBeInTheDocument();
    });

    it('con una persona renombrada o agregada también pregunta', async () => {
        mount(SEATED);
        const btn = await screen.findByRole('button', { name: 'Cada silla paga lo suyo' });
        fireEvent.change(screen.getByRole('textbox', { name: 'Nombre de la persona 1' }), { target: { value: 'Ana' } });
        fireEvent.click(btn);
        expect(prompt()).toBeInTheDocument();
        fireEvent.click(screen.getByRole('button', { name: 'Cancelar' }));
        fireEvent.change(screen.getByRole('textbox', { name: 'Nombre de la persona 1' }), { target: { value: 'Persona 1' } });
        fireEvent.click(screen.getByRole('button', { name: '+ Persona' }));
        fireEvent.click(screen.getByRole('button', { name: 'Cada silla paga lo suyo' }));
        expect(prompt()).toBeInTheDocument();
        expect(names()).toEqual(['Persona 1', 'Persona 2', 'Persona 3']);
    });

    it('si ya es exactamente la división por sillas, tocar de nuevo no pregunta ni borra el método elegido', async () => {
        mount(SEATED);
        fireEvent.click(await screen.findByRole('button', { name: 'Cada silla paga lo suyo' }));
        expect(names()).toEqual(['Silla 1', 'Silla 2']);
        fireEvent.change(screen.getByRole('combobox', { name: 'Método de Silla 1' }), { target: { value: '2' } });
        fireEvent.click(screen.getByRole('button', { name: 'Cada silla paga lo suyo' }));
        expect(prompt()).toBeNull();
        expect((screen.getByRole('combobox', { name: 'Método de Silla 1' }) as HTMLSelectElement).value).toBe('2');
    });

    it('cambiar la forma de dividir con la pregunta abierta la cancela', async () => {
        mount(SEATED);
        const btn = await screen.findByRole('button', { name: 'Cada silla paga lo suyo' });
        assign('Pan', 'Persona 1');
        fireEvent.click(btn);
        expect(prompt()).toBeInTheDocument();
        fireEvent.click(screen.getByRole('button', { name: 'Por monto' }));
        expect(prompt()).toBeNull();
        fireEvent.click(screen.getByRole('button', { name: 'Por productos' }));
        expect(prompt()).toBeNull();
        expect(names()).toEqual(['Persona 1', 'Persona 2']);
    });

    it('cobrar a una persona con la pregunta abierta la cancela (el plan queda fijo)', async () => {
        mount(SEATED);
        const btn = await screen.findByRole('button', { name: 'Cada silla paga lo suyo' });
        assign('Pizza Margarita', 'Persona 1');
        assign('Pan', 'Persona 1');
        assign(/^Cola/, 'Persona 2');
        fireEvent.click(screen.getByRole('button', { name: 'Asignar a Persona 2' }));
        const charge = screen.getByRole('button', { name: 'Cobrar a Persona 1' });
        await waitFor(() => expect(charge).toBeEnabled());
        fireEvent.click(btn);
        expect(prompt()).toBeInTheDocument();
        fireEvent.click(charge);
        await waitFor(() => expect(within(mineOf(1)).getByText('Pagado')).toBeInTheDocument());
        expect(prompt()).toBeNull();
        expect(seatButton()).toBeNull();
        expect(names()).toEqual(['Persona 1', 'Persona 2']);
    });

    it('con un cobro en camino (aún sin respuesta) Reemplazar no cambia a las personas', async () => {
        let release: () => void = () => undefined;
        const preinvoice = vi.fn(() => new Promise<void>((r) => (release = r)));
        mount(SEATED, { preinvoice });
        const btn = await screen.findByRole('button', { name: 'Cada silla paga lo suyo' });
        assign('Pizza Margarita', 'Persona 1');
        assign('Pan', 'Persona 1');
        assign(/^Cola/, 'Persona 2');
        fireEvent.click(screen.getByRole('button', { name: 'Asignar a Persona 2' }));
        const charge = screen.getByRole('button', { name: 'Cobrar a Persona 1' });
        await waitFor(() => expect(charge).toBeEnabled());
        fireEvent.click(btn);
        expect(prompt()).toBeInTheDocument();
        fireEvent.click(charge);
        await waitFor(() => expect(preinvoice).toHaveBeenCalled());
        const replace = screen.queryByRole('button', { name: 'Reemplazar' });
        if (replace) fireEvent.click(replace);
        expect(names()).toEqual(['Persona 1', 'Persona 2']);
        expect(seatButton()).toBeNull();
        await act(async () => {
            release();
            await new Promise((r) => setTimeout(r, 0));
        });
        await waitFor(() => expect(within(mineOf(1)).getByText('Pagado')).toBeInTheDocument());
        expect(names()).toEqual(['Persona 1', 'Persona 2']);
    });

    it('la pregunta sale después de cargar el plano y cuenta lo asignado mientras cargaba', async () => {
        let release: (v: unknown) => void = () => undefined;
        const floorPlan = vi.fn(() => new Promise((r) => (release = r)));
        mount(
            [
                { id: 1, name: 'Pizza Margarita', price: 100, seat: 1 },
                { id: 2, name: 'Cola', price: 50, seat: 1, originTableId: 7 },
                { id: 3, name: 'Pan', price: 30 },
            ],
            { floorPlan },
        );
        const btn = await screen.findByRole('button', { name: 'Cada silla paga lo suyo' });
        fireEvent.click(btn);
        await waitFor(() => expect(floorPlan).toHaveBeenCalledTimes(1));
        // work done while the floor plan loads counts too
        assign('Pan', 'Persona 1');
        await act(async () => {
            release({ data: { tables: [{ id: 7, number: '7' }] } });
            await new Promise((r) => setTimeout(r, 0));
        });
        expect(prompt()).toBeInTheDocument();
        expect(screen.getByRole('button', { name: 'Cancelar' })).toHaveFocus();
        expect(names()).toEqual(['Persona 1', 'Persona 2']);
        fireEvent.click(screen.getByRole('button', { name: 'Reemplazar' }));
        expect(names()).toEqual(['Silla 1', '7 · Silla 1']);
    });
});
