import { useMemo, useState } from 'react';
import { IconArrowLeft } from '../../ui/Icon';
import type { CashApi } from '../../data/cashApi';
import type { CashShiftInfo } from '../../data/cashTypes';
import { money } from '../waiter/order/orderModel';
import { usePagedList } from '../../data/usePagedList';
import { LoadMore } from '../../ui/LoadMore';
import { cashErrorText, isRetryable } from './cashErrors';
import { localDayBoundsIso } from './dayBounds';
import './cash.css';

const RANGES = [
    { days: 7, label: '7 días' },
    { days: 30, label: '30 días' },
    { days: 90, label: '90 días' },
];

const timeOf = (iso: string | null | undefined) => {
    const d = iso ? new Date(iso) : null;
    return d && !Number.isNaN(d.getTime()) ? d.toLocaleTimeString('es-NI', { hour: '2-digit', minute: '2-digit' }) : '';
};
const dateOf = (iso: string) => {
    const d = new Date(iso);
    return Number.isNaN(d.getTime()) ? '' : d.toLocaleDateString('es-NI', { day: '2-digit', month: 'short', year: 'numeric' });
};

/** Shifts per page: a busy branch closes several a day, 90 days is hundreds. */
export const HISTORY_PAGE_SIZE = 25;

/** "Caja › Historial de turnos": closed shifts, newest first, read page by page; each opens its close report. */
export function ShiftHistoryScreen({ api, onOpen, onBack, now = () => new Date(), tzOffset }: { api: Pick<CashApi, 'historyPage'>; onOpen: (shiftId: number) => void; onBack: () => void; now?: () => Date; tzOffset?: number }) {
    const [days, setDays] = useState(30);
    const [tick, setTick] = useState(0);

    // Local-day bounds as real instants: an evening shift (18:00+ in UTC-6 is already tomorrow in UTC) stays in today.
    // Fixed per period choice (and retry): every page of one list reads the same window.
    const range = useMemo(() => {
        const from = new Date(now());
        from.setDate(from.getDate() - days);
        return { from: localDayBoundsIso(from, tzOffset).start, to: localDayBoundsIso(now(), tzOffset).end };
        // `now` is a clock, not state.
        // eslint-disable-next-line react-hooks/exhaustive-deps
    }, [days, tick, tzOffset]);

    const list = usePagedList<CashShiftInfo>((page, limit) => api.historyPage(range, page, limit), {
        limit: HISTORY_PAGE_SIZE,
        idOf: (s) => s.id,
        key: `${range.from}|${range.to}|${tick}`,
    });
    const rows = list.items?.filter((s) => s.endDate) ?? null;
    const error = list.error ? cashErrorText(list.error, 'No se pudo cargar el historial.') : null;
    const retryable = list.error ? isRetryable(list.error) : false;

    return (
        <main className="cash" data-testid="cash-history">
            <header className="cash-bar">
                <button type="button" className="cash-back" aria-label="Volver" onClick={onBack}>
<IconArrowLeft size={22} stroke={1.5} aria-hidden />
</button>
                <strong className="cash-title">Caja › Historial de turnos</strong>
                <span className="grow" />
                <div className="cash-chips" role="group" aria-label="Período">
                    {RANGES.map((r) => (
                        <button key={r.days} type="button" className="btn" aria-pressed={days === r.days} onClick={() => setDays(r.days)}>
                            {r.label}
                        </button>
                    ))}
                </div>
            </header>
            {error && (
                <p className="error cash-notice" role="alert">
                    {error}{' '}
                    {retryable && (
                        <button type="button" className="btn" onClick={() => setTick((t) => t + 1)}>
                            Reintentar
                        </button>
                    )}
                </p>
            )}
            {!rows && !error && <p className="muted cash-notice">Cargando historial…</p>}
            {rows && rows.length === 0 && <p className="muted cash-notice">No hay turnos cerrados en este período.</p>}
            {rows && rows.length > 0 && (
                <ul className="cash-history-list" aria-label="Turnos cerrados">
                    {rows.map((s) => (
                        <li key={s.id}>
                            <button type="button" className="btn cash-history-row" onClick={() => onOpen(s.id)}>
                                <span>
                                    <strong>{`${s.cashRegister?.name ?? 'Caja'} · Turno #${s.id}`}</strong>
                                    <span className="muted cash-num">{`${s.user?.name ?? ''}${s.user?.name ? ' · ' : ''}${dateOf(s.startDate)} ${timeOf(s.startDate)} – ${timeOf(s.endDate)}`}</span>
                                </span>
                                {s.endAmount != null && <strong className="cash-num">{money(Number(s.endAmount))}</strong>}
                            </button>
                        </li>
                    ))}
                </ul>
            )}
            {list.items && (
                <LoadMore
                    shown={list.items.length}
                    total={list.total}
                    hasMore={list.hasMore}
                    loading={list.loadingMore}
                    error={list.moreError ? cashErrorText(list.moreError, 'No se pudieron cargar más turnos.') : null}
                    onMore={list.loadMore}
                    loadedMore={list.loadedMore}
                    noun="turnos"
                />
            )}
        </main>
    );
}
