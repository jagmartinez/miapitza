// @vitest-environment jsdom
import { render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter } from 'react-router-dom';
import CashRegisters from './CashRegisters';

const mocks = vi.hoisted(() => ({
    open: vi.fn(),
    getAll: vi.fn(),
    error: vi.fn(),
    warning: vi.fn(),
    navigate: vi.fn(),
}));

vi.mock('../services/api', () => ({
    cashShiftsAPI: { open: mocks.open, getAll: vi.fn().mockResolvedValue({ data: { data: [] } }) },
    cashRegistersAPI: { getAll: mocks.getAll, create: vi.fn(), getActiveShift: vi.fn() },
    branchesAPI: { getAll: vi.fn().mockResolvedValue({ data: { data: [] } }) },
}));
vi.mock('../hooks/useAuth', () => ({ useAuth: () => ({ user: { id: 1, name: 'Ana', roles: ['CAJERO'], branchId: 1 } }) }));
vi.mock('../hooks/useCurrency', () => ({
    useCurrency: () => ({ symbol: 'C$', formatMoney: (n: unknown) => `C$ ${Number(n).toFixed(2)}` }),
}));
vi.mock('../context/ToastContext', () => ({ useAppToast: () => ({ error: mocks.error, warning: mocks.warning, success: vi.fn() }) }));
vi.mock('../context/ConfirmContext', () => ({ useConfirmDialog: () => ({ confirm: vi.fn() }) }));
vi.mock('react-router-dom', async (orig) => ({ ...(await orig<typeof import('react-router-dom')>()), useNavigate: () => mocks.navigate }));

async function openModal() {
    mocks.getAll.mockResolvedValue({ data: { data: [{ id: 3, name: 'Caja 1', status: 'CLOSED', branch: { name: 'Centro' } }] } });
    render(<MemoryRouter><CashRegisters /></MemoryRouter>);
    await userEvent.click(await screen.findByRole('button', { name: /Abrir caja Caja 1/ }));
    return screen.findByRole('dialog', { name: 'Apertura de Caja' });
}

describe('Apertura de caja con billetaje', () => {
    beforeEach(() => vi.clearAllMocks());

    it('no deja abrir sin contar y dice por qué', async () => {
        await openModal();
        expect(screen.getByRole('button', { name: 'Abrir Turno' })).toBeDisabled();
        expect(screen.getByText(/el turno no se puede abrir con el fondo en cero/)).toBeInTheDocument();
        expect(mocks.open).not.toHaveBeenCalled();
    });

    it('envía openingCount que suma el startAmount', async () => {
        mocks.open.mockResolvedValue({ data: { data: { id: 55 } } });
        await openModal();
        await userEvent.type(screen.getByLabelText('Cantidad de billetes de C$ 500'), '2');
        await userEvent.type(screen.getByLabelText('Cantidad de billetes de C$ 100'), '3');
        await userEvent.type(screen.getByLabelText('Cantidad de monedas de C$ 0.50'), '3');
        expect(screen.getByTestId('opening-total')).toHaveTextContent('C$ 1301.50');
        const submit = screen.getByRole('button', { name: 'Abrir Turno' });
        expect(submit).toBeEnabled();
        await userEvent.click(submit);
        await waitFor(() => expect(mocks.open).toHaveBeenCalledTimes(1));
        const body = mocks.open.mock.calls[0][0];
        expect(body.cashRegisterId).toBe(3);
        expect(body.startAmount).toBe(1301.5);
        expect(body.openingCount).toEqual({
            bills: [{ denomination: 500, count: 2 }, { denomination: 100, count: 3 }],
            coins: [{ denomination: 0.5, count: 3 }],
        });
        const sum = [...body.openingCount.bills, ...body.openingCount.coins].reduce((s: number, r: { denomination: number; count: number }) => s + r.denomination * r.count, 0);
        expect(sum).toBe(body.startAmount);
        await waitFor(() => expect(mocks.navigate).toHaveBeenCalledWith('/cash-shifts/55'));
    });

    it.each([
        ['CASH_COUNT_MISMATCH', 'El fondo inicial (10) no coincide con el total del billetaje (20)'],
        ['CASH_INVALID_BREAKDOWN', 'Cuenta el fondo inicial: denominación inválida'],
    ])('muestra el mensaje en español de %s', async (code, message) => {
        mocks.open.mockRejectedValue({ response: { data: { code, message } } });
        await openModal();
        await userEvent.type(screen.getByLabelText('Cantidad de billetes de C$ 10'), '1');
        await userEvent.click(screen.getByRole('button', { name: 'Abrir Turno' }));
        await waitFor(() => expect(mocks.error).toHaveBeenCalledWith(message));
        expect(mocks.navigate).not.toHaveBeenCalled();
    });

    it('Enter en una cantidad no abre el turno y pasa al siguiente campo', async () => {
        await openModal();
        const first = screen.getByLabelText('Cantidad de billetes de C$ 1,000');
        await userEvent.type(first, '5{Enter}');
        expect(mocks.open).not.toHaveBeenCalled();
        expect(screen.getByLabelText('Cantidad de billetes de C$ 500')).toHaveFocus();
        expect(screen.getByTestId('opening-total')).toHaveTextContent('C$ 5000.00');
    });

    it('doble clic en Abrir Turno envía una sola petición y muestra Abriendo…', async () => {
        let resolve!: (v: unknown) => void;
        mocks.open.mockReturnValue(new Promise((r) => { resolve = r; }));
        await openModal();
        await userEvent.type(screen.getByLabelText('Cantidad de billetes de C$ 10'), '1');
        const submit = screen.getByRole('button', { name: 'Abrir Turno' });
        await userEvent.dblClick(submit);
        expect(mocks.open).toHaveBeenCalledTimes(1);
        expect(screen.getByRole('button', { name: 'Abriendo…' })).toBeDisabled();
        resolve({ data: { data: { id: 7 } } });
        await waitFor(() => expect(mocks.navigate).toHaveBeenCalledWith('/cash-shifts/7'));
    });

    it('topa cada cantidad en 9999', async () => {
        await openModal();
        await userEvent.type(screen.getByLabelText('Cantidad de billetes de C$ 10'), '123456');
        expect(screen.getByLabelText('Cantidad de billetes de C$ 10')).toHaveValue(9999);
    });
});
