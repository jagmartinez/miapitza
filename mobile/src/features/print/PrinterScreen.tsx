import { useCallback, useEffect, useRef, useState } from 'react';
import type { CodePage } from '@web/printing/escpos';
import { DEFAULT_CODEPAGE_INDEX } from '@web/printing/escpos';
import { PrinterError, printerErrorMessage } from '@web/printing/transport';
import { can, isCompanyAdmin } from '../../core/permissions';
import type { Services } from '../../core/services';
import type { DeviceType, DevicePrinterConfig, LoginUser } from '../../core/session';
import { httpStatus } from '../../core/httpErrors';
import { ScreenHeader } from '../../ui/ScreenHeader';
import { AdminAuthorize } from '../device/AdminAuthorize';
import { BluetoothPrinter, type BluetoothPrinterPlugin } from './printerConfig';
import '../device/device.css';

type Role = DevicePrinterConfig['role'];
type Services_ = Pick<Services, 'http' | 'sessions' | 'printService' | 'deviceApi'>;
interface Bonded { name: string; address: string }
type Note = { kind: 'error' | 'ok'; text: string };

interface Props {
    services: Services_;
    user: LoginUser;
    onBack: () => void;
    /** Native bridge; injectable for tests. */
    plugin?: BluetoothPrinterPlugin;
}

const CODE_PAGES: CodePage[] = ['CP850', 'CP858', 'WPC1252'];
const ENABLE_PATH = '/orders/kitchen/print-settings/enable';
const mayManage = (u: LoginUser) => can(u, 'printers.manage') || isCompanyAdmin(u);

/** Native reason (e.g. "IOException: read failed") so a failed test print can be diagnosed on site. */
function nativeDetail(e: unknown): string | null {
    let cause = (e as { cause?: unknown } | null)?.cause;
    for (let depth = 0; cause && depth < 3; depth += 1) {
        const message = (cause as { message?: unknown }).message;
        if (typeof message === 'string' && message.trim()) return message.trim();
        cause = (cause as { cause?: unknown }).cause;
    }
    return null;
}

function printMessage(e: unknown): string {
    if (!(e instanceof PrinterError)) return 'No se pudo imprimir';
    const detail = nativeDetail(e);
    return detail && detail !== e.message ? `${e.message} · ${detail}` : e.message;
}

