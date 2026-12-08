import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { userSession } from '../order/testkit';
import { makeServer } from './payment.fake';
import PaymentScreen from './PaymentScreen';

const CASHIER = ['orders.view', 'payments.process', 'invoices.issue', 'bills.split'];

function mount(lines: NonNullable<Parameters<typeof makeServer>[0]>['lines'], extra: Record<string, unknown> = {}) {
    const server = makeServer({ lines });
    const api = { ...server.api, ...extra } as typeof server.api;
    const session = userSession(CASHIER);
    render(<PaymentScreen api={api} user={session.user} orderId={102} initialMode="split" onClose={vi.fn()} onFinished={vi.fn()} />);
    return api;
}

const names = () => within(screen.getByRole('region', { name: 'Personas' })).getAllByRole('textbox', { name: /^Nombre de la persona/ }).map((i) => (i as HTMLInputElement).value);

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
        mount([
            { id: 1, name: 'Pizza Margarita', price: 100, seat: 1 },
            { id: 2, name: 'Cola', price: 50 },
        ]);
        await screen.findByRole('region', { name: 'Personas' });
        expect(screen.queryByRole('button', { name: 'Cada silla paga lo suyo' })).toBeNull();
    });
});
