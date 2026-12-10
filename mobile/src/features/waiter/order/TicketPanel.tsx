import { useEffect, useMemo, useState } from 'react';
import { Sheet } from '../tables/Sheet';
import { IconArrowsMaximize, IconArrowsSplit, IconCash, IconChevronRight, IconDots, IconPrinter, IconSend } from '../../../ui/Icon';
import { ReadyCard } from './ReadyCard';
import { TicketList, type ListRow } from './TicketList';
import { EXPANDED_HEIGHT, ROW_HEIGHT, TicketRow } from './TicketRow';
import { money, sumQuantity, type LineState, type ServerLine } from './orderModel';
import { SeatBar, SeatSheet } from './SeatPicker';
import { TextSheet } from './TextSheet';
import { foreignTable, seatLabel } from './seats';
import { cleanNote, type QueuedLine } from '../../../data/offlineQueue';
import type { DraftTicketLine } from './useOrderDraft';

export interface TicketActions {
    onPay?: () => void;
    onSplit?: () => void;
    onDiscount?: () => void;
    onMore?: () => void;
    /** "Imprimir comanda" (the order without money); only when this tablet has a printer. */
    onPrintComanda?: () => void;
    /** "Imprimir cuenta" (issues the pre-invoice and prints it); only when this tablet has a printer and the user may bill. */
    onPrintBill?: () => void;
    /** A print is in progress: the print buttons wait. */
    printing?: boolean;
    canPay: boolean;
    canSplit: boolean;
    canDiscount: boolean;
}

/** What the server holds for the discount: shown above the total only when there is one. */
export interface TicketPricing {
    subtotal: number;
    discount: number;
    /** Server tax (IVA); null when the order does not carry one. */
    tax: number | null;
    tip: number;
    /** Reason chip (or "Cupón X"); null when there is no discount. */
    label: string | null;
    /** Company tax rate in percent (settings); used while the order has no tax of its own. */
    companyRate?: number | null;
}

/** Cuentas por silla on this table: where new products go and changing the seat of a line. */
export interface TicketSeats {
    /** Seats of the table (> 1). */
    count: number;
    /** Seat the next product goes to; null = the table. */
    active: number | null;
    onActive: (seat: number | null) => void;
    /** Lines can change seat (no invoice or payment on the order yet). */
    editable: boolean;
    onDraftSeat: (key: string, seat: number | null) => void;
    onServerSeat: (line: ServerLine, seat: number | null) => void;
}

/**
 * Where the seats of a ticket belong. Apart from `TicketSeats` (absent until the floor plan loads, offline, on a
 * one-seat table): the labels of lines that already carry a seat must not depend on it.
 */
export interface SeatTables {
    /** Table of the order: tells this table's seats from those that came from another table. Unknown: nothing is foreign. */
    tableId?: number | null;
    /** Table id → number ("7") from the floor plan, to name the seats of another table. */
    tableNumbers?: Map<number, string>;
}

/** Seat picker open for one line. */
export interface SeatTarget {
    name: string;
    current: number | null;
    apply: (seat: number | null) => void;
}

export interface TicketPanelProps {
    title: string;
    subtitle: string;
    drafts: DraftTicketLine[];
    highlightKey: string | null;
    /** Everything the server holds for the order (unsent and sent). */
    serverLines: ServerLine[];
    /** Lines sent while offline: queued on this device, not on the server yet. */
    queued?: QueuedLine[];
    now: number;
    /** Server order total (taxes and discounts included). */
    total: number;
    pricing?: TicketPricing;
    /** Draft lines at menu price: shown apart, never summed into the total. */
    unsentTotal: number;
    highlightSeq: number;
    sendCount: number;
    sending: boolean;
    error: string | null;
    canEdit: boolean;
    canDeliver: boolean;
    /** A mutation (deliver, edit a server line) is in flight. */
    busy: boolean;
    actions: TicketActions;
    onQuantity: (key: string, quantity: number) => void;
    onDraftNote: (key: string, note: string) => void;
    onServerQuantity: (line: ServerLine, quantity: number) => void;
    onServerNote: (line: ServerLine, note: string) => void | Promise<boolean>;
    /** Note of a queued (offline) line that was never sent; absent: queued lines are read-only. */
    onQueuedNote?: (id: number, note: string) => void | Promise<boolean>;
    onServerRemove: (line: ServerLine) => void;
    onDeliver: (itemIds: number[]) => void;
    onSend: () => void;
    onOpenFull: () => void;
    /** Absent: the order does not use cuentas por silla. */
    seats?: TicketSeats;
    /** The order's table and the numbers of the others, for the seat labels. */
    seatTables?: SeatTables;
}

