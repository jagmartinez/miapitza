import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { CashError } from '../../data/cashApi';
import type { ClosePreview } from '../../data/cashTypes';
import { CountCloseScreen } from './CountCloseScreen';
import { cashSession, makeCash, summaryOf } from './testkit';

afterEach(() => {
    cleanup();
    sessionStorage.clear();
    localStorage.clear();
});

const preview = (over: Partial<ClosePreview> = {}): ClosePreview => ({
    countedAmount: 200,
    countedBreakdown: { bills: 200, coins: 0, usdBills: 0, usdInCordobas: 0, exchangeRate: 36.5 },
    notes: '',
    status: 'CUADRADO',
    withinTolerance: true,
    requiresNote: false,
    exceedsTolerance: false,
    tolerance: 1,
    ...over,
});
const summaryFor = (ownerId: number, startDate: string) => {
    const base = summaryOf();
    return { ...base, shift: { ...base.shift, userId: ownerId, startDate, user: { id: ownerId, name: 'Luis Gomez' } } };
};
const TODAY = new Date().toISOString();
const YESTERDAY = new Date(Date.now() - 36 * 3600 * 1000).toISOString();

function setup(opts: { role?: 'CAJERO' | 'ADMIN'; owner?: number; start?: string; previewOver?: Partial<ClosePreview>; close?: ReturnType<typeof vi.fn> }) {
    const api = makeCash({
        summary: vi.fn().mockResolvedValue(summaryFor(opts.owner ?? 9, opts.start ?? TODAY)),
        previewClose: vi.fn().mockResolvedValue(preview(opts.previewOver)),
        close: opts.close ?? vi.fn().mockResolvedValue({ alreadyClosed: false, shift: {} }),
    });
    const onBack = vi.fn();
    render(<CountCloseScreen api={api} session={cashSession(opts.role ?? 'CAJERO')} shiftId={42} mode="close" onBack={onBack} onClosed={vi.fn()} />);
    return { api, onBack };
}
const dialog = () => screen.queryByRole('alertdialog', { name: 'Cerrar turno de otra persona' });
const count = async () => {
    await waitFor(() => expect(screen.getByLabelText('Tipo de cambio')).toHaveValue('36.5'));
    fireEvent.click(screen.getByRole('button', { name: 'Billete C$ 100' }));
    fireEvent.click(screen.getByRole('button', { name: '2' }));
    fireEvent.click(screen.getByRole('button', { name: 'Validar' }));
    await screen.findByTestId('count-result');
};

describe('closing a colleague\'s shift of today', () => {
    it('asks first, with the owner name, and Cancelar leaves', async () => {
        const { onBack } = setup({});
        const d = await screen.findByRole('alertdialog', { name: 'Cerrar turno de otra persona' });
        expect(d).toHaveTextContent('Este turno es de hoy y está en uso por Luis Gomez. Si lo cierras, nadie podrá cobrar en esa caja hasta que se abra otro. ¿Cerrarlo?');
        fireEvent.click(screen.getByRole('button', { name: 'Cancelar' }));
        expect(onBack).toHaveBeenCalled();
    });

    it('Sí, cerrarlo continues; the reason is required and goes in notes', async () => {
        const { api } = setup({ previewOver: { closeReasonRequired: true } });
        fireEvent.click(await screen.findByRole('button', { name: 'Sí, cerrarlo' }));
        expect(dialog()).toBeNull();
        await count();
        const close = screen.getByRole('button', { name: 'Cerrar turno' });
        expect(close).toBeDisabled();
        expect(screen.getByTestId('reason-missing')).toBeInTheDocument();
        fireEvent.change(screen.getByLabelText('Motivo del cierre'), { target: { value: 'Se fue sin cerrar' } });
        expect(close).toBeEnabled();
        fireEvent.click(close);
        await waitFor(() => expect(api.close).toHaveBeenCalledTimes(1));
        expect(api.close.mock.calls[0][1].notes).toBe('Se fue sin cerrar');
    });

    it('the server saying no reason needed wins over the client guess', async () => {
        setup({ previewOver: { closeReasonRequired: false } });
        fireEvent.click(await screen.findByRole('button', { name: 'Sí, cerrarlo' }));
        await count();
        expect(screen.getByRole('button', { name: 'Cerrar turno' })).toBeEnabled();
        expect(screen.queryByTestId('reason-missing')).toBeNull();
    });

    it.each([
        ['previous-day shift', { start: YESTERDAY }],
        ['owner', { owner: 5 }],
        ['admin', { role: 'ADMIN' as const }],
    ])('%s: no confirmation and no required reason', async (_n, o) => {
        setup(o);
        await screen.findByLabelText('Tipo de cambio');
        await waitFor(() => expect(screen.getByLabelText('Tipo de cambio')).toHaveValue('36.5'));
        expect(dialog()).toBeNull();
        await count();
        expect(screen.getByRole('button', { name: 'Cerrar turno' })).toBeEnabled();
        expect(screen.queryByTestId('reason-missing')).toBeNull();
    });

    it('maps CASH_CLOSE_REASON_REQUIRED to the server message', async () => {
        const msg = 'Este turno es de hoy y es de otra persona: escribe el motivo del cierre.';
        const close = vi.fn().mockRejectedValue(new CashError('CASH_CLOSE_REASON_REQUIRED', msg));
        setup({ owner: 5, close });
        await count();
        fireEvent.click(screen.getByRole('button', { name: 'Cerrar turno' }));
        expect(await screen.findByRole('alert')).toHaveTextContent(msg);
    });
});
