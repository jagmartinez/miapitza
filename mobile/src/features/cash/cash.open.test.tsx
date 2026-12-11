import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { CashError } from '../../data/cashTypes';
import { CashHome } from './CashHome';
import { OpenShiftScreen } from './OpenShiftScreen';
import { BLIND, cashSession, makeCash, REGISTERS, SHIFT } from './testkit';

afterEach(cleanup);

const noop = () => undefined;
const click = (name: string | RegExp) => fireEvent.click(screen.getByRole('button', { name }));
const pickRegister = async (name: RegExp) => fireEvent.click(await screen.findByRole('button', { name }));

function renderOpen(over: Parameters<typeof makeCash>[0] = {}, extra: { openShift?: ReturnType<typeof vi.fn>; onOpened?: () => void } = {}) {
    const api = makeCash(over);
    const openShift = extra.openShift ?? vi.fn().mockResolvedValue(SHIFT);
    const onOpened = extra.onOpened ?? vi.fn();
    render(<OpenShiftScreen api={api} openShift={openShift as never} onOpened={onOpened} onBack={noop} />);
    return { api, openShift, onOpened };
}

/** Counts `n` of a denomination ("Billete C$ 100"): tap it, then type the number. */
const count = (name: string, n: number) => {
    fireEvent.click(screen.getByRole('button', { name }));
    for (const d of String(n)) click(d);
};
const footer = () => screen.getByRole('button', { name: /^(Abrir turno|Elige una caja|Cuenta el fondo|Sin conexión|Caja ocupada)/ });