const NOT_SYNCED = 'No se pudo sincronizar';

/** Rows of the queued lines: plain (the queue list is where they are retried or discarded). */
export function queuedRows(queued: QueuedLine[], onNote?: (line: QueuedLine) => void): ListRow[] {
    if (queued.length === 0) return [];
    return [
        { key: 'h-queued', height: 32, node: <h3 className="ticket-section">Pendiente de sincronizar</h3> },
        ...queued.map(
            (l): ListRow => ({
                key: `q:${l.id}`,
                height: ROW_HEIGHT,
                node: (
                    <TicketRow
                        data={{ key: `q:${l.id}`, quantity: l.quantity, name: l.name, sub: [seatLabel(l.seat), ...l.modifierNames, l.notes, l.status === 'failed' ? NOT_SYNCED : ''].filter(Boolean).join(' · '), price: l.unitPrice * l.quantity }}
                        testId={`queued-${l.id}`}
                        expanded={false}
                        editable={false}
                        onToggle={() => undefined}
                        onQuantity={() => undefined}
                        onNote={() => undefined}
                        onRemove={() => undefined}
                        onNoteQuick={onNote && l.noteEditable ? () => onNote(l) : undefined}
                        hasNote={!!l.notes}
                    />
                ),
            }),
        ),
    ];
}

const EMPTY_QUEUED: QueuedLine[] = [];

export const STATE_LABEL: Record<Exclude<LineState, 'new'>, string> = { ready: 'Listo', preparing: 'En preparación', delivered: 'Entregado' };

/** "···" sheet: Descuento and the table actions. Shared by the panel and the full ticket. */
type MoreActions = Pick<TicketActions, 'canDiscount' | 'onDiscount' | 'onMore' | 'onPrintBill' | 'printing'>;

/** Whether the "···" button has anything to offer (Imprimir comanda has its own button in the action row). */
export const hasMoreActions = (actions: MoreActions): boolean => (actions.canDiscount && !!actions.onDiscount) || !!actions.onMore || !!actions.onPrintBill;

export function MoreActionsSheet({ actions, onClose }: { actions: MoreActions; onClose: () => void }) {
    return (
        <Sheet label="Más acciones" title="Más acciones" onClose={onClose}>
            <div className="more-actions">
                {actions.canDiscount && (
                    <button
                        type="button"
                        className="btn btn-ghost"
                        disabled={!actions.onDiscount}
                        onClick={() => {
                            onClose();
                            actions.onDiscount?.();
                        }}
                    >
                        Descuento
                    </button>
                )}
                {actions.onMore && (
                    <button
                        type="button"
                        className="btn btn-ghost"
                        onClick={() => {
                            onClose();
                            actions.onMore?.();
                        }}
                    >
                        Acciones de la mesa
                    </button>
                )}
                {actions.onPrintBill && (
                    <button
                        type="button"
                        className="btn btn-ghost"
                        disabled={actions.printing}
                        onClick={() => {
                            onClose();
                            actions.onPrintBill?.();
                        }}
                    >
                        Imprimir cuenta
                    </button>
                )}
            </div>
        </Sheet>
    );
}

/** Unsent lines carry the order's own tax rate (server tax over taxable base) so Total is the same before and after sending. */
export function unsentWithTax(pricing: TicketPricing | undefined, unsent: number): { unsentGross: number; rateKnown: boolean } {
    if (unsent <= 0) return { unsentGross: 0, rateKnown: true };
    if (!pricing) return { unsentGross: unsent, rateKnown: false };
    const base = pricing.subtotal - pricing.discount;
    let rate: number | null = null;
    if (base > 0 && pricing.tax != null) rate = Math.max(0, pricing.tax) / base;
    else if (pricing.companyRate != null && pricing.companyRate >= 0) rate = pricing.companyRate / 100;
    if (rate == null) return { unsentGross: unsent, rateKnown: false };
    return { unsentGross: Math.round((unsent + Math.round(unsent * rate * 100 + 1e-9) / 100) * 100) / 100, rateKnown: true };
}

type ActionBarProps = {
    sendCount: number;
    sending: boolean;
    canEdit: boolean;
    actions: Pick<TicketActions, 'canPay' | 'canSplit' | 'onPay' | 'onSplit' | 'canDiscount' | 'onDiscount' | 'onMore' | 'onPrintComanda' | 'onPrintBill' | 'printing'>;
    onSend: () => void;
    onMore: () => void;
};

