import { lazy, Suspense, useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { appEvents } from '../core/events';
import { createKitchenAuth } from '../core/kitchenAuth';
import { resolveMode } from '../core/mode';
import { applyOrientation } from '../core/orientation';
import type { Services } from '../core/services';
import type { DeviceType, Session } from '../core/session';
import type { AccountApi } from '../features/account/accountApi';
import { IdleLockBoundary } from '../core/IdleLockBoundary';
import { can, isCompanyAdmin } from '../core/permissions';
import { AccountShell } from '../features/account/AccountShell';
import { DeviceSetupScreen } from '../features/device/DeviceSetupScreen';
import { PinChangeScreen } from '../features/pin/PinChangeScreen';
import { PinScreen } from '../features/pin/PinScreen';
import { AdminBar, AdminLoginScreen, NOT_ADMIN_MESSAGE } from '../features/pin/AdminEntry';
import { WaiterHome } from '../features/waiter/WaiterHome';
import { loadWaiterData, wipeWaiterData } from '../data/loadWaiterData';

// Split out of the main bundle: waiter and account tablets never need the kitchen board.
// Inventory-only roles (BODEGA, CHEF) have no floor plan: they land on Inventario and never load the tables.
const InventoryEntry = lazy(() => import('../features/inventory/InventoryEntry'));
const KitchenHome = lazy(() => import('../features/kitchen/KitchenHome').then((m) => ({ default: m.KitchenHome })));

/** Locks the waiter tablet back to the PIN screen after 2 minutes without touch (10 while a cash count has entries). */
function WaiterSession({ session, services, onSwitchUser, branchName }: { session: Session; services: Services; onSwitchUser: () => void; branchName: string | null }) {
    if (!can(session.user, 'tables.map.view') && can(session.user, 'inventory.count')) {
        return (
            <IdleLockBoundary onLock={onSwitchUser}>
                <Suspense fallback={<main className="screen"><p className="muted">Cargando…</p></main>}>
                    <InventoryEntry session={session} services={services} onSwitchUser={onSwitchUser} branchName={branchName} />
                </Suspense>
            </IdleLockBoundary>
        );
    }
    return (
        <IdleLockBoundary onLock={onSwitchUser}>
            <WaiterHome session={session} services={services} onSwitchUser={onSwitchUser} branchName={branchName} />
        </IdleLockBoundary>
    );
}

export function Router({ services }: { services: Services }) {
    const { sessions, realtime, pinApi, deviceApi } = services;
    // undefined while the secure store is still being read.
    const [deviceType, setDeviceType] = useState<DeviceType | null | undefined>(undefined);
    const [session, setSession] = useState<Session | null>(null);
    const [branchName, setBranchName] = useState<string | null>(null);
    // Forced "Crea tu PIN": `tempPin` is the PIN just typed (memory only), null when the server asked mid-session.
    const [pinChange, setPinChange] = useState<{ tempPin: string | null } | null>(null);
    // "Entrar como administrador" on a paired service tablet: 'login' shows the password form, 'in' the account screens.
    const [admin, setAdmin] = useState<'login' | 'in' | null>(null);
    /** Bumped whenever the admin login is opened, cancelled or superseded: a late answer of an older attempt is discarded. */
    const adminAttempt = useRef(0);
    const mode = deviceType === undefined ? null : resolveMode(deviceType);
    // Queued offline work per user, so the PIN screen can call its author back (ruling a). Loads the data layer lazily.
    const loadPending = useCallback(async () => (await loadWaiterData(services)).queue.pendingByUser(), [services]);

    useEffect(() => {
        let alive = true;
        void (async () => {
            // Unreadable storage must land on setup, never on a blank screen.
            let type: DeviceType | null = null;
            let stored: Session | null = null;
            try {
                type = await sessions.deviceType();
                stored = await sessions.load();
            } catch {
                type = null;
                stored = null;
            }
            if (type === 'SERVICE_TABLET' || type === 'KITCHEN_TABLET') {
                // Shared devices always start from the PIN screen / a fresh device login.
                // Best effort: revoke the abandoned session server-side too.
                if (stored) {
                    void services.http
                        .post('/auth/logout', undefined, { headers: { Authorization: `Bearer ${stored.token}` } })
                        .catch(() => undefined);
                }
                try {
                    await sessions.clear();
                } catch {
                    // The in-memory session is gone; the PIN screen is shown regardless.
                }
                stored = null;
            }
            if (!alive) return;
            setSession(stored);
            setDeviceType(type);
            if (type === 'PERSONAL' && stored) realtime.connect();
        })();
        return () => {
            alive = false;
        };
    }, [sessions, realtime, services.http]);

    // Branch name saved by the roster / kitchen login; absent with an older server.
    useEffect(() => {
        if (!session) return;
        let alive = true;
        sessions.branchName().then((name) => alive && setBranchName(name), () => undefined);
        return () => {
            alive = false;
        };
    }, [session, sessions]);

    useEffect(() => {
        if (mode) void applyOrientation(mode);
    }, [mode]);

    // The http layer already cleared the stored session; mirror that in the UI.
    useEffect(
        () =>
            appEvents.on('session-expired', () => {
                realtime.close();
                setSession(null);
                setPinChange(null);
                // An expired admin session goes back to the PIN screen, never to a password form left open.
                adminAttempt.current += 1;
                setAdmin(null);
            }),
        [realtime],
    );

    // An admin assigned a new temporary PIN while this session was open: back to "Crea tu PIN".
    useEffect(() => appEvents.on('pin-change-required', () => setPinChange((cur) => cur ?? { tempPin: null })), []);

    const handlePinLogin = useCallback((next: Session, tempPin?: string) => {
        adminAttempt.current += 1;
        setAdmin(null);
        setPinChange(next.pinMustChange ? { tempPin: tempPin ?? null } : null);
        setSession(next);
    }, []);
    const handlePinChanged = useCallback(() => {
        setPinChange(null);
        setSession((cur) => (cur ? { ...cur, pinMustChange: false } : cur));
    }, []);

    const revoke = useCallback(async () => {
        realtime.close();
        try {
            await sessions.clear();
            await sessions.clearDevice();
        } catch {
            // Unpairing must reach setup even if storage throws.
        }
        try {
            await wipeWaiterData(services);
        } catch {
            // Best effort: the local database is also unreachable without a paired device.
        }
        setSession(null);
        adminAttempt.current += 1;
        setAdmin(null);
        // The name belongs to the unpaired branch: a re-registration must not inherit it.
        setBranchName(null);
        setDeviceType(null);
    }, [realtime, sessions, services]);
    const handleRevoked = useCallback(() => void revoke(), [revoke]);

    useEffect(() => {
        if (mode !== 'kitchen') return;
        const kitchen = createKitchenAuth({
            http: services.http,
            sessions,
            realtime,
            onRevoked: handleRevoked,
            onSession: setSession,
        });
        void kitchen.start();
        return () => kitchen.stop();
    }, [mode, services.http, sessions, realtime, handleRevoked]);

    const switchUser = useCallback(() => {
        // Lock now; logout closes realtime, drops the session and revokes in the background.
        void pinApi.logout().catch(() => undefined);
        setPinChange(null);
        setSession(null);
    }, [pinApi]);

    const { accountApi } = services;
    /**
     * The admin login checks the role BEFORE anything is stored or realtime is authenticated: a non-admin's token is revoked
     * at once and never reaches the session store. A cancelled (or superseded) attempt that answers late is revoked too and
     * never touches the session that may have started meanwhile (a waiter's PIN session).
     */
    const adminApi = useMemo<AccountApi>(
        () => ({
            ...accountApi,
            async login(username, password, twoFactorCode) {
                const mine = adminAttempt.current;
                const result = await accountApi.authenticate(username, password, twoFactorCode);
                if (result.status !== 'ok') return result;
                const next = result.session;
                const stale = () => mine !== adminAttempt.current;
                if (stale() || !isCompanyAdmin(next.user)) {
                    await accountApi.revoke(next.token);
                    if (stale()) throw new Error('admin-login-cancelled');
                    return result; // handleAdminLogin refuses it with the message
                }
                await accountApi.adopt(next);
                if (stale()) {
                    // Cancelled while it was being stored: drop it only if it is still the stored one.
                    await accountApi.revoke(next.token);
                    try {
                        if ((await sessions.load())?.token === next.token) await sessions.clear();
                    } catch {
                        // best effort; the server already revoked it
                    }
                    throw new Error('admin-login-cancelled');
                }
                return result;
            },
        }),
        [accountApi, sessions],
    );
    /** Only company admins get in (adminApi already revoked anyone else's token). */
    const handleAdminLogin = useCallback(async (next: Session): Promise<string | void> => {
        if (!isCompanyAdmin(next.user)) return NOT_ADMIN_MESSAGE;
        setPinChange(null);
        setSession(next);
        setAdmin('in');
    }, []);
    const openAdmin = useCallback(() => {
        adminAttempt.current += 1;
        setAdmin('login');
    }, []);
    const cancelAdmin = useCallback(() => {
        adminAttempt.current += 1;
        setAdmin(null);
    }, []);
    /** Back to the PIN screen: the admin session ends, the device stays paired. */
    const endAdmin = useCallback(() => {
        adminAttempt.current += 1;
        setAdmin(null);
        setSession(null);
    }, []);
    const leaveAdmin = useCallback(() => {
        void accountApi.logout().catch(() => undefined);
        endAdmin();
    }, [accountApi, endAdmin]);

    if (mode === null) return null;

    switch (mode) {
        case 'setup':
            return <DeviceSetupScreen api={deviceApi} onDone={setDeviceType} />;
        case 'waiter':
            if (admin === 'in' && session && isCompanyAdmin(session.user)) {
                return (
                    <IdleLockBoundary onLock={leaveAdmin}>
                        <div className="admin-mode">
                            <AdminBar name={session.user.name} onExit={leaveAdmin} />
                            <AccountShell session={session} services={services} onSession={setSession} onSessionEnd={endAdmin} />
                        </div>
                    </IdleLockBoundary>
                );
            }
            if (admin === 'login' && !session) {
                return (
                    // A password form left open on the shared tablet goes back to the PIN screen too.
                    <IdleLockBoundary onLock={cancelAdmin}>
                        <AdminLoginScreen api={adminApi} onLoggedIn={handleAdminLogin} onCancel={cancelAdmin} />
                    </IdleLockBoundary>
                );
            }
            if (session && (pinChange || session.pinMustChange)) {
                // The waiter screens never mount (nor sync the queue) until the temporary PIN is replaced.
                return (
                    <IdleLockBoundary onLock={switchUser}>
                        <PinChangeScreen
                            api={pinApi}
                            tempPin={pinChange?.tempPin ?? null}
                            userName={session.user.name.split(' ')[0]}
                            onDone={handlePinChanged}
                            onCancel={switchUser}
                        />
                    </IdleLockBoundary>
                );
            }
            return session ? (
                <WaiterSession session={session} services={services} onSwitchUser={switchUser} branchName={branchName} />
            ) : (
                <PinScreen api={pinApi} onLoggedIn={handlePinLogin} onRevoked={handleRevoked} loadPending={loadPending} onAdmin={openAdmin} />
            );
        case 'kitchen':
            // Mounted regardless of the session: a renewal must not unmount the board.
            return (
                <Suspense fallback={<main className="screen"><p className="muted">Conectando…</p></main>}>
                    <KitchenHome session={session} services={services} branchName={branchName} />
                </Suspense>
            );
        case 'account':
            // Mounted regardless of the session: an expiry shows login over the kept screens.
            return <AccountShell session={session} services={services} onSession={setSession} onSessionEnd={() => setSession(null)} />;
    }
}