describe('OpenShiftScreen', () => {
    it('shows the three steps', async () => {
        renderOpen();
        const steps = await screen.findByRole('list', { name: 'Pasos' });
        expect(steps).toHaveTextContent('① Caja');
        expect(steps).toHaveTextContent('② Contar fondo');
        expect(steps).toHaveTextContent('③ Abrir');
    });

    it('occupied register shows who has it and cannot be chosen', async () => {
        renderOpen();
        const busy = await screen.findByRole('button', { name: /Caja 2/ });
        expect(busy).toBeDisabled();
        expect(busy).toHaveTextContent('Luis Gomez');
        expect(screen.getByRole('button', { name: /Caja 1/ })).toBeEnabled();
    });

    it('has no quick amount chips and no free amount keypad for the float; Sugerido is plain text', async () => {
        renderOpen();
        await pickRegister(/Caja 1/);
        expect(await screen.findByText('Sugerido C$ 800')).toBeInTheDocument();
        expect(screen.queryByRole('button', { name: /Sugerido/ })).toBeNull();
        expect(screen.queryByRole('group', { name: 'Montos rápidos' })).toBeNull();
        expect(screen.queryByRole('button', { name: 'Contar billetes' })).toBeNull();
        // the keypad does nothing until a denomination is chosen
        expect(screen.getByRole('button', { name: '5' })).toBeDisabled();
        expect(footer()).toHaveTextContent('Cuenta el fondo');
    });

    it('button text says what is missing, in priority order', async () => {
        const spy = vi.spyOn(navigator, 'onLine', 'get').mockReturnValue(false);
        const view = render(<OpenShiftScreen api={makeCash()} openShift={vi.fn() as never} onOpened={noop} onBack={noop} />);
        expect(footer()).toHaveTextContent('Sin conexión');
        expect(footer()).toBeDisabled();
        spy.mockRestore();
        view.unmount();

        // two free registers: none is picked for the cashier
        renderOpen({ registers: vi.fn().mockResolvedValue([REGISTERS[0], { ...REGISTERS[0], id: 3, name: 'Caja 3' }]) });
        await screen.findByRole('button', { name: /Caja 3/ });
        expect(footer()).toHaveTextContent('Elige una caja');
        await pickRegister(/Caja 1/);
        expect(footer()).toHaveTextContent('Cuenta el fondo');
        expect(footer()).toBeDisabled();
        count('Billete C$ 100', 2);
        expect(footer()).toHaveTextContent('Abrir turno con C$ 200');
        expect(footer()).toBeEnabled();
    });

    it('every register occupied: the button says Caja ocupada', async () => {
        const taken = REGISTERS.map((r) => ({ ...r, activeShift: r.activeShift ?? { id: 91, startDate: '2026-11-20T14:00:00.000Z', userId: 8, user: { id: 8, name: 'Ana Ruiz' } } }));
        renderOpen({ registers: vi.fn().mockResolvedValue(taken) });
        await screen.findByRole('button', { name: /Caja 2/ });
        expect(footer()).toHaveTextContent('Caja ocupada');
        expect(footer()).toBeDisabled();
    });

    it('opens with the count: openingCount adds up to startAmount, one action id; the double tap sends once', async () => {
        let resolve!: (v: unknown) => void;
        const openShift = vi.fn().mockImplementation(() => new Promise((r) => (resolve = r)));
        const { onOpened } = renderOpen({}, { openShift });
        await pickRegister(/Caja 1/);
        count('Billete C$ 500', 2);
        count('Billete C$ 100', 3);
        count('Moneda C$ 0.5', 4);
        const open = screen.getByRole('button', { name: /Abrir turno con C\$ 1,?302/ });
        fireEvent.click(open);
        fireEvent.click(open);
        expect(openShift).toHaveBeenCalledTimes(1);
        const [body, opts] = openShift.mock.calls[0];
        expect(opts).toEqual({ actionId: expect.any(String) });
        expect(body.cashRegisterId).toBe(1);
        expect(body.startAmount).toBe(1302);
        expect(body.openingCount).toEqual({
            bills: [{ denomination: 500, count: 2 }, { denomination: 100, count: 3 }],
            coins: [{ denomination: 0.5, count: 4 }],
        });
        const sum = [...body.openingCount.bills, ...body.openingCount.coins].reduce((t: number, r: { denomination: number; count: number }) => t + r.denomination * r.count, 0);
        expect(sum).toBe(body.startAmount);
        resolve(SHIFT);
        await waitFor(() => expect(onOpened).toHaveBeenCalledTimes(1));
    });

    it('cannot open without a count', async () => {
        const { openShift } = renderOpen();
        await pickRegister(/Caja 1/);
        fireEvent.click(footer());
        expect(openShift).not.toHaveBeenCalled();
        count('Billete C$ 100', 1);
        click('Borrar');
        expect(footer()).toHaveTextContent('Cuenta el fondo');
        expect(footer()).toBeDisabled();
    });

    it('a failed open reuses the action id on Reintentar', async () => {
        const openShift = vi.fn().mockRejectedValueOnce(new Error('Network Error')).mockResolvedValue(SHIFT);
        renderOpen({}, { openShift });
        await pickRegister(/Caja 1/);
        count('Billete C$ 10', 5);
        fireEvent.click(screen.getByRole('button', { name: /Abrir turno con C\$ 50/ }));
        fireEvent.click(await screen.findByRole('button', { name: 'Reintentar' }));
        await waitFor(() => expect(openShift).toHaveBeenCalledTimes(2));
        expect(openShift.mock.calls[1][1]).toEqual(openShift.mock.calls[0][1]);
    });

    it('a new submit after changing the count gets a new action id', async () => {
        const openShift = vi.fn().mockRejectedValueOnce(new Error('Network Error')).mockResolvedValue(SHIFT);
        renderOpen({}, { openShift });
        await pickRegister(/Caja 1/);
        count('Billete C$ 10', 5);
        fireEvent.click(screen.getByRole('button', { name: /Abrir turno con C\$ 50/ }));
        await screen.findByRole('button', { name: 'Reintentar' });
        count('Billete C$ 10', 6);
        fireEvent.click(screen.getByRole('button', { name: /Abrir turno con C\$ 560/ }));
        await waitFor(() => expect(openShift).toHaveBeenCalledTimes(2));
        expect(openShift.mock.calls[1][1]).not.toEqual(openShift.mock.calls[0][1]);
    });

    it('maps CASH_COUNT_MISMATCH and CASH_INVALID_BREAKDOWN to clear Spanish text', async () => {
        const openShift = vi.fn().mockRejectedValueOnce(new CashError('CASH_COUNT_MISMATCH', 'El fondo inicial (50) no coincide con el total del billetaje (60)')).mockRejectedValueOnce(new CashError('CASH_INVALID_BREAKDOWN', 'bad'));
        renderOpen({}, { openShift });
        await pickRegister(/Caja 1/);
        count('Billete C$ 10', 5);
        fireEvent.click(screen.getByRole('button', { name: /Abrir turno con C\$ 50/ }));
        expect(await screen.findByRole('alert')).toHaveTextContent('El fondo no coincide con el conteo de billetes');
        fireEvent.click(screen.getByRole('button', { name: /Abrir turno con C\$ 50/ }));
        await waitFor(() => expect(screen.getByRole('alert')).toHaveTextContent('El conteo de billetes no es válido'));
    });

    it('occupied conflict from the server names the occupant', async () => {
        const openShift = vi.fn().mockRejectedValue(new CashError('CASH_REGISTER_OCCUPIED', 'Caja ocupada', { occupiedBy: { id: 9, name: 'Luis Gomez' } }));
        renderOpen({}, { openShift });
        await pickRegister(/Caja 1/);
        count('Billete C$ 10', 5);
        fireEvent.click(screen.getByRole('button', { name: /Abrir turno con C\$ 50/ }));
        expect(await screen.findByRole('alert')).toHaveTextContent('Luis Gomez');
    });

    it('after OCCUPIED the register is deselected, marked taken and cannot be chosen again', async () => {
        const openShift = vi.fn().mockRejectedValue(new CashError('CASH_REGISTER_OCCUPIED', 'Caja ocupada', { occupiedBy: { id: 9, name: 'Luis Gomez' } }));
        const taken = REGISTERS.map((r) => (r.id === 1 ? { ...r, activeShift: { id: 91, startDate: '2026-11-20T14:00:00.000Z', userId: 9, user: { id: 9, name: 'Luis Gomez' } } } : r));
        const registers = vi.fn().mockResolvedValueOnce(REGISTERS).mockResolvedValue(taken);
        renderOpen({ registers }, { openShift });
        await pickRegister(/Caja 1/);
        count('Billete C$ 10', 5);
        fireEvent.click(screen.getByRole('button', { name: /Abrir turno con C\$ 50/ }));
        await screen.findByRole('alert');
        const one = screen.getByRole('button', { name: /Caja 1/ });
        expect(one).toBeDisabled();
        expect(one).toHaveTextContent('Luis Gomez');
        expect(footer()).toBeDisabled();
        expect(footer()).toHaveTextContent('Caja ocupada');
    });

    it('Back is disabled while the open is pending', async () => {
        const openShift = vi.fn().mockImplementation(() => new Promise(() => undefined));
        renderOpen({}, { openShift });
        await pickRegister(/Caja 1/);
        count('Billete C$ 10', 5);
        fireEvent.click(screen.getByRole('button', { name: /Abrir turno con C\$ 50/ }));
        expect(screen.getByRole('button', { name: 'Volver' })).toBeDisabled();
    });

    it('offline shows Requiere conexión, says Sin conexión and does not send', async () => {
        const spy = vi.spyOn(navigator, 'onLine', 'get').mockReturnValue(false);
        const { openShift } = renderOpen();
        await pickRegister(/Caja 1/);
        count('Billete C$ 10', 5);
        expect(screen.getByText('Requiere conexión')).toBeInTheDocument();
        expect(footer()).toHaveTextContent('Sin conexión');
        expect(footer()).toBeDisabled();
        expect(openShift).not.toHaveBeenCalled();
        spy.mockRestore();
    });
});

