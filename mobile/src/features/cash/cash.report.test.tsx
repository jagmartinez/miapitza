import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import type { PrintOut } from '../print/printOut';
import { PrinterUnavailable } from '../print/printOut';
import { PrinterError } from '@web/printing/transport';
import { OPENING_COUNT, reportOf } from '../print/reportFixture';
import { CloseReportScreen } from './CloseReportScreen';
import { ShiftHistoryScreen } from './ShiftHistoryScreen';
import { CashHome } from './CashHome';
import { cashSession, makeCash } from './testkit';

afterEach(cleanup);

function printer(over: Partial<PrintOut> = {}): PrintOut & { [K in keyof PrintOut]: ReturnType<typeof vi.fn> } {
    return { print: vi.fn().mockRejectedValue(new PrinterUnavailable()), shareText: vi.fn().mockResolvedValue(undefined), sharePdf: vi.fn(), ...over } as never;
}

function setup(over: { role?: 'CAJERO' | 'ADMIN'; printer?: ReturnType<typeof printer>; report?: ReturnType<typeof reportOf> } = {}) {
    const api = makeCash({ report: vi.fn().mockResolvedValue(over.report ?? reportOf()) });
    const out = over.printer ?? printer();
    const onDone = vi.fn();
    render(<CloseReportScreen api={api} session={cashSession(over.role ?? 'CAJERO')} shiftId={42} onDone={onDone} printer={out} />);
    return { api, out, onDone };
}

describe('CloseReportScreen opening count', () => {
    it('shows Fondo inicial · billetaje with value x count, subtotals and total when present', async () => {
        setup({ report: reportOf({ openingCount: OPENING_COUNT }) });
        const sec = await screen.findByRole('region', { name: 'Fondo inicial · billetaje' });
        expect(sec).toHaveTextContent('C$ 500 × 1');
        expect(sec).toHaveTextContent('C$ 100 × 3');
        expect(sec).toHaveTextContent('C$ 0.5 × 1');
        expect(sec).toHaveTextContent('C$ 300');
        expect(sec).toHaveTextContent('C$ 810.50');
    });
    it('is absent when the report has no opening count (null or missing)', async () => {
        setup({ report: reportOf({ openingCount: null }) });
        await screen.findByRole('region', { name: 'Arqueo' });
        expect(screen.queryByRole('region', { name: 'Fondo inicial · billetaje' })).toBeNull();
        cleanup();
        setup();
        await screen.findByRole('region', { name: 'Arqueo' });
        expect(screen.queryByRole('region', { name: 'Fondo inicial · billetaje' })).toBeNull();
    });
});