/**
 * One row of icon-only buttons (full text in aria-label and title): Enviar a cocina, Imprimir comanda, Cobrar, Dividir,
 * then "···" with the rest. A button the user may not use is not rendered. Shared by the panel and the full ticket.
 */
export function TicketActionBar({ sendCount, sending, canEdit, actions, onSend, onMore }: ActionBarProps) {
    const sendLabel = sendCount > 0 ? `Enviar a cocina · ${sendCount}` : 'Enviar a cocina';
    const icon = { size: 22, stroke: 1.5, 'aria-hidden': true } as const;
    if (!canEdit && !actions.onPrintComanda && !actions.canPay && !actions.canSplit && !hasMoreActions(actions)) return null;
    return (
        <div className="ticket-actions" role="group" aria-label="Acciones del ticket">
            {canEdit && (
                <button type="button" className="btn btn-primary icon-action ticket-send" aria-label={sendLabel} title={sendLabel} disabled={sendCount === 0 || sending} onClick={onSend}>
                    <IconSend {...icon} />
                    {sendCount > 0 && <span className="icon-action-badge">{sendCount}</span>}
                </button>
            )}
            {actions.onPrintComanda && (
                <button type="button" className="btn btn-outline icon-action" aria-label="Imprimir comanda" title="Imprimir comanda" disabled={actions.printing} onClick={actions.onPrintComanda}>
                    <IconPrinter {...icon} />
                </button>
            )}
            {actions.canPay && (
                <button type="button" className="btn btn-outline icon-action" aria-label="Cobrar" title="Cobrar" disabled={!actions.onPay} onClick={actions.onPay}>
                    <IconCash {...icon} />
                </button>
            )}
            {actions.canSplit && (
                <button type="button" className="btn btn-outline icon-action" aria-label="Dividir" title="Dividir" disabled={!actions.onSplit} onClick={actions.onSplit}>
                    <IconArrowsSplit {...icon} />
                </button>
            )}
            {hasMoreActions(actions) && (
                <button type="button" className="btn btn-outline icon-action" aria-label="Más acciones" title="Más acciones" onClick={onMore}>
                    <IconDots {...icon} />
                </button>
            )}
        </div>
    );
}

type FooterProps = Pick<TicketPanelProps, 'total' | 'pricing' | 'unsentTotal' | 'sendCount' | 'sending' | 'canEdit' | 'actions' | 'onSend'>;

/** Pinned footer: totals and the icon action row (TicketActionBar). Never scrolls with the list. */
export function TicketFooter({ total, pricing, unsentTotal, sendCount, sending, canEdit, actions, onSend }: FooterProps) {
    const [moreOpen, setMoreOpen] = useState(false);
    const { unsentGross, rateKnown } = unsentWithTax(pricing, unsentTotal);
    // IVA is the server field; an order without one shows what is left between subtotal, discount, tip and total.
    const tax = pricing ? (pricing.tax ?? Math.max(0, total - (pricing.subtotal - pricing.discount) - pricing.tip)) : 0;
    // IVA off or 0%: no IVA row, and Subtotal only when a discount or tip needs it to add up.
    const taxed = tax > 0.005;
    const hasPricing = !!pricing && pricing.subtotal > 0 && (taxed || pricing.discount > 0 || pricing.tip > 0);
    return (
        <footer className="ticket-foot">
            {/* Same rows in every state: without sent lines the block is a hidden placeholder so the buttons never jump. */}
            {!hasPricing && (
                <div className="ticket-pricing ticket-pricing-ghost" aria-hidden="true">
                    <div className="ticket-line"><span>Subtotal</span><span>&nbsp;</span></div>
                    <div className="ticket-line"><span>IVA</span><span>&nbsp;</span></div>
                </div>
            )}
            {pricing && hasPricing && (
                <div className="ticket-pricing">
                    <div className="ticket-line">
                        <span>Subtotal</span>
                        <span>{money(pricing.subtotal)}</span>
                    </div>
                    {pricing.discount > 0 && (
                        <div className="ticket-line">
                            <span className="ticket-chip">{pricing.label}</span>
                            <span>{`− ${money(pricing.discount)}`}</span>
                        </div>
                    )}
                    {taxed && (
                        <div className="ticket-line">
                            <span>IVA</span>
                            <span>{money(tax)}</span>
                        </div>
                    )}
                    {pricing.tip > 0 && (
                        <div className="ticket-line">
                            <span>Propina</span>
                            <span>{money(pricing.tip)}</span>
                        </div>
                    )}
                </div>
            )}
            <div className="ticket-total">
                <span className="muted">Total</span>
                <strong>{money(total + unsentGross)}</strong>
            </div>
            <span className={sending || unsentTotal > 0 ? 'ticket-unsent muted' : 'ticket-unsent-ghost'} role={sending ? 'status' : undefined}>
                {sending ? 'Enviando…' : unsentTotal > 0 ? `${money(unsentGross)} sin enviar${rateKnown ? '' : ' (antes de IVA)'}` : ' '}
            </span>
            <TicketActionBar sendCount={sendCount} sending={sending} canEdit={canEdit} actions={actions} onSend={onSend} onMore={() => setMoreOpen(true)} />
            {moreOpen && <MoreActionsSheet actions={actions} onClose={() => setMoreOpen(false)} />}
        </footer>
    );
}