describe('occupied register explained', () => {
    it('names the register, who has it and since when, with the way out', async () => {
        renderOpen();
        const note = await screen.findByTestId('occupied-note');
        expect(note).toHaveTextContent('Caja 2 tiene abierto el turno de Luis Gomez desde');
        expect(note).toHaveTextContent('Pide a Luis Gomez o a un cajero que lo cierre en Caja › Turnos abiertos.');
        expect(screen.queryByRole('button', { name: /Cerrar ese turno/ })).toBeNull(); // no supervise right
    });

    it('a supervisor gets "Cerrar ese turno", which goes to Turnos abiertos', async () => {
        const onSupervise = vi.fn();
        render(<OpenShiftScreen api={makeCash()} openShift={vi.fn() as never} onOpened={noop} onBack={noop} onSupervise={onSupervise} />);
        fireEvent.click(await screen.findByRole('button', { name: 'Cerrar ese turno de Caja 2' }));
        expect(onSupervise).toHaveBeenCalledTimes(1);
    });

    it('omits "desde" when the shift has no start date', async () => {
        const rows = [{ ...REGISTERS[1], activeShift: { id: 90, userId: 9, user: { id: 9, name: 'Luis Gomez' } } }];
        renderOpen({ registers: vi.fn().mockResolvedValue(rows) });
        expect(await screen.findByTestId('occupied-note')).toHaveTextContent(/^Caja 2 tiene abierto el turno de Luis Gomez\. Pide a Luis Gomez/);
    });
});

