import { useEffect, useMemo, useRef, useState } from 'react';
import { appEvents } from '../../core/events';
import { enterKiosk, exitKiosk } from '../../core/kiosk';
import { kitchenAuthStatus, type KitchenAuthStatus } from '../../core/kitchenAuth';
import { realtimeStatus } from '../../core/realtime';
import { can } from '../../core/permissions';
import type { Services } from '../../core/services';
import type { DevicePrinterConfig, Session } from '../../core/session';
import { PrinterScreen } from '../print/PrinterScreen';
import { KitchenBoard, type KitchenConnection } from './KitchenBoard';
import { createKitchenApi } from './kitchenApi';
import { useKitchenPrinter } from './useKitchenPrinter';

/** Realtime must be offline this long before the bar says "Sin conexión"; shorter drops are just reconnecting. */
export const OFFLINE_AFTER_MS = 30_000;

export function connectionOf(auth: KitchenAuthStatus, realtimeOnline: boolean, hasSession: boolean, offlineLong = false): KitchenConnection {
    if (auth === 'account-unavailable') return 'unavailable';
    if (!realtimeOnline && offlineLong) return 'offline';
    if (auth === 'renewing' || auth === 'connecting' || auth === 'offline' || !hasSession || !realtimeOnline) return 'reconnecting';
    return 'online';
}

const NO_STORE = { list: async () => [], add: async () => {}, remove: async () => {} };

/**
 * Always mounted in kitchen mode: a renewed session (`session` briefly null) must not reset the board.
 * Keeps the last non-null session so permission checks keep working while reconnecting.
 */
export function KitchenHome(props: { session: Session | null; services: Services; branchName?: string | null }) {
    const { session, services, branchName } = props;
    const lastSession = useRef<Session | null>(session);
    if (session) lastSession.current = session;
    const [auth, setAuth] = useState<KitchenAuthStatus>(kitchenAuthStatus());
    const [realtimeOnline, setRealtimeOnline] = useState(() => realtimeStatus() === 'online');
    const [offlineLong, setOfflineLong] = useState(false);
    useEffect(() => {
        if (realtimeOnline) {
            setOfflineLong(false);
            return;
        }
        const t = setTimeout(() => setOfflineLong(true), OFFLINE_AFTER_MS);
        return () => clearTimeout(t);
    }, [realtimeOnline]);
    useEffect(() => {
        setAuth(kitchenAuthStatus());
        const offAuth = appEvents.on('kitchen-auth-status', (s) => setAuth(s as KitchenAuthStatus));
        const offRt = appEvents.on('realtime-status', (s) => setRealtimeOnline(s !== 'offline'));
        return () => {
            offAuth();
            offRt();
        };
    }, []);

    useEffect(() => {
        void enterKiosk();
        return () => {
            void exitKiosk();
        };
    }, []);

    // Guarded http instance: a 401 triggers the kitchen re-login. Created once so hooks stay stable.
    const api = useMemo(() => createKitchenApi(services.http), [services.http]);
    const user = lastSession.current?.user;
    const [printerOpen, setPrinterOpen] = useState(false);
    // Printer role and branch: reread whenever the Impresora screen closes (role or printer may have changed).
    const [printerCfg, setPrinterCfg] = useState<DevicePrinterConfig | null>(null);
    const [deviceBranch, setDeviceBranch] = useState<number | null>(null);
    useEffect(() => {
        if (printerOpen) return undefined;
        let alive = true;
        void Promise.resolve()
            .then(() => services.printService.config())
            .catch(() => null)
            .then((c) => alive && setPrinterCfg(c));
        void Promise.resolve()
            .then(() => services.sessions.branchId())
            .catch(() => null)
            .then((b) => alive && setDeviceBranch(b));
        return () => {
            alive = false;
        };
    }, [services, printerOpen]);
    const confirmStore = useMemo(() => services.sessions?.pendingPrintConfirms() ?? NO_STORE, [services.sessions]);
    // The kitchen board stays mounted (hidden) while Impresora is open, so automatic printing keeps running.
    const printer = useKitchenPrinter({
        api,
        service: services.printService,
        store: confirmStore,
        realtime: services.realtime,
        branchId: user?.branchId ?? deviceBranch,
        enabled: printerCfg?.role === 'COCINA',
    });
    return (
        <main data-testid="kitchen-home" data-has-session={session ? 'true' : 'false'}>
            {printerOpen && user && <PrinterScreen services={services} user={user} onBack={() => setPrinterOpen(false)} />}
            {/* Stays mounted while Impresora is open: the queue and its listeners must not reset. */}
            <div hidden={printerOpen}>
            <KitchenBoard
                onOpenPrinter={user ? () => setPrinterOpen(true) : undefined}
                branchName={branchName}
                api={api}
                printer={printer}
                realtime={services.realtime}
                canManage={!!user && can(user, 'kds.manage')}
                connection={connectionOf(auth, realtimeOnline, session !== null, offlineLong)}
                sessionReady={lastSession.current !== null}
                sessionKey={session?.token ?? null}
            />
            </div>
        </main>
    );
}
