import { fireEvent, render, screen } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';
import { KitchenCard } from './KitchenCard';
import type { KitchenBatch } from './kitchenTypes';

const NOW = new Date('2026-11-21T10:10:00.000Z').getTime();
const mk = (over: Partial<KitchenBatch> = {}): KitchenBatch => ({
    id: 5,
    kitchenBatchId: 2,
    status: 'SENT_TO_KITCHEN',
    table: { number: 4 },
    user: { id: 1, name: 'Ana' },
    orderType: 'DINE_IN',
    createdAt: '2026-11-21T09:00:00.000Z',
    items: [{ id: 1, quantity: 2, sentAt: '2026-11-21T10:05:00.000Z', menuItem: { name: 'Pizza' }, modifiers: [{ name: 'Extra queso' }], notes: 'sin cebolla' }],
    ...over,
});
const config = { warningMinutes: 5, urgentMinutes: 10 };
const base = { config, now: NOW, canManage: true, starting: false, onStart: vi.fn(), onReady: vi.fn() };

describe('KitchenCard', () => {
    it('shows table, waiter, minutes, lines, notes', () => {
        render(<KitchenCard batch={mk({ kitchenBatchSequence: 2 })} {...base} />);
        expect(screen.getByText('M4')).toBeInTheDocument();
        expect(screen.getByText('Ana')).toBeInTheDocument();
        expect(screen.getByText('5 min')).toBeInTheDocument();
        expect(screen.getByText('2 × Pizza')).toBeInTheDocument();
        expect(screen.getByText('Extra queso')).toBeInTheDocument();
        expect(screen.getByText('sin cebolla')).toBeInTheDocument();
        expect(screen.getByText('Tanda 2')).toBeInTheDocument();
    });

    it('cuentas por silla: la silla de cada línea; la de otra mesa unida lo dice', () => {
        render(
            <KitchenCard
                batch={mk({ tableId: 4, items: [
                    { id: 1, quantity: 1, sentAt: '2026-11-21T10:05:00.000Z', menuItem: { name: 'Pizza' }, seat: 2 },
                    { id: 2, quantity: 1, sentAt: '2026-11-21T10:05:00.000Z', menuItem: { name: 'Cola' }, seat: 1, originTableId: 9 },
                    { id: 3, quantity: 1, sentAt: '2026-11-21T10:05:00.000Z', menuItem: { name: 'Pan' }, seat: null },
                ] })}
                {...base}
            />,
        );
        expect(screen.getByText('Silla 2')).toBeInTheDocument();
        expect(screen.getByText('Otra mesa · Silla 1')).toBeInTheDocument();
        expect(screen.getAllByText(/Silla/)).toHaveLength(2);
    });

    // Replaces the "transfer" test: a full transfer stamps no origin, so a line with another origin is always foreign
    // (same rule as the web and the printed ticket), even when every line of the card comes from that table.
    it('cuentas por silla: aunque todas las líneas vengan de la misma otra mesa, lo dice', () => {
        render(
            <KitchenCard
                batch={mk({ tableId: 4, items: [
                    { id: 1, quantity: 1, sentAt: '2026-11-21T10:05:00.000Z', menuItem: { name: 'Pizza' }, seat: 2, originTableId: 9 },
                    { id: 2, quantity: 1, sentAt: '2026-11-21T10:05:00.000Z', menuItem: { name: 'Cola' }, seat: 1, originTableId: 9 },
                ] })}
                {...base}
            />,
        );
        expect(screen.getByText('Otra mesa · Silla 2')).toBeInTheDocument();
        expect(screen.getByText('Otra mesa · Silla 1')).toBeInTheDocument();
    });

    it('cuentas por silla: el número de la mesa de origen viene en la línea y distingue dos mesas unidas', () => {
        const joined = mk({ tableId: 4, items: [
            { id: 1, quantity: 1, sentAt: '2026-11-21T10:05:00.000Z', menuItem: { name: 'Pizza' }, seat: 1, originTableId: 7, originTableNumber: '7' },
            { id: 2, quantity: 1, sentAt: '2026-11-21T10:05:00.000Z', menuItem: { name: 'Cola' }, seat: 1, originTableId: 9, originTableNumber: '9' },
            { id: 3, quantity: 1, sentAt: '2026-11-21T10:05:00.000Z', menuItem: { name: 'Pan' }, seat: 1, originTableId: 4, originTableNumber: '4' },
            { id: 4, quantity: 1, sentAt: '2026-11-21T10:05:00.000Z', menuItem: { name: 'Flan' }, seat: 2, originTableId: 12, originTableNumber: null },
            { id: 5, quantity: 1, sentAt: '2026-11-21T10:05:00.000Z', menuItem: { name: 'Sopa' }, seat: 3, originTableId: 13, originTableNumber: '' },
            { id: 6, quantity: 1, sentAt: '2026-11-21T10:05:00.000Z', menuItem: { name: 'Agua' }, seat: null, originTableId: 7, originTableNumber: '7' },
        ] });
        render(<KitchenCard batch={joined} {...base} />);
        expect(screen.getByText('7 · Silla 1')).toBeInTheDocument();
        expect(screen.getByText('9 · Silla 1')).toBeInTheDocument();
        // The card's own table needs no prefix; a table whose number the server does not know keeps the fallback.
        expect(screen.getByText('Silla 1')).toBeInTheDocument();
        expect(screen.getByText('Otra mesa · Silla 2')).toBeInTheDocument();
        expect(screen.getByText('Otra mesa · Silla 3')).toBeInTheDocument();
        // A line of the table (no seat) gets no seat label, whatever its origin.
        expect(screen.getAllByText(/Silla/)).toHaveLength(5);
    });

    it('warning/urgent classes from thresholds', () => {
        const { rerender } = render(<KitchenCard batch={mk()} {...base} />);
        expect(screen.getByTestId('kitchen-card')).toHaveClass('time-warning');
        rerender(<KitchenCard batch={mk()} {...base} now={NOW + 6 * 60_000} />);
        expect(screen.getByTestId('kitchen-card')).toHaveClass('time-urgent');
        rerender(<KitchenCard batch={mk()} {...base} now={NOW - 4 * 60_000} />);
        expect(screen.getByTestId('kitchen-card')).toHaveClass('time-normal');
    });

    it('Iniciar for PENDING, Listo for IN_PREPARATION and READY', () => {
        const { rerender } = render(<KitchenCard batch={mk()} {...base} />);
        fireEvent.click(screen.getByRole('button', { name: 'Iniciar' }));
        expect(base.onStart).toHaveBeenCalledTimes(1);
        rerender(<KitchenCard batch={mk({ status: 'IN_PREPARATION' })} {...base} />);
        fireEvent.click(screen.getByRole('button', { name: 'Listo' }));
        expect(base.onReady).toHaveBeenCalledTimes(1);
        rerender(<KitchenCard batch={mk({ status: 'READY' })} {...base} />);
        expect(screen.getByRole('button', { name: 'Listo' })).toBeEnabled();
        expect(screen.getByTestId('kitchen-card')).toHaveClass('is-ready');
    });

    it('shows Iniciando… while starting', () => {
        render(<KitchenCard batch={mk()} {...base} starting />);
        expect(screen.getByRole('button', { name: 'Iniciando…' })).toBeDisabled();
    });

    it('disabled with reason without kds.manage', () => {
        render(<KitchenCard batch={mk()} {...base} canManage={false} />);
        expect(screen.getByRole('button', { name: 'Iniciar' })).toBeDisabled();
        expect(screen.getByText('Sin permiso para marcar')).toBeInTheDocument();
    });

    it('shows a "Más abajo" cue when the lines overflow the card, and hides it once scrolled to the end', () => {
        const sh = vi.spyOn(HTMLElement.prototype, 'scrollHeight', 'get').mockReturnValue(600);
        const ch = vi.spyOn(HTMLElement.prototype, 'clientHeight', 'get').mockReturnValue(300);
        try {
            render(<KitchenCard batch={mk()} {...base} />);
            expect(screen.getByTestId('kitchen-more')).toBeInTheDocument();
            const lines = document.querySelector('.kitchen-card-lines') as HTMLElement;
            lines.scrollTop = 300;
            fireEvent.scroll(lines);
            expect(screen.queryByTestId('kitchen-more')).toBeNull();
        } finally {
            sh.mockRestore();
            ch.mockRestore();
        }
    });

    it('gives no overflow cue when everything fits', () => {
        render(<KitchenCard batch={mk()} {...base} />);
        expect(screen.queryByTestId('kitchen-more')).toBeNull();
    });

    it('shows a voided line struck through with "Anulado" so the cook notices the withdrawal', () => {
        const items = [
            { id: 1, quantity: 1, menuItem: { name: 'Pizza' } },
            { id: 2, quantity: 0, voidedQuantity: 2, voidedAt: '2026-11-21T10:08:00.000Z', menuItem: { name: 'Taco' } },
        ];
        render(<KitchenCard batch={mk({ items })} {...base} />);
        const taco = screen.getByText(/2 × Taco/);
        expect(taco.closest('li')).toHaveClass('is-void');
        expect(screen.getByText('Anulado')).toBeInTheDocument();
        expect(screen.getByText('1 × Pizza').closest('li')).not.toHaveClass('is-void');
    });

    it('shows Sin imprimir only when printedAt is null, and Reimprimir calls onReprint', () => {
        const onReprint = vi.fn();
        const { rerender } = render(<KitchenCard batch={mk({ printJobId: 4, printedAt: null })} {...base} onReprint={onReprint} />);
        expect(screen.getByText('Sin imprimir')).toBeInTheDocument();
        fireEvent.click(screen.getByRole('button', { name: 'Reimprimir' }));
        expect(onReprint).toHaveBeenCalledTimes(1);
        rerender(<KitchenCard batch={mk({ printJobId: 4, printedAt: '2026-11-21T10:01:00.000Z' })} {...base} onReprint={onReprint} />);
        expect(screen.queryByText('Sin imprimir')).toBeNull();
        expect(screen.getByRole('button', { name: 'Reimprimir' })).toBeInTheDocument();
    });

    it('without a printer (no onReprint) shows neither Sin imprimir nor Reimprimir', () => {
        render(<KitchenCard batch={mk({ printedAt: null })} {...base} />);
        expect(screen.queryByText('Sin imprimir')).toBeNull();
        expect(screen.queryByRole('button', { name: 'Reimprimir' })).toBeNull();
    });
});