describe('CashHome', () => {
    it('open success lands on the active shift', async () => {
        const api = makeCash();
        api.openShift.mockImplementation(async () => {
            api.activeStatus.mockResolvedValue({ hasActiveShift: true, shift: SHIFT, requiresClose: false, message: null });
            api.summary.mockResolvedValue(BLIND);
            return SHIFT;
        });
        render(<CashHome session={cashSession()} api={api} onBack={noop} onCount={noop} />);
        await pickRegister(/Caja 1/);
        count('Billete C$ 10', 5);
        fireEvent.click(screen.getByRole('button', { name: /Abrir turno con C\$ 50/ }));
        expect(await screen.findByRole('button', { name: 'Cerrar turno' })).toBeInTheDocument();
    });

    it('ALREADY_OPEN refreshes the status and lands on the active shift', async () => {
        const api = makeCash();
        api.openShift.mockImplementation(async () => {
            api.activeStatus.mockResolvedValue({ hasActiveShift: true, shift: SHIFT, requiresClose: false, message: null });
            throw new CashError('CASH_SHIFT_ALREADY_OPEN', 'Ya tienes un turno abierto');
        });
        render(<CashHome session={cashSession()} api={api} onBack={noop} onCount={noop} />);
        await pickRegister(/Caja 1/);
        count('Billete C$ 10', 5);
        fireEvent.click(screen.getByRole('button', { name: /Abrir turno con C\$ 50/ }));
        expect(await screen.findByRole('button', { name: 'Cerrar turno' })).toBeInTheDocument();
    });

    it('a user switch resets the screen so the sheet and input of A are gone for B', async () => {
        const api = makeCash();
        api.activeStatus.mockResolvedValue({ hasActiveShift: true, shift: SHIFT, requiresClose: false, message: null });
        api.summary.mockResolvedValue(BLIND);
        const a = cashSession();
        const b = { ...a, user: { ...a.user, id: 6, name: 'Beto Cajero' } };
        const view = render(<CashHome session={a} api={api} onBack={noop} onCount={noop} />);
        await screen.findByText('Efectivo en caja');
        click('Salida');
        click('7');
        expect(screen.getByRole('dialog')).toHaveTextContent('C$ 7');
        view.rerender(<CashHome session={b} api={api} onBack={noop} onCount={noop} />);
        await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    });
});
