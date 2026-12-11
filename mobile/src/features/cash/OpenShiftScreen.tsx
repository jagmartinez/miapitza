import { useCallback, useEffect, useRef, useState } from 'react';
import { IconArrowLeft } from '../../ui/Icon';
import type { ActionOpts, CashApi } from '../../data/cashApi';
import { CashError, type CashRegisterRow, type OpenShiftBody } from '../../data/cashTypes';
import { useOnline } from '../../data/useOnline';
import { money } from '../waiter/order/orderModel';
import { cashErrorText, isRetryable } from './cashErrors';
import { buildOpeningCount, countedTotals, emptyBreakdown, type Breakdown } from './cashMath';
import { OpeningCount } from './OpeningCount';
import '../waiter/payment/payment.css';
import './cash.css';

export const OFFLINE_TEXT = 'Requiere conexión';

const shortDate = (iso: string) => {
    const d = new Date(iso);
    return Number.isNaN(d.getTime()) ? '' : `${d.toLocaleDateString('es-NI', { day: 'numeric', month: 'short' })} ${d.toLocaleTimeString('es-NI', { hour: '2-digit', minute: '2-digit' })}`;
};

export interface OpenShiftProps {
    api: Pick<CashApi, 'registers' | 'suggestedFloat'>;
    /** Opens the shift (the hook's openShift refreshes the active shift; the payment entry point passes the api's). */
    openShift: (body: OpenShiftBody, opts?: ActionOpts) => Promise<unknown>;
    onOpened: () => void;
    onBack?: () => void;
    title?: string;
    /** "Historial de turnos" (the standalone caja only). */
    onHistory?: () => void;
    /** "Turnos abiertos" (ADMIN / SUPERADMIN / CAJERO: the caller passes it only for them). Also behind "Cerrar ese turno" of an occupied register. */
    onSupervise?: () => void;
    /** Id of the logged-in user: an "occupied by me" answer to a retry means the first try did open the shift. */
    currentUserId?: number;
}

/** The registers are re-read this often while the screen is open: the cashier who holds one may close it meanwhile. */
export const REGISTERS_REFRESH_MS = 15_000;

/** Why an open failed, in words for the cashier. */
export function openErrorMessage(error: unknown): string {
    if (error instanceof CashError) {
        if (error.code === 'CASH_REGISTER_OCCUPIED') return error.occupiedBy ? `Caja ocupada por ${error.occupiedBy.name}.` : 'Esa caja ya está ocupada.';
        if (error.code === 'CASH_OFFLINE') return OFFLINE_TEXT;
        if (error.code === 'CASH_COUNT_MISMATCH') return 'El fondo no coincide con el conteo de billetes. Vuelve a contar el fondo.';
        if (error.code === 'CASH_INVALID_BREAKDOWN') return 'El conteo de billetes no es válido. Revisa las cantidades y vuelve a contar el fondo.';
        return error.message;
    }
    return cashErrorText(error, 'No se pudo abrir el turno.');
}

