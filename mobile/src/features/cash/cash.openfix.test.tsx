import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { canSuperviseShifts } from '../../core/permissions';
import { CashError } from '../../data/cashTypes';
import { closeTicket } from '../print/closeTicket';
import { OPENING_COUNT, reportOf } from '../print/reportFixture';
import { CloseReportScreen } from './CloseReportScreen';
import OpenShiftFlow from './OpenShiftFlow';
import { OpenShiftScreen, REGISTERS_REFRESH_MS } from './OpenShiftScreen';
import { OpenShiftsScreen, sinceOf } from './OpenShiftsScreen';
import { cashSession, makeCash, REGISTERS, SHIFT } from './testkit';

afterEach(() => {
    cleanup();
    vi.useRealTimers();
    vi.restoreAllMocks();
});

const noop = () => undefined;
const click = (name: string | RegExp) => fireEvent.click(screen.getByRole('button', { name }));
const count = (name: string, n: number) => {
    click(name);
    for (const d of String(n)) click(d);
};
const footer = () => screen.getByRole('button', { name: /^(Abrir turno|Abriendo|Elige una caja|Cuenta el fondo|Sin conexión|Caja ocupada|Cargando cajas|No hay cajas)/ });
const busy = (id: number, userId = 9) => ({ id: 90 + id, startDate: '2026-11-20T14:00:00.000Z', userId, user: { id: userId, name: 'Luis Gomez' } });
const withBusy = (id: number) => REGISTERS.map((r) => (r.id === id ? { ...r, activeShift: busy(id) } : r));
const free = (id: number) => REGISTERS.map((r) => (r.id === id ? { ...r, activeShift: null } : r));
const show = (props: Partial<Parameters<typeof OpenShiftScreen>[0]> & { api?: ReturnType<typeof makeCash> } = {}) => {
    const api = props.api ?? makeCash();
    render(<OpenShiftScreen api={api} openShift={vi.fn().mockResolvedValue(SHIFT) as never} onOpened={noop} onBack={noop} {...props} />);
    return api;
};

describe('#2 #4 register list stays fresh', () => {
    it('re-reads every 15 s, frees Caja 2 and keeps the chosen register and the count', async () => {
        vi.useFakeTimers();
        const registers = vi.fn().mockResolvedValueOnce(REGISTERS).mockResolvedValue(free(2));
        show({ api: makeCash({ registers }) });
        await act(async () => {
            await vi.advanceTimersByTimeAsync(1);
        });
        click(/Caja 1/);
        count('Billete C$ 10', 5);
        expect(screen.getByRole('button', { name: /Caja 2/ })).toBeDisabled();
        await act(async () => {
            await vi.advanceTimersByTimeAsync(REGISTERS_REFRESH_MS);
        });
        expect(screen.getByRole('button', { name: /Caja 2/ })).toBeEnabled();
        expect(screen.getByRole('button', { name: /Caja 1/ })).toHaveAttribute('aria-pressed', 'true');
        expect(screen.getByTestId('float-total')).toHaveTextContent('50');
        expect(screen.queryByTestId('occupied-note')).toBeNull();
    });

    it('clears the choice (not the count) when the chosen register became occupied', async () => {
        vi.useFakeTimers();
        const registers = vi.fn().mockResolvedValueOnce(REGISTERS).mockResolvedValue(withBusy(1));
        show({ api: makeCash({ registers }) });
        await act(async () => {
            await vi.advanceTimersByTimeAsync(1);
        });
        click(/Caja 1/);
        count('Billete C$ 10', 5);
        await act(async () => {
            await vi.advanceTimersByTimeAsync(REGISTERS_REFRESH_MS);
        });
        expect(screen.getByRole('button', { name: /Caja 1/ })).toBeDisabled();
        expect(screen.getByRole('button', { name: /Caja 1/ })).toHaveAttribute('aria-pressed', 'false');
        expect(screen.getByTestId('float-total')).toHaveTextContent('50');
        expect(footer()).toHaveTextContent('Caja ocupada');
    });

    it('re-reads when the page becomes visible again and when the connection returns', async () => {
        const registers = vi.fn().mockResolvedValue(REGISTERS);
        show({ api: makeCash({ registers }) });
        await screen.findByRole('button', { name: /Caja 1/ });
        expect(registers).toHaveBeenCalledTimes(1);
        fireEvent(document, new Event('visibilitychange'));
        await waitFor(() => expect(registers).toHaveBeenCalledTimes(2));
        const spy = vi.spyOn(navigator, 'onLine', 'get').mockReturnValue(false);
        act(() => void window.dispatchEvent(new Event('offline')));
        spy.mockReturnValue(true);
        act(() => void window.dispatchEvent(new Event('online')));
        await waitFor(() => expect(registers.mock.calls.length).toBeGreaterThanOrEqual(3));
    });

    it('does not poll while offline', async () => {
        vi.useFakeTimers();
        vi.spyOn(navigator, 'onLine', 'get').mockReturnValue(false);
        const registers = vi.fn().mockResolvedValue(REGISTERS);
        show({ api: makeCash({ registers }) });
        await act(async () => {
            await vi.advanceTimersByTimeAsync(REGISTERS_REFRESH_MS * 2);
        });
        expect(registers).toHaveBeenCalledTimes(1);
    });

    it('a reload that returns the register free clears the "taken" mark from an OCCUPIED reply', async () => {
        const openShift = vi.fn().mockRejectedValue(new CashError('CASH_REGISTER_OCCUPIED', 'x', { occupiedBy: { id: 9, name: 'Luis Gomez' } }));
        show({ openShift: openShift as never });
        await screen.findByRole('button', { name: /Caja 1/ });
        click(/Caja 1/);
        count('Billete C$ 10', 5);
        click(/Abrir turno con C\$ 50/);
        await screen.findByRole('alert');
        await waitFor(() => expect(screen.getByRole('button', { name: /Caja 1/ })).toBeEnabled());
        expect(screen.getByRole('button', { name: /Caja 1/ })).toHaveTextContent('Libre');
    });
});

