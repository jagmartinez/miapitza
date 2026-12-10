import { useEffect, useMemo, useState } from 'react';
import { TicketList, type ListRow } from './TicketList';
import { IconCheck, IconX } from '../../../ui/Icon';
import { minutesSince, money, sumQuantity, type LineState, type ServerLine } from './orderModel';
import { MoreActionsSheet, TicketActionBar, seatLabelFor, useNoteEditor, type NoteHandlers, type NoteTarget, type SeatTables, type SeatTarget, type TicketActions, type TicketSeats } from './TicketPanel';
import { NoteButton } from './TicketRow';
import { SeatSheet } from './SeatPicker';
import type { QueuedLine } from '../../../data/offlineQueue';
import type { DraftTicketLine } from './useOrderDraft';

type Filter = 'all' | LineState;

const FILTERS: { id: Filter; label: string }[] = [
    { id: 'all', label: 'Todo' },
    { id: 'new', label: 'Nuevo' },
    { id: 'ready', label: 'Listos' },
    { id: 'preparing', label: 'En preparación' },
    { id: 'delivered', label: 'Entregados' },
];

interface FullRow {
    key: string;
    quantity: number;
    name: string;
    sub: string;
    state: LineState;
    price: number;
    sentAt?: string | null;
    finishedAt?: string | null;
    /** Server id; only these can be delivered. */
    itemId?: number;
    batchId?: number | null;
    /** Cuentas por silla: null = the table. */
    seat?: number | null;
    /** Table the line came from (moved or joined); absent = this one. */
    originTableId?: number | null;
    line?: ServerLine;
    /** Unsent line whose note can change from here. */
    note?: NoteTarget;
}

export interface FullTicketProps {
    title: string;
    /** Muted second part of the header ("12 personas · José"). */
    subtitle?: string;
    /** Order total, shown at the right of the header. */
    total?: number;
    drafts: DraftTicketLine[];
    serverLines: ServerLine[];
    /** Lines sent while offline, not on the server yet. */
    queued?: QueuedLine[];
    canEdit: boolean;
    canDeliver: boolean;
    busy: boolean;
    sendCount: number;
    sending: boolean;
    error: string | null;
    /** Informational line (print progress / result); hidden while there is an error. */
    status?: string | null;
    actions: Pick<TicketActions, 'canPay' | 'canSplit' | 'onPay' | 'onSplit' | 'canDiscount' | 'onDiscount' | 'onMore' | 'onPrintComanda' | 'onPrintBill' | 'printing'>;
    onDeliver: (itemIds: number[]) => void;
    onSend: () => void;
    onBack: () => void;
    /** Cuentas por silla on this order: seat of each line, and changing it on server lines. */
    seats?: Pick<TicketSeats, 'count' | 'editable' | 'onServerSeat'>;
    /** The order's table and the numbers of the others, for the seat labels (known even without `seats`). */
    seatTables?: SeatTables;
    /** Notes of the lines not sent yet (each one absent: those lines keep their note). */
    onDraftNote?: NoteHandlers['onDraftNote'];
    onServerNote?: NoteHandlers['onServerNote'];
    onQueuedNote?: NoteHandlers['onQueuedNote'];
}

const CLOCK_TICK_MS = 30_000;

const subOf = (modifiers: string[], notes: string) => [...modifiers, notes].filter(Boolean).join(' · ');