export type NoteTarget = { kind: 'draft'; key: string; initial: string } | { kind: 'server'; line: ServerLine; initial: string } | { kind: 'queued'; id: number; initial: string };

export interface NoteHandlers {
    onDraftNote?: (key: string, note: string) => void;
    onServerNote?: (line: ServerLine, note: string) => void | Promise<boolean>;
    onQueuedNote?: (id: number, note: string) => void | Promise<boolean>;
}

/** Line note (max 200): saved on one line, trimmed; empty clears it. */
export function NoteSheet({ initial, onSave, onClose }: { initial: string; onSave: (note: string) => void; onClose: () => void }) {
    return <TextSheet label="Nota" title="Nota" fieldLabel="Nota" placeholder="Ej. sin mariscos, cliente alérgico" initial={initial} confirmLabel="Guardar" onConfirm={onSave} onCancel={onClose} />;
}

/** The note sheet of the ticket lines, shared by the panel and the full ticket. */
export function useNoteEditor(handlers: NoteHandlers, afterDraft?: () => void) {
    const [target, setTarget] = useState<NoteTarget | null>(null);
    const save = async (typed: string) => {
        if (!target) return;
        const text = cleanNote(typed); // one line: breaks and repeated spaces become one space, on every path
        if (target.kind === 'draft') {
            handlers.onDraftNote?.(target.key, text);
            afterDraft?.();
            setTarget(null);
            return;
        }
        const saved = target.kind === 'server' ? await handlers.onServerNote?.(target.line, text) : await handlers.onQueuedNote?.(target.id, text);
        // Not saved (busy, offline, error): the sheet stays open with what was typed.
        if (saved !== false) setTarget((now) => (now === target ? null : now));
    };
    return { open: setTarget, sheet: target ? <NoteSheet initial={target.initial} onSave={save} onClose={() => setTarget(null)} /> : null };
}

const SectionCaption = ({ label, count }: { label: string; count: number }) => (
    <h3 className="ticket-section">
        <span>{label}</span>
        <span className="count-pill">{count}</span>
    </h3>
);

/** Name of another table in a seat label; its number may not be known (no floor plan). */
export const OTHER_TABLE = 'Otra mesa';

/**
 * Seat label of a line, as on the web and the printed ticket: a seat that came from another table always carries
 * it ("7 · Silla 1", or "Otra mesa · Silla 1" while its number is unknown); a seat of this table never does.
 */
export function seatLabelFor(line: { seat?: number | null; originTableId?: number | null }, tables?: SeatTables): string | null {
    if (line.seat == null) return null;
    const from = foreignTable(line, tables?.tableId);
    if (from == null) return seatLabel(line.seat);
    return seatLabel(line.seat, tables?.tableNumbers?.get(from) || OTHER_TABLE);
}

/**
 * Rows in seat order (Mesa, Silla 1, 2…) with a caption per seat; untouched while no line has a seat.
 * Seats that came from another table keep their own groups: this table first, then the others by table id.
 */