describe('#3 payment path reaches Turnos abiertos', () => {
    it('OpenShiftFlow offers "Cerrar ese turno" that calls onSupervise', async () => {
        const onSupervise = vi.fn();
        render(<OpenShiftFlow loadCash={() => Promise.resolve(makeCash() as never)} onOpened={noop} onBack={noop} onSupervise={onSupervise} />);
        fireEvent.click(await screen.findByRole('button', { name: 'Cerrar ese turno de Caja 2' }));
        expect(onSupervise).toHaveBeenCalledTimes(1);
        expect(screen.getByRole('button', { name: 'Turnos abiertos' })).toBeInTheDocument();
    });
    it('without the right, the note names the way out in Caja', async () => {
        render(<OpenShiftFlow loadCash={() => Promise.resolve(makeCash() as never)} onOpened={noop} onBack={noop} />);
        expect(await screen.findByTestId('occupied-note')).toHaveTextContent('Pide a Luis Gomez o a un cajero que lo cierre en Caja › Turnos abiertos.');
    });
});

describe('#5 the big button always says why', () => {
    it('Cargando cajas… while loading', () => {
        show({ api: makeCash({ registers: vi.fn(() => new Promise(() => undefined)) }) });
        expect(footer()).toHaveTextContent('Cargando cajas…');
        expect(footer()).toBeDisabled();
    });
    it('No hay cajas disponibles when the list is empty or failed', async () => {
        show({ api: makeCash({ registers: vi.fn().mockResolvedValue([]) }) });
        await waitFor(() => expect(footer()).toHaveTextContent('No hay cajas disponibles'));
        cleanup();
        show({ api: makeCash({ registers: vi.fn().mockRejectedValue(new Error('boom')) }) });
        await waitFor(() => expect(footer()).toHaveTextContent('No hay cajas disponibles'));
    });
    it('Abriendo turno… while pending', async () => {
        show({ openShift: vi.fn(() => new Promise(() => undefined)) as never });
        fireEvent.click(await screen.findByRole('button', { name: /Caja 1/ }));
        count('Billete C$ 10', 5);
        click(/Abrir turno con C\$ 50/);
        expect(footer()).toHaveTextContent('Abriendo turno…');
        expect(footer()).toBeDisabled();
    });
});

describe('#6 Reintentar is never a dead button', () => {
    it('is hidden offline', async () => {
        const openShift = vi.fn().mockRejectedValue(new Error('Network Error'));
        show({ openShift: openShift as never });
        fireEvent.click(await screen.findByRole('button', { name: /Caja 1/ }));
        count('Billete C$ 10', 5);
        click(/Abrir turno con C\$ 50/);
        await screen.findByRole('alert');
        expect(screen.getByRole('button', { name: 'Reintentar' })).toBeEnabled();
        vi.spyOn(navigator, 'onLine', 'get').mockReturnValue(false);
        act(() => void window.dispatchEvent(new Event('offline')));
        await waitFor(() => expect(screen.queryByRole('button', { name: 'Reintentar' })).toBeNull());
    });
});

describe('#7 retry after an edit when the first try did open the shift', () => {
    it('occupied by me counts as opened', async () => {
        const openShift = vi.fn().mockRejectedValue(new CashError('CASH_REGISTER_OCCUPIED', 'x', { occupiedBy: { id: 5, name: 'Carla Cajera' } }));
        const onOpened = vi.fn();
        show({ openShift: openShift as never, onOpened, currentUserId: 5 });
        fireEvent.click(await screen.findByRole('button', { name: /Caja 1/ }));
        count('Billete C$ 10', 5);
        click(/Abrir turno con C\$ 50/);
        await waitFor(() => expect(onOpened).toHaveBeenCalledTimes(1));
        expect(screen.queryByRole('alert')).toBeNull();
    });
    it('occupied by someone else is still an error', async () => {
        const openShift = vi.fn().mockRejectedValue(new CashError('CASH_REGISTER_OCCUPIED', 'x', { occupiedBy: { id: 9, name: 'Luis Gomez' } }));
        const onOpened = vi.fn();
        show({ openShift: openShift as never, onOpened, currentUserId: 5 });
        fireEvent.click(await screen.findByRole('button', { name: /Caja 1/ }));
        count('Billete C$ 10', 5);
        click(/Abrir turno con C\$ 50/);
        expect(await screen.findByRole('alert')).toHaveTextContent('Luis Gomez');
        expect(onOpened).not.toHaveBeenCalled();
    });
});

