import { useCallback, useEffect, useRef, useState } from 'react';
import type { Session } from '../../core/session';
import { httpStatus } from '../../core/httpErrors';
import { IconBackspace } from '../../ui/Icon';
import type { PinApi, RosterUser } from './pinApi';
import './pin.css';

const MIN_DIGITS = 4;
const MAX_DIGITS = 6;
const ROSTER_REFRESH_MS = 60_000;
/** The server never says "locked" (anti-probing); after repeated failures the tablet hints at waiting instead. */
const LOCKOUT_HINT_AFTER = 3;
const DIGITS = ['1', '2', '3', '4', '5', '6', '7', '8', '9'];

interface Props {
    api: PinApi;
    /** `tempPin` is the PIN just typed, only when the server asks to replace it (kept in memory, never stored). */
    onLoggedIn: (session: Session, tempPin?: string) => void;
    /** The server rejected the device token itself: the device was revoked. */
    onRevoked: () => void;
    /** Queued offline work of every user on this tablet, by user id: shown under each avatar so its author logs in and reviews it. */
    /** Branch shown as the roster title; without it the title is the prompt itself. */
    branchName?: string;
    loadPending?: () => Promise<Record<number, { pending: number; failed: number }>>;
    /** "Entrar como administrador": username/password login for company admins (the device stays paired). */
    onAdmin?: () => void;
}

const pendingText = ({ pending, failed }: { pending: number; failed: number }): string | null => {
    const waiting = pending > 0 ? `${pending} ${pending === 1 ? 'pendiente' : 'pendientes'}` : null;
    const broken = failed > 0 ? `${failed} con error` : null;
    return [waiting, broken].filter(Boolean).join(' · ') || null;
};