export function groupBySeat(entries: { seat: number | null; originTableId?: number | null; row: ListRow }[], tables?: SeatTables): ListRow[] {
    if (!entries.some((e) => e.seat != null)) return entries.map((e) => e.row);
    const own = tables?.tableId ?? null;
    // Lines without a seat are the table's, wherever they came from: one "Mesa" group.
    const foreign = (e: { seat: number | null; originTableId?: number | null }) => (e.seat != null ? foreignTable(e, own) : null);
    const order = (s: number | null) => (s == null ? 0 : s);
    const table = (from: number | null) => (from == null ? -1 : from); // this table first, then by table id
    const sorted = entries
        .map((e, i) => ({ ...e, i, from: foreign(e) }))
        .sort((a, b) => table(a.from) - table(b.from) || order(a.seat) - order(b.seat) || a.i - b.i);
    const out: ListRow[] = [];
    let last: string | undefined;
    for (const e of sorted) {
        const group = `${e.from == null ? '' : `t${e.from}-`}${e.seat ?? 'mesa'}`;
        if (group !== last) {
            last = group;
            const label = e.seat == null ? 'Mesa' : (seatLabelFor(e, tables) ?? `Silla ${e.seat}`);
            out.push({ key: `h-seat-${group}`, height: 28, node: <h4 className="ticket-seat">{label}</h4> });
        }
        out.push(e.row);
    }
    return out;
}

const subOf =(modifiers: string[], notes: string) => [...modifiers, notes].filter(Boolean).join(' · ');