/** Landscape, two panels: filters (with counts) and Dividir/Cobrar on the left; fixed-column list and footer on the right. */
export function FullTicketScreen({ title, subtitle, total, drafts, serverLines, queued = [], canEdit, canDeliver, busy, sendCount, sending, error, status, actions, onDeliver, onSend, onBack, seats, seatTables, onDraftNote, onServerNote, onQueuedNote }: FullTicketProps) {
    const [filter, setFilter] = useState<Filter>('all');
    const [moreOpen, setMoreOpen] = useState(false);
    const [seatFor, setSeatFor] = useState<SeatTarget | null>(null);
    const notes = useNoteEditor({ onDraftNote, onServerNote, onQueuedNote });
    const [now, setNow] = useState(() => Date.now());
    useEffect(() => {
        const id = setInterval(() => setNow(Date.now()), CLOCK_TICK_MS);
        return () => clearInterval(id);
    }, []);

    const all = useMemo<FullRow[]>(
        () => [
            ...drafts.map((l): FullRow => ({
                key: `d:${l.key}`,
                quantity: l.quantity,
                name: l.name,
                sub: subOf(l.modifierNames, l.notes),
                state: 'new',
                price: l.unitPrice * l.quantity,
                seat: l.seat ?? null,
                note: onDraftNote ? { kind: 'draft', key: l.key, initial: l.notes } : undefined,
            })),
            ...queued.map((l): FullRow => ({
                key: `q:${l.id}`,
                quantity: l.quantity,
                name: l.name,
                sub: [subOf(l.modifierNames, l.notes), l.status === 'failed' ? 'No se pudo sincronizar' : 'Pendiente de sincronizar'].filter(Boolean).join(' · '),
                state: 'new',
                price: l.unitPrice * l.quantity,
                seat: l.seat ?? null,
                note: onQueuedNote && l.noteEditable ? { kind: 'queued', id: l.id, initial: l.notes } : undefined,
            })),
            ...serverLines.map((l): FullRow => ({
                key: `s:${l.id}`,
                quantity: l.quantity,
                name: l.name,
                sub: subOf(l.modifiers, l.notes),
                state: l.state,
                price: l.subtotal,
                itemId: l.id,
                batchId: l.kitchenBatchId ?? null,
                sentAt: l.sentAt,
                finishedAt: l.finishedAt,
                seat: l.seat ?? null,
                originTableId: l.originTableId ?? null,
                line: l,
                note: onServerNote && l.state === 'new' ? { kind: 'server', line: l, initial: l.notes } : undefined,
            })),
        ],
        [drafts, serverLines, queued, onDraftNote, onServerNote, onQueuedNote],
    );
    const counts = useMemo(() => {
        const c: Record<Filter, number> = {
            all: sumQuantity(all),
            new: 0,
            preparing: 0,
            ready: 0,
            delivered: 0,
        };
        for (const r of all) c[r.state] += r.quantity;
        return c;
    }, [all]);
    const readyIds = useMemo(() => all.filter((r) => r.state === 'ready' && r.itemId != null).map((r) => r.itemId as number), [all]);
    const readyUnits = counts.ready;

    // Groups: unsent lines first, then each send (Envío N, newest first), like the mockup.
    const rows = useMemo<ListRow[]>(() => {
        const visible = all.filter((r) => filter === 'all' || r.state === filter);
        // One group per kitchen send: its batch id, or (older lines without one) the exact sentAt.
        const groupOf = (r: FullRow) => (r.state === 'new' ? 'new' : r.batchId != null ? `b:${r.batchId}` : r.sentAt ? `t:${r.sentAt}` : 'old');
        const firstSent = new Map<string, string>();
        for (const r of all) {
            const k = groupOf(r);
            if (k === 'new' || k === 'old') continue;
            const prev = firstSent.get(k);
            if (!prev || (r.sentAt as string) < prev) firstSent.set(k, r.sentAt as string);
        }
        const sendKeys = [...firstSent.keys()].sort((a, b) => (firstSent.get(a) as string).localeCompare(firstSent.get(b) as string) || a.localeCompare(b));
        const order = ['new', ...[...sendKeys].reverse(), 'old'];
        const out: ListRow[] = [];
        for (const g of order) {
            const members = visible.filter((r) => groupOf(r) === g);
            if (members.length === 0) continue;
            const idx = sendKeys.indexOf(g);
            const label = g === 'new' ? 'Nuevo · sin enviar' : g === 'old' ? 'Enviado' : `Envío ${idx + 1} · ${new Date(firstSent.get(g) as string).toLocaleTimeString('es-NI', { hour: 'numeric', minute: '2-digit' })}`;
            out.push({
                key: `h:${g}`,
                height: 32,
                node: (
                    // No amount here: the header total is the only total on this screen (a group sum right under it read as a second total).
                    <h3 className="ticket-section">
                        <span>{label}</span>
                    </h3>
                ),
            });
            for (const r of members) {
                const stateText =
                    r.state === 'ready'
                        ? `Listo${r.finishedAt ? ` · ${minutesSince(r.finishedAt, now)} min` : ''}`
                        : r.state === 'preparing'
                          ? `Preparando${r.sentAt ? ` · ${minutesSince(r.sentAt, now)} min` : ''}`
                          : r.state === 'delivered'
                            ? 'Entregado'
                            : 'Sin enviar';
                out.push({
                    key: r.key,
                    height: 56,
                    node: (
                        <div className="frow" data-state={r.state}>
                            <span className="qty-badge">{r.quantity}</span>
                            <span className="row-main">
                                <span className="row-name">{r.name}</span>
                                {(r.sub || r.seat != null) && (
                                    <span className="row-sub">
                                        {r.seat != null && <span className="row-seat">{seatLabelFor(r, seatTables)}</span>}
                                        {r.seat != null && r.sub ? ' · ' : ''}
                                        {r.sub}
                                    </span>
                                )}
                            </span>
                            <span className="frow-state" data-state={r.state}>
                                {stateText}
                            </span>
                            <span className="row-price">{money(r.price)}</span>
                            <span className="frow-action">
                                {canEdit && r.note && <NoteButton hasNote={!!r.note.initial} disabled={busy || sending} onClick={() => notes.open(r.note!)} />}
                                {/* One action per row: a ready line delivers first (the column fits a single button). */}
                                {seats?.editable && r.line && !(canDeliver && r.state === 'ready') && (
                                    <button
                                        type="button"
                                        className="row-link"
                                        aria-label={`Cambiar silla de ${r.name}`}
                                        disabled={busy}
                                        onClick={() => {
                                            const line = r.line as ServerLine;
                                            setSeatFor({ name: r.name, current: r.seat ?? null, apply: (to) => seats.onServerSeat(line, to) });
                                        }}
                                    >
                                        Silla
                                    </button>
                                )}
                                {canDeliver && r.state === 'ready' && r.itemId != null && (
                                    <button type="button" className="ready-deliver deliver-btn" aria-label={`Entregar ${r.name}`} disabled={busy} onClick={() => onDeliver([r.itemId as number])}>
                                        <IconCheck size={18} stroke={1.5} aria-hidden />
                                        Entregar
                                    </button>
                                )}
                            </span>
                        </div>
                    ),
                });
            }
        }
        return out;
    }, [all, filter, canDeliver, canEdit, busy, sending, onDeliver, now, seats, seatTables, notes.open]);

    return (
        <section className="full" aria-label="Ticket completo">
            <header className="full-bar">
                <button type="button" className="pos-back" aria-label="Volver al pedido" onClick={onBack}>
                    <IconX size={22} stroke={1.5} aria-hidden />
                </button>
                <strong className="pos-table">{`Ticket · ${title}`}</strong>
                {subtitle && <span className="muted pos-meta">{subtitle}</span>}
                <span className="grow" />
                {total != null && <strong className="full-total">{money(total)}</strong>}
            </header>
            <div className="full-body">
                <aside className="full-side">
                    <div className="full-filters" role="group" aria-label="Filtros">
                        {FILTERS.map((f) => (
                            <button key={f.id} type="button" className="filter-btn" aria-pressed={filter === f.id} onClick={() => setFilter(f.id)}>
                                <span>
                                    {f.id === 'ready' && <i className="sent-dot" data-state="ready" aria-hidden="true" />}
                                    {f.label}
                                </span>
                                <span className="filter-count">{counts[f.id]}</span>
                            </button>
                        ))}
                    </div>
                </aside>
                {notes.sheet}
                {moreOpen && <MoreActionsSheet actions={actions} onClose={() => setMoreOpen(false)} />}
                {seatFor && seats && (
                    <SeatSheet
                        name={seatFor.name}
                        count={Math.max(seats.count, seatFor.current ?? 0)}
                        current={seatFor.current}
                        onClose={() => setSeatFor(null)}
                        onPick={(to) => {
                            setSeatFor(null);
                            seatFor.apply(to);
                        }}
                    />
                )}
                <div className="full-main">
                    <TicketList rows={rows} testId="full-list" />
                    {error && (
                        <p className="error ticket-error" role="alert">
                            {error}
                        </p>
                    )}
                    {!error && status && (
                        <p className="muted ticket-error" role="status">
                            {status}
                        </p>
                    )}
                    <footer className="full-foot">
                        {canDeliver && readyUnits > 0 && (
                            <button type="button" className="btn btn-outline" disabled={busy} onClick={() => onDeliver(readyIds)}>
                                {`Entregar listos · ${readyUnits}`}
                            </button>
                        )}
                        <TicketActionBar sendCount={sendCount} sending={sending} canEdit={canEdit} actions={actions} onSend={onSend} onMore={() => setMoreOpen(true)} />
                    </footer>
                </div>
            </div>
        </section>
    );
}