/** "Abrir turno" (spec 7.3.2b): register, opening float, open. Cash calls are online only. */
export function OpenShiftScreen({ api, openShift, onOpened, onBack, title = 'Abrir turno', onHistory, onSupervise, currentUserId }: OpenShiftProps) {
    const online = useOnline();
    const [registers, setRegisters] = useState<CashRegisterRow[] | null>(null);
    const [loadError, setLoadError] = useState<string | null>(null);
    const [loadRetry, setLoadRetry] = useState(false);
    const [registerId, setRegisterId] = useState<number | null>(null);
    /** Registers the server told us are taken (by whom), until a reload says otherwise. */
    const [taken, setTaken] = useState<Record<number, string>>({});
    const [counts, setCounts] = useState<Breakdown>(emptyBreakdown);
    const [suggested, setSuggested] = useState<number | null>(null);
    const [error, setError] = useState<string | null>(null);
    const [failed, setFailed] = useState(false);
    const [pending, setPending] = useState(false);
    const pendingRef = useRef(false);
    const actionId = useRef<string | null>(null);
    const alive = useRef(true);
    const autoPicked = useRef(false);
    const registerIdRef = useRef<number | null>(null);
    registerIdRef.current = registerId;

    useEffect(() => {
        alive.current = true;
        return () => {
            alive.current = false;
        };
    }, []);

    /** `quiet`: a background refresh; its failure keeps what is on screen instead of raising an error. */
    const loadRegisters = useCallback(async (quiet = false) => {
        try {
            const rows = await api.registers();
            if (!alive.current) return;
            setRegisters(rows);
            setLoadError(null);
            // The server's answer wins over what an earlier "occupied" reply said.
            setTaken({});
            // The chosen register was taken in the meantime: the choice (and its retry id) goes; the count stays.
            const chosen = registerIdRef.current;
            if (chosen != null && rows.some((r) => r.id === chosen && r.activeShift)) {
                actionId.current = null;
                setRegisterId(null);
            }
            // The only free register is picked for the cashier once, on the first load.
            if (!autoPicked.current) {
                autoPicked.current = true;
                const free = rows.filter((r) => !r.activeShift);
                if (free.length === 1) setRegisterId(free[0].id);
            }
        } catch (cause) {
            if (alive.current && !quiet) {
                setLoadError(openErrorMessage(cause));
                setLoadRetry(isRetryable(cause));
            }
        }
    }, [api]);
    useEffect(() => {
        void loadRegisters();
    }, [loadRegisters]);

    // Keep the list alive: every 15 s while online, when the app comes back to the front and when the connection returns.
    useEffect(() => {
        if (!online) return undefined;
        const refresh = () => {
            if (!pendingRef.current && document.visibilityState !== 'hidden') void loadRegisters(true);
        };
        const timer = setInterval(refresh, REGISTERS_REFRESH_MS);
        document.addEventListener('visibilitychange', refresh);
        return () => {
            clearInterval(timer);
            document.removeEventListener('visibilitychange', refresh);
        };
    }, [online, loadRegisters]);
    const wasOnline = useRef(online);
    useEffect(() => {
        if (online && !wasOnline.current) void loadRegisters(true);
        wasOnline.current = online;
    }, [online, loadRegisters]);

    useEffect(() => {
        setSuggested(null);
        if (registerId == null) return undefined;
        let live = true;
        api.suggestedFloat(registerId).then(
            (s) => live && setSuggested(typeof s.suggested === 'number' && s.suggested > 0 ? s.suggested : null),
            () => undefined,
        );
        return () => {
            live = false;
        };
    }, [api, registerId]);

    /** A changed register or amount is a new submit: the retry id of the failed one is dropped. */
    const edit = (next: Breakdown) => {
        actionId.current = null;
        setFailed(false);
        setError(null);
        setCounts(next);
    };
    const choose = (id: number) => {
        actionId.current = null;
        setFailed(false);
        setError(null);
        setRegisterId(id);
    };

    /** The opening float is the total of the count; it is never typed. */
    const amount = countedTotals(counts, 0).totalC / 100;
    const everyOccupied = !!registers && registers.length > 0 && registers.every((r) => r.activeShift || taken[r.id]);
    const canOpen = online && !pending && registerId != null && amount > 0;

    const submit = async () => {
        if (!canOpen || pendingRef.current || registerId == null) return;
        pendingRef.current = true;
        setPending(true);
        setError(null);
        actionId.current ??= crypto.randomUUID();
        try {
            await openShift({ cashRegisterId: registerId, startAmount: amount, openingCount: buildOpeningCount(counts) }, { actionId: actionId.current });
            actionId.current = null;
            if (alive.current) onOpened();
        } catch (cause) {
            if (!alive.current) return;
            if (cause instanceof CashError && cause.code === 'CASH_SHIFT_ALREADY_OPEN') {
                // The shift exists already: show it instead of failing.
                actionId.current = null;
                onOpened();
                return;
            }
            // A definitive answer ends the action; only an unknown outcome (network, timeout, 5xx) may be retried with the same id.
            if (!isRetryable(cause)) actionId.current = null;
            if (cause instanceof CashError) {
                if (cause.code === 'CASH_REGISTER_OCCUPIED' && currentUserId != null && cause.occupiedBy?.id === currentUserId) {
                    // The register is held by this very user: the earlier try did open it (the count was edited after it).
                    actionId.current = null;
                    onOpened();
                    return;
                }
                if (cause.code === 'CASH_REGISTER_OCCUPIED') {
                    setTaken((t) => ({ ...t, [registerId]: cause.occupiedBy?.name ?? 'otro usuario' }));
                    setRegisterId(null);
                    void loadRegisters();
                }
            }
            setFailed(isRetryable(cause));
            setError(openErrorMessage(cause));
        } finally {
            pendingRef.current = false;
            if (alive.current) setPending(false);
        }
    };

    // What the big button says: the first thing that is missing, or the only enabled state.
    const noRegisters = !!loadError || (!!registers && registers.length === 0);
    const label = !online ? 'Sin conexión' : pending ? 'Abriendo turno…' : !registers && !loadError ? 'Cargando cajas…' : noRegisters ? 'No hay cajas disponibles' : registerId == null ? (everyOccupied ? 'Caja ocupada' : 'Elige una caja') : amount <= 0 ? 'Cuenta el fondo' : `Abrir turno con ${money(amount)}`;
    const step = registerId == null ? 1 : amount <= 0 ? 2 : 3;
    const occupied = (registers ?? []).filter((r) => r.activeShift);

    return (
        <main className="cash" data-testid="open-shift">
            <header className="cash-bar">
                {onBack && (
                    <button type="button" className="cash-back" aria-label="Volver" disabled={pending} onClick={onBack}>
<IconArrowLeft size={22} stroke={1.5} aria-hidden />
</button>
                )}
                <strong className="cash-title">{title}</strong>
                {!online && (
                    <span className="cash-offline" role="status">
                        {OFFLINE_TEXT}
                    </span>
                )}
                {(onHistory || onSupervise) && (
                    <>
                        <span className="grow" />
                        {onSupervise && (
                            <button type="button" className="btn" aria-label="Turnos abiertos" disabled={pending} onClick={onSupervise}>
                                Turnos abiertos
                            </button>
                        )}
                    </>
                )}
                {onHistory && (
                    <>
                        <button type="button" className="btn" aria-label="Historial de turnos" disabled={pending} onClick={onHistory}>
                            Historial
                        </button>
                    </>
                )}
            </header>
            <ol className="cash-steps" aria-label="Pasos">
                {['Caja', 'Contar fondo', 'Abrir'].map((t, i) => (
                    <li key={t} aria-current={step === i + 1 ? 'step' : undefined} data-done={step > i + 1 ? 'true' : undefined}>
                        {`${'①②③'[i]} ${t}`}
                    </li>
                ))}
            </ol>
            <div className="cash-open-body">
                <section className="cash-col" aria-label="Caja">
                    <h2 className="cash-h">Caja</h2>
                    {loadError && (
                        <p className="error" role="alert">
                            {loadError}{' '}
                            {loadRetry && (
                                <button type="button" className="btn" onClick={() => void loadRegisters()}>
                                    Reintentar
                                </button>
                            )}
                        </p>
                    )}
                    {!registers && !loadError && <p className="muted">Cargando cajas…</p>}
                    <div className="cash-registers">
                        {registers?.map((r) => {
                            const who = r.activeShift ? (r.activeShift.user?.name ?? 'otro usuario') : (taken[r.id] ?? null);
                            return (
                                <button key={r.id} type="button" className="btn cash-register" aria-pressed={registerId === r.id} disabled={!!who || pending} onClick={() => choose(r.id)}>
                                    <strong>{r.name}</strong>
                                    <span className="muted">{who ? `En uso · ${who}` : 'Libre'}</span>
                                </button>
                            );
                        })}
                    </div>
                    {occupied.map((r) => {
                        const who = r.activeShift?.user?.name ?? 'otro usuario';
                        const since = r.activeShift?.startDate ? shortDate(r.activeShift.startDate) : '';
                        return (
                            <div key={r.id} className="cash-occupied" data-testid="occupied-note">
                                <p>{`${r.name} tiene abierto el turno de ${who}${since ? ` desde ${since}` : ''}. ${onSupervise ? `Ciérralo en Turnos abiertos o pide a ${who} que lo cierre.` : `Pide a ${who} o a un cajero que lo cierre en Caja › Turnos abiertos.`}`}</p>
                                {onSupervise && (
                                    <button type="button" className="btn" aria-label={`Cerrar ese turno de ${r.name}`} disabled={pending} onClick={onSupervise}>
                                        Cerrar ese turno
                                    </button>
                                )}
                            </div>
                        );
                    })}
                </section>
                <section className="cash-col cash-float" aria-label="Fondo inicial">
                    <h2 className="cash-h">Contar fondo</h2>
                    {suggested != null && <p className="muted cash-num">{`Sugerido ${money(suggested)}`}</p>}
                    <OpeningCount counts={counts} onChange={edit} disabled={pending} />
                </section>
            </div>
            {error && (
                <p className="error cash-notice" role="alert">
                    {error}{' '}
                    {failed && online && (
                        <button type="button" className="btn" disabled={pending} onClick={() => void submit()}>
                            Reintentar
                        </button>
                    )}
                </p>
            )}
            <footer className="cash-foot">
                <button type="button" className="btn btn-primary cash-main" disabled={!canOpen} onClick={() => void submit()}>
                    {label}
                </button>
            </footer>
        </main>
    );
}