export function PinScreen({ api, onLoggedIn, onRevoked, loadPending, branchName: branchProp, onAdmin }: Props) {
    const [storedBranch, setStoredBranch] = useState<string | null>(null);
    const branchName = branchProp ?? storedBranch ?? undefined;
    const [pendingBy, setPendingBy] = useState<Record<number, { pending: number; failed: number }>>({});
    const [roster, setRoster] = useState<RosterUser[] | null>(null);
    const [loadFailed, setLoadFailed] = useState(false);
    const [selected, setSelected] = useState<RosterUser | null>(null);
    const [pin, setPin] = useState('');
    const [error, setError] = useState(false);
    const [failures, setFailures] = useState(0);
    const [busy, setBusy] = useState(false);

    const mounted = useRef(true);
    useEffect(() => {
        mounted.current = true;
        return () => {
            mounted.current = false;
        };
    }, []);

    /** `silent` refreshes (interval, focus, after a failed login) keep what is on screen when they fail. */
    const loadRoster = useCallback(
        (silent = false) => {
            if (!silent) setLoadFailed(false);
            api.roster().then(
                (users) => {
                    if (!mounted.current) return;
                    setRoster(users);
                    setLoadFailed(false);
                    // Saved by roster(); a missing name (older server) keeps the plain title.
                    api.branchName?.().then((name) => mounted.current && setStoredBranch(name), () => undefined);
                },
                (err) => {
                    if (!mounted.current) return;
                    if (httpStatus(err) === 401) onRevoked();
                    else if (!silent) setLoadFailed(true);
                },
            );
        },
        [api, onRevoked],
    );

    useEffect(() => {
        loadRoster();
        // Waiters added (or the device revoked) while this screen stays up: refetch periodically and on return to the app.
        const timer = setInterval(() => loadRoster(true), ROSTER_REFRESH_MS);
        const onVisible = () => {
            if (document.visibilityState === 'visible') loadRoster(true);
        };
        document.addEventListener('visibilitychange', onVisible);
        window.addEventListener('focus', onVisible);
        return () => {
            clearInterval(timer);
            document.removeEventListener('visibilitychange', onVisible);
            window.removeEventListener('focus', onVisible);
        };
    }, [loadRoster]);

    useEffect(() => {
        if (!loadPending) return undefined;
        let alive = true;
        // Informational only: a failing lookup never blocks signing in.
        loadPending().then(
            (by) => alive && setPendingBy(by),
            () => undefined,
        );
        return () => {
            alive = false;
        };
    }, [loadPending]);

    function press(digit: string) {
        if (busy) return;
        setError(false);
        setPin((current) => (current.length < MAX_DIGITS ? current + digit : current));
    }

    async function submit() {
        // Always an explicit "Entrar": the roster does not reveal the PIN length.
        if (!selected || pin.length < MIN_DIGITS || busy) return;
        setBusy(true);
        try {
            const session = await api.login(selected.id, pin);
            setPin('');
            setFailures(0);
            if (session.pinMustChange) onLoggedIn(session, pin);
            else onLoggedIn(session);
        } catch {
            // One generic message for every failure; never say which part was wrong.
            setError(true);
            setFailures((n) => n + 1);
            setPin('');
            setBusy(false);
            // A revoked device answers like a wrong PIN: re-check the roster so it can route to setup.
            loadRoster(true);
        }
    }

    return (
        <div className="pin">
            <div className="pin-panel">
                <section className="pin-roster" aria-label="Usuarios">
                    <h1 className="pin-title">{branchName ?? 'Elige tu usuario'}</h1>
                    {branchName && <p className="pin-sub">Elige tu usuario</p>}
                    {loadFailed && (
                        <div className="form">
                            <p className="error" role="alert">No se pudo cargar la lista.</p>
                            <button type="button" className="btn" onClick={() => loadRoster()}>Reintentar</button>
                        </div>
                    )}
                    {!loadFailed && roster === null && <p className="muted">Cargando…</p>}
                    {!loadFailed && roster?.length === 0 && (
                        <div className="form">
                            <p className="muted">No hay usuarios con PIN en esta sucursal</p>
                            <button type="button" className="btn" onClick={() => loadRoster()}>Reintentar</button>
                        </div>
                    )}
                    <div className="pin-grid">
                        {roster?.map((u) => (
                            <button
                                key={u.id}
                                type="button"
                                className="avatar"
                                aria-label={u.name}
                                aria-pressed={selected?.id === u.id}
                                onClick={() => {
                                    setSelected(u);
                                    setPin('');
                                    setError(false);
                                }}
                            >
                                <span className="avatar-disc">{u.initials}</span>
                                <span className="avatar-name">{u.name.split(' ')[0]}</span>
                                {pendingBy[u.id] && pendingText(pendingBy[u.id]) && <span className="avatar-pending">{pendingText(pendingBy[u.id])}</span>}
                            </button>
                        ))}
                    </div>
                </section>

                <section className="pin-pad" aria-label="PIN">
                    <p className="pin-pad-title">{selected ? `PIN de ${selected.name}` : 'Ingresa tu PIN'}</p>
                    <div className="pin-dots" data-testid="pin-dots" data-filled={pin.length}>
                        {Array.from({ length: MAX_DIGITS }, (_, i) => (
                            <span key={i} className={i < pin.length ? 'pin-dot on' : 'pin-dot'} />
                        ))}
                    </div>
                    {error && <p className="error" role="alert" style={{ textAlign: 'center' }}>No se pudo iniciar sesión{failures >= LOCKOUT_HINT_AFTER ? '. Si sigue fallando, espera unos minutos o avisa al administrador.' : ''}</p>}
                    <div className="keypad">
                        {DIGITS.map((d) => (
                            <button key={d} type="button" className="key" disabled={!selected || busy} onClick={() => press(d)}>{d}</button>
                        ))}
                        <button type="button" className="key" aria-label="Borrar" disabled={!selected || busy || !pin} onClick={() => setPin((p) => p.slice(0, -1))}>
                            <IconBackspace size={20} stroke={1.5} aria-hidden />
                        </button>
                        <button type="button" className="key" disabled={!selected || busy} onClick={() => press('0')}>0</button>
                        <span />
                    </div>
                    <button type="button" className="btn btn-primary" disabled={!selected || busy || pin.length < MIN_DIGITS} onClick={() => void submit()}>
                        Entrar
                    </button>
                    {onAdmin && (
                        <button type="button" className="pin-admin" disabled={busy} onClick={onAdmin}>
                            Entrar como administrador
                        </button>
                    )}
                </section>
            </div>
        </div>
    );
}