describe('#8 nothing can be edited while the request is pending', () => {
    it('locks denominations, keypad and register buttons', async () => {
        show({ openShift: vi.fn(() => new Promise(() => undefined)) as never });
        fireEvent.click(await screen.findByRole('button', { name: /Caja 1/ }));
        count('Billete C$ 10', 5);
        click(/Abrir turno con C\$ 50/);
        expect(screen.getByRole('button', { name: 'Billete C$ 100' })).toBeDisabled();
        expect(screen.getByRole('button', { name: '1' })).toBeDisabled();
        expect(screen.getByRole('button', { name: /Caja 1/ })).toBeDisabled();
    });
});

describe('0.25 coins on open', () => {
    it('3 x 0.25 sends startAmount 0.75 and the matching count', async () => {
        const openShift = vi.fn().mockResolvedValue(SHIFT);
        show({ openShift: openShift as never });
        fireEvent.click(await screen.findByRole('button', { name: /Caja 1/ }));
        count('Moneda C$ 0.25', 3);
        click(/Abrir turno con C\$ 0\.75/);
        await waitFor(() => expect(openShift).toHaveBeenCalledTimes(1));
        const body = openShift.mock.calls[0][0];
        expect(body.startAmount).toBe(0.75);
        expect(body.openingCount).toEqual({ bills: [], coins: [{ denomination: 0.25, count: 3 }] });
    });
});

describe('#9 bills and coins are told apart in the report', () => {
    const both = { bills: [{ denomination: 10, count: 3 }], coins: [{ denomination: 10, count: 2 }] };
    it('screen', async () => {
        render(<CloseReportScreen api={makeCash({ report: vi.fn().mockResolvedValue(reportOf({ openingCount: both })) })} session={cashSession()} shiftId={42} onDone={noop} />);
        const sec = await screen.findByRole('region', { name: 'Fondo inicial · billetaje' });
        expect(sec).toHaveTextContent('Billete C$ 10 × 3');
        expect(sec).toHaveTextContent('Moneda C$ 10 × 2');
    });
    it('ticket, within 48 columns', () => {
        const text = closeTicket(reportOf({ openingCount: both }), { width: 48 } as never);
        expect(text).toMatch(/3 x Billete C\$ 10\s+C\$ 30\.00/);
        expect(text).toMatch(/2 x Moneda C\$ 10\s+C\$ 20\.00/);
        for (const line of closeTicket(reportOf({ openingCount: OPENING_COUNT }), { width: 48 } as never).split('\n')) expect(line.length).toBeLessThanOrEqual(48);
    });
});

describe('#10 Turnos abiertos shows the date of an older shift', () => {
    it('sinceOf: time only today, date plus time before', () => {
        const now = new Date(2026, 11, 10, 20, 0);
        expect(sinceOf(new Date(2026, 11, 10, 8, 15).toISOString(), now)).not.toMatch(/dic/);
        expect(sinceOf(new Date(2026, 11, 9, 20, 15).toISOString(), now)).toMatch(/^9 dic\.? ?/);
        expect(sinceOf('nope', now)).toBe('');
    });
    it('the list shows it', async () => {
        const old = new Date(2026, 0, 3, 20, 15).toISOString();
        const api = makeCash({ registers: vi.fn().mockResolvedValue([{ ...REGISTERS[1], activeShift: { ...busy(2), startDate: old } }]) });
        render(<OpenShiftsScreen api={api} onBack={noop} onCount={noop} />);
        expect(await screen.findByText(/desde 3 ene/)).toBeInTheDocument();
    });
});

describe('#14 CAJERO without an active branch', () => {
    it('is not offered Turnos abiertos; admins and branch cashiers are', () => {
        const s = cashSession('CAJERO');
        expect(canSuperviseShifts({ ...s.user, branchId: 1 })).toBe(true);
        expect(canSuperviseShifts({ ...s.user, branchId: null })).toBe(false);
        expect(canSuperviseShifts({ ...cashSession('ADMIN').user, branchId: null })).toBe(true);
        expect(canSuperviseShifts({ ...cashSession('SUPERADMIN').user, branchId: null })).toBe(true);
        expect(canSuperviseShifts({ ...cashSession('MESERO').user, branchId: 1 })).toBe(false);
    });
});