describe('CloseReportScreen', () => {
    it('report hides nothing after close', async () => {
        const { api } = setup({ role: 'CAJERO' });
        const key = await screen.findByRole('group', { name: 'Cifras clave' });
        expect(api.report).toHaveBeenCalledWith(42);
        const card = (title: string) => within(key).getByText(title).closest('[data-card]') as HTMLElement;
        expect(card('Ventas')).toHaveTextContent('C$ 2,000');
        expect(card('Debe haber')).toHaveTextContent('C$ 2,420.50');
        expect(card('Contado')).toHaveTextContent('C$ 2,425.50');
        expect(card('Diferencia')).toHaveTextContent('+C$ 5');
        expect(screen.getByTestId('result-tag')).toHaveTextContent('Sobrante C$ 5');
        // three cards + the closing note, for the cashier too
        expect(api.summary).not.toHaveBeenCalled(); // everything comes with the report
        const sales = screen.getByRole('region', { name: 'Ventas por método' });
        expect(sales).toHaveTextContent('C$ 600');
        expect(sales).toHaveTextContent('Descuentos');
        expect(sales).toHaveTextContent('C$ 12.25');
        expect(sales).toHaveTextContent('Propinas');
        expect(sales).toHaveTextContent('C$ 8.50');
        expect(screen.getByRole('region', { name: 'Efectivo' })).toHaveTextContent('Debe haber');
        expect(screen.getByRole('region', { name: 'Arqueo' })).toHaveTextContent('Nota: Sobro un billete de 5 en la caja.');
        expect(screen.queryByText(/ciega/i)).toBeNull();
        fireEvent.click(screen.getByRole('button', { name: 'Denominaciones' }));
        expect(screen.getByRole('list', { name: 'Dólares contados' })).toHaveTextContent('US$ 20 × 2');
    });

    it('a close without denomination breakdown shows the counted total only, never a dollar split', async () => {
        const base = reportOf();
        setup({ report: { ...base, counts: { bills: [], coins: [], usdBills: [] } } });
        const arqueo = await screen.findByRole('region', { name: 'Arqueo' });
        expect(arqueo).toHaveTextContent('Sin desglose de denominaciones');
        expect(arqueo).toHaveTextContent('Contado');
        expect(arqueo).not.toHaveTextContent('Dólares');
        expect(arqueo).not.toHaveTextContent('Córdobas');
    });

    it('shows Faltante and Cuadrado tags', async () => {
        setup({ report: reportOf({ amounts: { actualEndAmount: 2415.5, difference: -5 } }) });
        expect(await screen.findByTestId('result-tag')).toHaveTextContent('Faltante C$ 5');
        cleanup();
        setup({ report: reportOf({ amounts: { actualEndAmount: 2420.5, difference: 0 } }) });
        await waitFor(() => expect(screen.getByTestId('result-tag')).toHaveTextContent('Cuadrado'));
    });

    it('Imprimir ticket falls back to the share sheet and a double tap shares once', async () => {
        let release: () => void = () => undefined;
        const out = printer({ print: vi.fn(() => new Promise<void>((_, reject) => (release = () => reject(new PrinterUnavailable())))) as never });
        setup({ printer: out });
        const button = await screen.findByRole('button', { name: 'Imprimir ticket' });
        fireEvent.click(button);
        fireEvent.click(button);
        expect(button).toBeDisabled();
        expect(screen.getByRole('button', { name: 'Enviar' })).toBeDisabled();
        release();
        await waitFor(() => expect(out.shareText).toHaveBeenCalledTimes(1));
        expect(out.print).toHaveBeenCalledTimes(1);
        const text = out.shareText.mock.calls[0][0] as string;
        expect(text).toContain('CIERRE DE CAJA');
        expect(text).toContain('SOBRANTE C$ 5.00');
        expect(text.trimEnd().split('\n').pop()).toMatch(/^Impreso \d\d\/\d\d\/\d{4} \d\d:\d\d · Carla Cajera$/);
        expect(await screen.findByRole('status')).toHaveTextContent('No hay impresora');
        await waitFor(() => expect(screen.getByRole('button', { name: 'Imprimir ticket' })).toBeEnabled());
    });

    it('Imprimir ticket prints over Bluetooth and, if the printer fails, opens the share sheet saying why', async () => {
        const ok = printer({ print: vi.fn().mockResolvedValue(undefined) as never });
        setup({ printer: ok });
        fireEvent.click(await screen.findByRole('button', { name: 'Imprimir ticket' }));
        await waitFor(() => expect(ok.print).toHaveBeenCalledTimes(1));
        expect(ok.print.mock.calls[0][0]).toContain('CIERRE DE CAJA');
        expect(ok.shareText).not.toHaveBeenCalled();
        cleanup();
        const bad = printer({ print: vi.fn().mockRejectedValue(new PrinterError('unavailable')) as never });
        setup({ printer: bad });
        fireEvent.click(await screen.findByRole('button', { name: 'Imprimir ticket' }));
        await waitFor(() => expect(bad.shareText).toHaveBeenCalledTimes(1));
        expect(await screen.findByRole('status')).toHaveTextContent('Impresora apagada o fuera de alcance');
    });

    it('Enviar shares the ticket text and a print failure shows a message', async () => {
        const out = printer({ print: vi.fn().mockRejectedValue(new Error('Bluetooth caído')) as never });
        setup({ printer: out });
        fireEvent.click(await screen.findByRole('button', { name: 'Enviar' }));
        await waitFor(() => expect(out.shareText).toHaveBeenCalledTimes(1));
        await waitFor(() => expect(screen.getByRole('button', { name: 'Imprimir ticket' })).toBeEnabled());
        fireEvent.click(screen.getByRole('button', { name: 'Imprimir ticket' }));
        expect(await screen.findByRole('alert')).toHaveTextContent('Bluetooth caído');
    });

    it('Listo goes back and a load failure offers retry', async () => {
        const api = makeCash({ report: vi.fn().mockRejectedValueOnce(new Error('Sin red')).mockResolvedValue(reportOf()) });
        const onDone = vi.fn();
        render(<CloseReportScreen api={api} session={cashSession()} shiftId={42} onDone={onDone} printer={printer()} />);
        expect(await screen.findByRole('alert')).toHaveTextContent('Sin red');
        fireEvent.click(screen.getByRole('button', { name: 'Reintentar' }));
        await screen.findByRole('group', { name: 'Cifras clave' });
        fireEvent.click(screen.getByRole('button', { name: 'Listo' }));
        expect(onDone).toHaveBeenCalled();
    });
});

