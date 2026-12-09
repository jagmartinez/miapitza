import { useState } from 'react';
import { Printer, Link2 } from 'lucide-react';
import { AppSelect, Badge, Button, Field, FormGrid, FormSection, PageContent, PageHeader } from '@/ui';
import './PrinterSettings.css';
import { useAuth } from '../hooks/useAuth';
import { canManagePrinters } from '../utils/authz';
import { usePrintService } from '../printing/usePrintService';
import { PrinterError } from '../printing/transport';
import { kitchenPrintAPI } from '../services/api';
import { getApiErrorMessage } from '../utils/apiError';
import { useConfirmDialog } from '../context/ConfirmContext';
import { CODE_PAGES, defaultPrinterConfig, type PrinterRole } from '../printing/webPrinterConfig';
import { DEFAULT_CODEPAGE_INDEX, type CodePage } from '../printing/escpos';

type Note = { kind: 'error' | 'ok'; text: string };

const ROLE_OPTIONS = [
    { value: 'SALON' as PrinterRole, label: 'Salón (cuentas y facturas)' },
    { value: 'COCINA' as PrinterRole, label: 'Cocina (comandas)' },
];
const PAGE_OPTIONS = CODE_PAGES.map((p) => ({ value: p, label: p }));
const roleLabel = (r: PrinterRole) => (r === 'COCINA' ? 'Cocina' : 'Salón');

export default function PrinterSettings() {
    const { user } = useAuth();
    const { supported, paired, config, saveConfig, pair, printTest } = usePrintService();
    const canManage = canManagePrinters(user);
    const { confirm } = useConfirmDialog();
    const [note, setNote] = useState<Note | null>(null);
    const [busy, setBusy] = useState(false);
    const [role, setRole] = useState<PrinterRole>(config?.role ?? 'SALON');
    const [codePage, setCodePage] = useState<CodePage>(config?.codePage ?? 'CP850');

    if (!supported) {
        return (
            <PageContent>
                <PageHeader title="Impresora" description="Impresión por Bluetooth desde el navegador" />
                <p className="printer-settings__note is-error" role="alert">Esta función necesita Chrome o Edge abierto sobre HTTPS. Abre el sistema desde ese navegador o usa la app de Android.</p>
            </PageContent>
        );
    }

    const fail = (e: unknown, fallback: string) =>
        setNote({ kind: 'error', text: e instanceof PrinterError ? e.message : fallback });

    // Se llama directo desde el clic: requestPort exige gesto del usuario.
    const handlePair = async () => {
        setNote(null);
        try {
            await pair();
        } catch (e) {
            fail(e, 'No se pudo emparejar la impresora');
        }
    };

    const branchId = user?.branchId ?? config?.branchId ?? null;

    const handleSave = async () => {
        if (busy) return;
        setNote(null);
        // Al guardar como COCINA se activa la impresión automática de la sucursal (el servidor es idempotente).
        if (role === 'COCINA') {
            if (branchId == null) {
                setNote({ kind: 'error', text: 'No se pudo determinar la sucursal de este dispositivo' });
                return;
            }
            setBusy(true);
            try {
                await kitchenPrintAPI.enableAutoPrint(branchId);
            } catch (e) {
                setNote({ kind: 'error', text: getApiErrorMessage(e, 'No se pudo activar la impresión automática') });
                return;
            } finally {
                setBusy(false);
            }
        }
        saveConfig({ ...(config ?? defaultPrinterConfig(branchId)), branchId: config?.branchId ?? branchId, role, codePage, codePageIndex: DEFAULT_CODEPAGE_INDEX[codePage] });
        setNote({ kind: 'ok', text: 'Guardado' });
    };

    const handleRestartAuto = async () => {
        if (busy) return;
        if (branchId == null) {
            setNote({ kind: 'error', text: 'No se pudo determinar la sucursal de este dispositivo' });
            return;
        }
        if (!(await confirm('Las comandas pendientes anteriores a este momento no se imprimirán.', { variant: 'warning' }))) return;
        setBusy(true);
        setNote(null);
        try {
            await kitchenPrintAPI.enableAutoPrint(branchId, true);
            setNote({ kind: 'ok', text: 'Impresión automática reiniciada' });
        } catch (e) {
            setNote({ kind: 'error', text: getApiErrorMessage(e, 'No se pudo reiniciar la impresión automática') });
        } finally {
            setBusy(false);
        }
    };

    const handleTest = async () => {
        if (busy) return;
        setBusy(true);
        setNote(null);
        try {
            await printTest();
            setNote({ kind: 'ok', text: 'Prueba enviada' });
        } catch (e) {
            fail(e, 'No se pudo imprimir');
        } finally {
            setBusy(false);
        }
    };

    return (
        <PageContent>
            <PageHeader
                title="Impresora"
                description={
                    <span className="printer-settings__status">
                        <Badge tone={paired ? 'success' : 'neutral'} dot>{paired ? 'Impresora emparejada' : 'Sin impresora emparejada'}</Badge>
                        <span>{config ? `${roleLabel(config.role)} · ${config.codePage}` : 'Sin configurar'}</span>
                    </span>
                }
                actions={
                    <>
                        {canManage && <Button variant="secondary" icon={Link2} onClick={() => void handlePair()}>{paired ? 'Cambiar impresora' : 'Emparejar impresora'}</Button>}
                        <Button icon={Printer} loading={busy} disabled={!paired || !config} onClick={() => void handleTest()}>Imprimir prueba</Button>
                        {canManage && <Button variant="primary" onClick={() => void handleSave()} disabled={!paired || busy}>Guardar</Button>}
                    </>
                }
            />
            {note && <p className={`printer-settings__note is-${note.kind}`} role={note.kind === 'error' ? 'alert' : 'status'}>{note.text}</p>}

            {canManage ? (
                <FormSection
                    title="Uso de esta impresora"
                    description="Salón imprime cuentas, facturas y cierres; Cocina imprime comandas y avisos automáticamente."
                    actions={config?.role === 'COCINA'
                        ? <Button variant="secondary" onClick={() => void handleRestartAuto()} disabled={busy}>Reiniciar impresión automática</Button>
                        : undefined}
                >
                    <FormGrid>
                        <Field label="Rol" htmlFor="printer-role">
                            <AppSelect inputId="printer-role" options={ROLE_OPTIONS} value={role} onChange={(v) => v && setRole(v)} isSearchable={false} />
                        </Field>
                        <Field label="Página de códigos" htmlFor="printer-codepage">
                            <AppSelect inputId="printer-codepage" options={PAGE_OPTIONS} value={codePage} onChange={(v) => v && setCodePage(v)} isSearchable={false} />
                        </Field>
                    </FormGrid>
                </FormSection>
            ) : (
                <p className="printer-settings__muted">Solo un administrador puede cambiar la impresora.</p>
            )}
        </PageContent>
    );
}
