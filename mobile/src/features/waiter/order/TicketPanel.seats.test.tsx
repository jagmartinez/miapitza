import { cleanup, render, screen } from '@testing-library/react';
import { FullTicketScreen } from './FullTicketScreen';
import { groupBySeat, queuedRows } from './TicketPanel';
import type { ListRow } from './TicketList';
import type { QueuedLine } from '../../../data/offlineQueue';

const queuedLine = (over: Partial<QueuedLine> = {}): QueuedLine => ({ id: 1, menuItemId: 4, quantity: 1, notes: '', name: 'Cola', unitPrice: 30, modifierNames: [], status: 'pending', lastError: null, seat: null, ...over });
const renderRows = (rows: ListRow[]) => render(<>{rows.map((r) => <div key={r.key}>{r.node}</div>)}</>);
const row = (key: string): ListRow => ({ key, height: 56, node: <p>{key}</p> });
const headings = () => screen.getAllByRole('heading', { level: 4 }).map((h) => h.textContent);

const fullProps = {
    title: 'Mesa 2',
    drafts: [],
    canEdit: true,
    canDeliver: true,
    busy: false,
    sendCount: 0,
    sending: false,
    error: null,
    actions: { canPay: false, canSplit: false, canDiscount: false },
    onDeliver: vi.fn(),
    onSend: vi.fn(),
    onBack: vi.fn(),
};
const line = (id: number, name: string, over: Record<string, unknown> = {}) => ({ id, menuItemId: id, name, quantity: 1, unitPrice: 50, subtotal: 50, notes: '', modifiers: [], state: 'preparing' as const, finishedAt: null, sentAt: null, ...over });

afterEach(() => cleanup());

describe('líneas en cola con silla', () => {
    it('el panel muestra la silla de una línea en cola', () => {
        renderRows(queuedRows([queuedLine({ seat: 2, notes: 'sin hielo' })]));
        expect(screen.getByTestId('queued-1')).toHaveTextContent('Silla 2 · sin hielo');
    });

    it('una línea en cola sin silla no lleva etiqueta', () => {
        renderRows(queuedRows([queuedLine({ notes: 'sin hielo' })]));
        expect(screen.getByTestId('queued-1')).not.toHaveTextContent('Silla');
    });

    it('el ticket completo muestra la silla de una línea en cola', () => {
        render(<FullTicketScreen {...fullProps} serverLines={[]} queued={[queuedLine({ seat: 2 })]} />);
        expect(screen.getByText('Silla 2')).toHaveClass('row-seat');
    });
});

describe('groupBySeat con mesas unidas', () => {
    const numbers = new Map([[7, '7']]);

    it('separa la Silla 1 de esta mesa de la Silla 1 de la mesa unida', () => {
        const rows = groupBySeat(
            [
                { seat: 1, originTableId: 7, row: row('b') },
                { seat: 2, row: row('d') },
                { seat: 1, row: row('a') },
                { seat: null, originTableId: 7, row: row('c') },
                { seat: 2, originTableId: 5, row: row('e') },
            ],
            { tableId: 2, tableNumbers: numbers },
        );
        renderRows(rows);
        expect(headings()).toEqual(['Mesa', 'Silla 1', 'Silla 2', 'Otra mesa · Silla 2', '7 · Silla 1']);
        expect(rows.map((r) => r.key).filter((k) => !k.startsWith('h-'))).toEqual(['c', 'a', 'd', 'e', 'b']);
        expect(new Set(rows.map((r) => r.key)).size).toBe(rows.length);
    });

    it('sin número de la otra mesa dice "Otra mesa"', () => {
        // the order's table is given: without it nothing is foreign (next test)
        renderRows(groupBySeat([{ seat: 1, row: row('a') }, { seat: 1, originTableId: 7, row: row('b') }], { tableId: 2 }));
        expect(headings()).toEqual(['Silla 1', 'Otra mesa · Silla 1']);
    });

    it('sin saber la mesa de la orden ninguna línea es de otra mesa', () => {
        renderRows(groupBySeat([{ seat: 1, row: row('a') }, { seat: 1, originTableId: 7, row: row('b') }]));
        expect(headings()).toEqual(['Silla 1']);
    });

    it('las líneas con origen igual a la mesa de la orden son de esta mesa', () => {
        renderRows(groupBySeat([{ seat: 1, originTableId: 2, row: row('a') }, { seat: 1, originTableId: 7, row: row('b') }], { tableId: 2 }));
        expect(headings()).toEqual(['Silla 1', 'Otra mesa · Silla 1']);
    });

    // Was "un traslado ... no lleva prefijo": a full transfer stamps no origin, so lines with another origin always
    // carry their table (web rule), even when all of them come from the same one.
    it('aunque todas las sillas vengan de la misma otra mesa, llevan su mesa', () => {
        const rows = groupBySeat(
            [
                { seat: 2, originTableId: 7, row: row('a') },
                { seat: 1, originTableId: 7, row: row('b') },
                { seat: null, originTableId: 7, row: row('c') },
            ],
            { tableId: 2, tableNumbers: numbers },
        );
        renderRows(rows);
        expect(headings()).toEqual(['Mesa', '7 · Silla 1', '7 · Silla 2']);
        expect(rows.map((r) => r.key)).toEqual(['h-seat-mesa', 'c', 'h-seat-t7-1', 'b', 'h-seat-t7-2', 'a']);
    });
});

describe('ticket completo con mesas unidas', () => {
    const sentAt = new Date(Date.now() - 60_000).toISOString();
    const seats = { count: 3, editable: false, onServerSeat: vi.fn() };
    const seatTables = { tableId: 2, tableNumbers: new Map([[7, '7']]) };

    it('la silla de una línea de otra mesa lleva el número de su mesa', () => {
        render(<FullTicketScreen {...fullProps} seats={seats} seatTables={seatTables} serverLines={[line(1, 'Pizza', { sentAt, seat: 1 }), line(2, 'Cola', { sentAt, seat: 1, originTableId: 7 })]} />);
        expect(screen.getAllByText(/Silla 1$/).map((e) => e.textContent)).toEqual(['Silla 1', '7 · Silla 1']);
    });

    // Was "en un traslado la silla va sin prefijo": same rule as the panel, a foreign line always carries its table.
    it('aunque todas las sillas vengan de la misma otra mesa, llevan su mesa', () => {
        render(<FullTicketScreen {...fullProps} seats={seats} seatTables={seatTables} serverLines={[line(1, 'Pizza', { sentAt, seat: 1, originTableId: 7 }), line(2, 'Cola', { sentAt, seat: 2, originTableId: 7 })]} />);
        expect(screen.getAllByText(/Silla \d$/).map((e) => e.textContent)).toEqual(['7 · Silla 1', '7 · Silla 2']);
    });

    it('sin sillas activas (plano sin cargar) las líneas de esta mesa no dicen "Otra mesa"', () => {
        render(<FullTicketScreen {...fullProps} seatTables={{ tableId: 2 }} serverLines={[line(1, 'Pizza', { sentAt, seat: 1, originTableId: 2 }), line(2, 'Cola', { sentAt, seat: 1, originTableId: 7 })]} />);
        expect(screen.getAllByText(/Silla 1$/).map((e) => e.textContent)).toEqual(['Silla 1', 'Otra mesa · Silla 1']);
    });
});