describe('ShiftHistoryScreen', () => {
    const closed = (id: number, end: string) => ({ id, cashRegisterId: 1, userId: 5, startDate: '2026-11-19T14:00:00.000Z', endDate: end, startAmount: 500, endAmount: 1710, cashRegister: { id: 1, name: 'Caja 1' }, user: { id: 5, name: 'Carla Cajera' } });

    it('lists closed shifts and opens the report of the one tapped', async () => {
        const open = { ...closed(50, '2026-11-20T10:00:00.000Z'), endDate: null };
        // Server order (newest first); an open shift that slipped in is still not history.
        const api = makeCash({ historyPage: vi.fn().mockResolvedValue({ items: [closed(41, '2026-11-20T22:00:00.000Z'), open, closed(40, '2026-11-19T22:00:00.000Z')], total: 3 }) });
        const onOpen = vi.fn();
        render(<ShiftHistoryScreen api={api} onOpen={onOpen} onBack={vi.fn()} now={() => new Date(2026, 10, 21)} tzOffset={360} />);
        const list = await screen.findByRole('list', { name: 'Turnos cerrados' });
        const rows = within(list).getAllByRole('button');
        expect(rows).toHaveLength(2); // the open shift is not history
        expect(rows[0]).toHaveTextContent('Turno #41'); // newest first
        expect(api.historyPage).toHaveBeenCalledWith({ from: '2026-10-22T06:00:00.000Z', to: '2026-11-22T05:59:59.999Z' }, 1, 25);
        fireEvent.click(rows[1]);
        expect(onOpen).toHaveBeenCalledWith(40);
        fireEvent.click(screen.getByRole('button', { name: '7 días' }));
        await waitFor(() => expect(api.historyPage).toHaveBeenLastCalledWith({ from: '2026-11-14T06:00:00.000Z', to: '2026-11-22T05:59:59.999Z' }, 1, 25));
    });

    it('loads older shifts with Cargar más and ignores a page of a period no longer shown', async () => {
        const page1 = Array.from({ length: 25 }, (_, i) => closed(100 - i, '2026-11-20T22:00:00.000Z'));
        let late!: (v: unknown) => void;
        const historyPage = vi
            .fn()
            .mockResolvedValueOnce({ items: page1, total: 27 })
            .mockResolvedValueOnce({ items: [closed(75, '2026-11-10T22:00:00.000Z'), closed(74, '2026-11-09T22:00:00.000Z')], total: 27 })
            .mockResolvedValueOnce({ items: page1, total: 30 })
            .mockReturnValueOnce(new Promise((r) => (late = r)))
            .mockResolvedValue({ items: [closed(1, '2026-11-14T22:00:00.000Z')], total: 1 });
        const api = makeCash({ historyPage });
        render(<ShiftHistoryScreen api={api} onOpen={vi.fn()} onBack={vi.fn()} now={() => new Date(2026, 10, 21)} tzOffset={360} />);
        const list = await screen.findByRole('list', { name: 'Turnos cerrados' });
        expect(within(list).getAllByRole('button')).toHaveLength(25);
        fireEvent.click(screen.getByRole('button', { name: /Cargar más/ }));
        await waitFor(() => expect(within(screen.getByRole('list', { name: 'Turnos cerrados' })).getAllByRole('button')).toHaveLength(27));
        expect(historyPage.mock.calls[1].slice(1)).toEqual([2, 25]);
        expect(screen.getByText('No hay más turnos · 27 en total')).toBeInTheDocument();
        // 90 días: page 1 again; its "Cargar más" is still pending when the period changes once more.
        fireEvent.click(screen.getByRole('button', { name: '90 días' }));
        await waitFor(() => expect(screen.getByRole('button', { name: /Cargar más/ })).toBeInTheDocument());
        fireEvent.click(screen.getByRole('button', { name: /Cargar más/ }));
        fireEvent.click(screen.getByRole('button', { name: '7 días' }));
        await waitFor(() => expect(within(screen.getByRole('list', { name: 'Turnos cerrados' })).getAllByRole('button')).toHaveLength(1));
        late({ items: [closed(500, '2026-11-01T22:00:00.000Z')], total: 30 });
        await new Promise((r) => setTimeout(r, 0));
        expect(screen.queryByText(/Turno #500/)).toBeNull();
        expect(within(screen.getByRole('list', { name: 'Turnos cerrados' })).getAllByRole('button')).toHaveLength(1);
    });

    it('is reachable from the caja', async () => {
        const api = makeCash({ history: vi.fn().mockResolvedValue([]) });
        const onHistory = vi.fn();
        render(<CashHome session={cashSession()} api={api} onBack={vi.fn()} onCount={vi.fn()} onHistory={onHistory} />);
        fireEvent.click(await screen.findByRole('button', { name: 'Historial de turnos' }));
        expect(onHistory).toHaveBeenCalled();
    });
});