export function TicketPanel(props: TicketPanelProps) {
    const { title, subtitle, drafts, highlightKey, serverLines, now, error, canEdit, canDeliver, busy, sending } = props;
    const queued = props.queued ?? EMPTY_QUEUED;
    const [expanded, setExpanded] = useState<string | null>(null); // one row open at a time
    const notes = useNoteEditor({ onDraftNote: props.onDraftNote, onServerNote: props.onServerNote, onQueuedNote: props.onQueuedNote }, () => setExpanded(null));
    const setNoteFor = notes.open;
    const [seatFor, setSeatFor] = useState<SeatTarget | null>(null);
    const { seats, seatTables } = props;
    const seatEdit = !!seats && seats.editable;
    // Where the list should scroll: an expanded row, or the line just added (a counter, so the same key can repeat).
    const [scrollReq, setScrollReq] = useState<{ key: string | null; n: number }>({ key: null, n: 0 });
    useEffect(() => {
        if (props.highlightSeq > 0 && highlightKey) setScrollReq((r) => ({ key: `d:${highlightKey}`, n: r.n + 1 }));
        // eslint-disable-next-line react-hooks/exhaustive-deps
    }, [props.highlightSeq]);

    const unsent = useMemo(() => serverLines.filter((l) => l.state === 'new'), [serverLines]);
    const sent = useMemo(() => serverLines.filter((l) => l.state !== 'new'), [serverLines]);
    const ready = useMemo(() => sent.filter((l) => l.state === 'ready'), [sent]);

    const rows = useMemo<ListRow[]>(() => {
        const out: ListRow[] = [];
        const toggle = (key: string) => {
            setExpanded((cur) => (cur === key ? null : key));
            setScrollReq((r) => ({ key, n: r.n + 1 }));
        };
        if (drafts.length + unsent.length > 0) {
            out.push({ key: 'h-new', height: 32, node: <SectionCaption label="Nuevo" count={sumQuantity(unsent) + drafts.reduce((n, d) => n + d.quantity, 0)} /> });
        }
        // New lines, then grouped by seat (Mesa first) once any of them has one.
        const fresh: { seat: number | null; originTableId?: number | null; row: ListRow }[] = [];
        for (const l of drafts) {
            const key = `d:${l.key}`;
            const open = canEdit && !sending && expanded === key;
            const seat = l.seat ?? null;
            fresh.push({ seat, row: {
                key,
                height: open ? EXPANDED_HEIGHT : ROW_HEIGHT,
                node: (
                    <TicketRow
                        data={{ key, quantity: l.quantity, name: l.name, sub: subOf(l.modifierNames, l.notes), price: l.unitPrice * l.quantity }}
                        testId={`draft-${l.key}`}
                        expanded={open}
                        highlighted={highlightKey === l.key}
                        editable={canEdit && !sending}
                        onToggle={() => toggle(key)}
                        onQuantity={(q) => {
                            if (q <= 0) setExpanded(null);
                            props.onQuantity(l.key, q);
                        }}
                        onNote={() => setNoteFor({ kind: 'draft', key: l.key, initial: l.notes })}
                        onNoteQuick={canEdit && !sending ? () => setNoteFor({ kind: 'draft', key: l.key, initial: l.notes }) : undefined}
                        hasNote={!!l.notes}
                        onRemove={() => {
                            setExpanded(null);
                            props.onQuantity(l.key, 0);
                        }}
                        onSeat={
                            seatEdit
                                ? () =>
                                      setSeatFor({
                                          name: l.name,
                                          current: seat,
                                          apply: (to) => {
                                              setExpanded(null);
                                              seats!.onDraftSeat(l.key, to);
                                          },
                                      })
                                : undefined
                        }
                    />
                ),
            } });
        }
        for (const l of unsent) {
            const key = `s:${l.id}`;
            const open = canEdit && expanded === key;
            const seat = l.seat ?? null;
            fresh.push({ seat, originTableId: l.originTableId ?? null, row: {
                key,
                height: open ? EXPANDED_HEIGHT : ROW_HEIGHT,
                node: (
                    <TicketRow
                        data={{ key, quantity: l.quantity, name: l.name, sub: subOf(l.modifiers, l.notes), price: l.subtotal }}
                        testId={`unsent-${l.id}`}
                        expanded={open}
                        editable={canEdit}
                        busy={busy}
                        onToggle={() => toggle(key)}
                        onQuantity={(q) => {
                            if (q <= 0) setExpanded(null);
                            props.onServerQuantity(l, q);
                        }}
                        onNote={() => setNoteFor({ kind: 'server', line: l, initial: l.notes })}
                        onNoteQuick={canEdit ? () => setNoteFor({ kind: 'server', line: l, initial: l.notes }) : undefined}
                        hasNote={!!l.notes}
                        onRemove={() => {
                            setExpanded(null);
                            props.onServerRemove(l);
                        }}
                        onSeat={
                            seatEdit
                                ? () =>
                                      setSeatFor({
                                          name: l.name,
                                          current: seat,
                                          apply: (to) => {
                                              setExpanded(null);
                                              seats!.onServerSeat(l, to);
                                          },
                                      })
                                : undefined
                        }
                    />
                ),
            } });
        }
        out.push(...groupBySeat(fresh, seatTables));
        out.push(...queuedRows(queued, canEdit && props.onQueuedNote ? (l) => setNoteFor({ kind: 'queued', id: l.id, initial: l.notes }) : undefined));
        if (sent.length > 0) {
            const by = (s: LineState) => sumQuantity(sent.filter((l) => l.state === s));
            const parts = (['ready', 'preparing', 'delivered'] as const).map((s) => ({ s, n: by(s) })).filter((p) => p.n > 0);
            out.push({
                key: 'sent-card',
                height: 72 + parts.length * 40,
                node: (
                    <button type="button" className="sent-card" onClick={props.onOpenFull}>
                        <span className="sent-card-head">
                            <strong>{`Enviado · ${sumQuantity(sent)}`}</strong>
                            <span className="muted sent-ver" aria-hidden="true">
                                Ver
                                <IconArrowsMaximize size={16} stroke={1.5} />
                            </span>
                        </span>
                        {parts.map((p) => (
                            <span key={p.s} className="sent-row" data-state={p.s}>
                                <i className="sent-dot" aria-hidden="true" />
                                <span className="sent-line" data-state={p.s}>
                                    {`${STATE_LABEL[p.s]} · ${p.n}`}
                                </span>
                                <IconChevronRight size={16} stroke={1.5} aria-hidden />
                            </span>
                        ))}
                    </button>
                ),
            });
        }
        return out;
        // eslint-disable-next-line react-hooks/exhaustive-deps
    }, [drafts, unsent, sent, queued, expanded, highlightKey, canEdit, sending, busy, props.onOpenFull, props.onQueuedNote, seats, seatEdit, seatTables]);



    return (
        <section className="ticket" aria-label="Ticket">
            <header className="ticket-head">
                <div className="ticket-head-text">
                    <strong>{title}</strong>
                    <span className="muted">{subtitle}</span>
                </div>
                <button type="button" className="btn btn-ghost icon-btn" aria-label="Ver ticket completo" onClick={props.onOpenFull}>
                    <IconArrowsMaximize size={20} stroke={1.5} aria-hidden />
                </button>
            </header>
            {seats && canEdit && seats.count > 1 && <SeatBar count={seats.count} active={seats.active} onSelect={seats.onActive} />}
            {canDeliver && <ReadyCard lines={ready} now={now} busy={busy} onDeliver={props.onDeliver} />}
            {rows.length > 0 ? <TicketList rows={rows} scrollTarget={scrollReq} /> : <p className="muted ticket-empty">Toca un producto para agregarlo.</p>}
            {error && (
                <p className="error ticket-error" role="alert">
                    {error}
                </p>
            )}
            <TicketFooter {...props} />
            {notes.sheet}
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
        </section>
    );
}