export function PrinterScreen({ services, user, onBack, plugin = BluetoothPrinter }: Props) {
    const { sessions, printService, http, deviceApi } = services;
    const [config, setConfig] = useState<DevicePrinterConfig | null>(null);
    const [loaded, setLoaded] = useState(false);
    const [adminToken, setAdminToken] = useState<string | null>(null);
    const tokenRef = useRef<string | null>(null);
    const [authorizing, setAuthorizing] = useState(false);
    const [devices, setDevices] = useState<Bonded[] | null>(null);
    const [address, setAddress] = useState('');
    const [role, setRole] = useState<Role>('SALON');
    const [codePage, setCodePage] = useState<CodePage>('CP850');
    const [note, setNote] = useState<Note | null>(null);
    const [busy, setBusy] = useState(false);
    const [confirmReset, setConfirmReset] = useState(false);
    const alive = useRef(true);

    const editing = mayManage(user) || adminToken !== null;

    useEffect(() => {
        alive.current = true;
        return () => {
            alive.current = false;
            // The admin token only lives while this screen does.
            tokenRef.current = null;
            void deviceApi.cancel();
        };
    }, [deviceApi]);

    useEffect(() => {
        let live = true;
        void (async () => {
            const [cfg, type]: [DevicePrinterConfig | null, DeviceType | null] = await Promise.all([printService.config(), sessions.deviceType()]);
            if (!live) return;
            setConfig(cfg);
            if (cfg) {
                setAddress(cfg.address);
                setRole(cfg.role);
                setCodePage(cfg.codePage);
            } else {
                setRole(type === 'KITCHEN_TABLET' ? 'COCINA' : 'SALON');
            }
            setLoaded(true);
        })();
        return () => {
            live = false;
        };
    }, [printService, sessions]);

    const loadDevices = useCallback(async () => {
        setNote(null);
        try {
            // The permission is asked here and on save, never by the transport.
            const { granted } = await plugin.requestPermission();
            if (!alive.current) return;
            if (!granted) {
                setDevices(null);
                setNote({ kind: 'error', text: printerErrorMessage('permission') });
                return;
            }
            const { devices: list } = await plugin.listBonded();
            if (alive.current) setDevices(list);
        } catch {
            if (alive.current) setNote({ kind: 'error', text: 'No se pudieron leer las impresoras emparejadas' });
        }
    }, [plugin]);

    useEffect(() => {
        if (editing) void loadDevices();
    }, [editing, loadDevices]);

    function dropAdmin() {
        tokenRef.current = null;
        setAdminToken(null);
        void deviceApi.cancel();
    }

    function back() {
        dropAdmin();
        onBack();
    }

    async function printTest() {
        if (busy) return;
        setBusy(true);
        setNote(null);
        try {
            await printService.printTest();
            if (alive.current) setNote({ kind: 'ok', text: 'Prueba enviada' });
        } catch (e) {
            if (alive.current) setNote({ kind: 'error', text: printMessage(e) });
        } finally {
            if (alive.current) setBusy(false);
        }
    }

    async function resolveBranch(): Promise<number | null> {
        if (user.branchId != null) return user.branchId;
        return sessions.branchId();
    }

    /** Server call with the admin's token when there is one, else the session's own (a user who manages printers). */
    async function enableAutoPrint(branchId: number, reset = false) {
        await http.post(ENABLE_PATH, reset ? { branchId, reset: true } : { branchId }, adminToken ? { headers: { Authorization: `Bearer ${adminToken}` } } : undefined);
    }

    function enableError(e: unknown): string {
        return httpStatus(e) === 403 ? 'Sin permiso para activar la impresión automática' : 'No se pudo activar la impresión automática';
    }

    async function save() {
        if (busy) return;
        const picked = devices?.find((d) => d.address === address) ?? (config && config.address === address ? { name: config.name, address } : null);
        if (!picked) {
            setNote({ kind: 'error', text: 'Elige una impresora' });
            return;
        }
        setBusy(true);
        setNote(null);
        try {
            const { granted } = await plugin.requestPermission();
            if (!granted) {
                setNote({ kind: 'error', text: printerErrorMessage('permission') });
                return;
            }
            // Enabling resets the auto-print start point: only when this tablet becomes the kitchen printer.
            if (role === 'COCINA' && config?.role !== 'COCINA') {
                const branchId = await resolveBranch();
                if (branchId == null) {
                    setNote({ kind: 'error', text: 'No se pudo determinar la sucursal de este dispositivo' });
                    return;
                }
                try {
                    await enableAutoPrint(branchId);
                } catch (e) {
                    setNote({ kind: 'error', text: enableError(e) });
                    return;
                }
            }
            const next: DevicePrinterConfig = { address: picked.address, name: picked.name, role, codePage, codePageIndex: DEFAULT_CODEPAGE_INDEX[codePage] };
            await sessions.savePrinterConfig(next);
            if (alive.current) {
                setConfig(next);
                // The authorization was for this change only.
                if (!mayManage(user)) dropAdmin();
                setNote({ kind: 'ok', text: 'Guardado' });
            }
        } catch {
            if (alive.current) setNote({ kind: 'error', text: 'No se pudo guardar la impresora' });
        } finally {
            if (alive.current) setBusy(false);
        }
    }

    async function restartAuto() {
        setConfirmReset(false);
        if (busy) return;
        setBusy(true);
        setNote(null);
        try {
            const branchId = await resolveBranch();
            if (branchId == null) {
                setNote({ kind: 'error', text: 'No se pudo determinar la sucursal de este dispositivo' });
                return;
            }
            await enableAutoPrint(branchId, true);
            if (alive.current) setNote({ kind: 'ok', text: 'Impresión automática reiniciada' });
        } catch (e) {
            if (alive.current) setNote({ kind: 'error', text: enableError(e) });
        } finally {
            if (alive.current) setBusy(false);
        }
    }

    if (authorizing) {
        return (
            <AdminAuthorize
                api={deviceApi}
                keepSession
                hint="Solo para cambiar la impresora de este dispositivo."
                onAuthorized={(admin, token) => {
                    if (!mayManage(admin)) {
                        void deviceApi.cancel();
                        setAuthorizing(false);
                        setNote({ kind: 'error', text: 'Este usuario no puede cambiar la impresora' });
                        return;
                    }
                    tokenRef.current = token;
                    setAdminToken(token);
                    setAuthorizing(false);
                }}
                onCancel={() => setAuthorizing(false)}
            />
        );
    }

    return (
        <main>
            <ScreenHeader title="Impresora" onBack={back} />
            <div className="form" style={{ padding: 16 }}>
                {loaded && (
                    <p style={{ margin: 0 }}>
                        {config ? `${config.name} · ${config.role === 'COCINA' ? 'Cocina' : 'Salón'} · ${config.codePage}` : 'Sin impresora configurada'}
                    </p>
                )}
                {note && <p className={note.kind === 'error' ? 'error' : 'muted'} role={note.kind === 'error' ? 'alert' : 'status'} style={{ margin: 0 }}>{note.text}</p>}

                {editing && (
                    <>
                        <fieldset style={{ border: 0, padding: 0, margin: 0 }}>
                            <legend className="muted">Impresoras emparejadas</legend>
                            {devices?.length === 0 && <p className="muted">No hay impresoras emparejadas. Empareja la impresora en los ajustes de Bluetooth del equipo.</p>}
                            {devices?.map((d) => (
                                <label key={d.address} className="dev-opt" style={{ flexDirection: 'row', alignItems: 'center', gap: 12, marginBottom: 8 }}>
                                    <input type="radio" name="printer" checked={address === d.address} onChange={() => setAddress(d.address)} />
                                    <span><b>{d.name}</b> {d.address}</span>
                                </label>
                            ))}
                            <button type="button" className="btn" onClick={() => void loadDevices()}>Actualizar lista</button>
                        </fieldset>
                        <label className="field">Rol
                            <select value={role} onChange={(e) => setRole(e.target.value as Role)}>
                                <option value="SALON">Salón (cuentas y facturas)</option>
                                <option value="COCINA">Cocina (comandas automáticas)</option>
                            </select>
                        </label>
                        <label className="field">Página de códigos
                            <select value={codePage} onChange={(e) => setCodePage(e.target.value as CodePage)}>
                                {CODE_PAGES.map((p) => <option key={p} value={p}>{p}</option>)}
                            </select>
                        </label>
                        <button type="button" className="btn btn-primary" disabled={busy || !address} onClick={() => void save()}>Guardar</button>
                        {config?.role === 'COCINA' && !confirmReset && (
                            <button type="button" className="btn" disabled={busy} onClick={() => setConfirmReset(true)}>Reiniciar impresión automática</button>
                        )}
                        {config?.role === 'COCINA' && confirmReset && (
                            <div role="alertdialog" aria-label="Confirmar reinicio" className="form">
                                <p style={{ margin: 0 }}>Las comandas pendientes anteriores a este momento no se imprimirán.</p>
                                <button type="button" className="btn btn-primary" disabled={busy} onClick={() => void restartAuto()}>Confirmar reinicio</button>
                                <button type="button" className="btn" onClick={() => setConfirmReset(false)}>Cancelar</button>
                            </div>
                        )}
                    </>
                )}

                {config && <button type="button" className="btn" disabled={busy} onClick={() => void printTest()}>Imprimir prueba</button>}
                {!editing && <button type="button" className="btn" onClick={() => { setNote(null); setAuthorizing(true); }}>Cambiar (administrador)</button>}
            </div>
        </main>
    );
}
