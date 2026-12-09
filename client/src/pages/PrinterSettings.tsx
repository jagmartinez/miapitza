import { useState } from 'react';
import { Printer, Link2 } from 'lucide-react';
import { AppSelect, Button, Field, FormGrid, PageContent, PageHeader } from '@/ui';
import { useAuth } from '../hooks/useAuth';
import { canManagePrinters } from '../utils/authz';
import { usePrintService } from '../printing/usePrintService';
import { PrinterError, printerErrorMessage } from '../printing/transport';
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
    const [note, setNote] = useState<Note | null>(null);
    const [busy, setBusy] = useState(false);
    const [role, setRole] = useState<PrinterRole>(config?.role ?? 'SALON');
    const [codePage, setCodePage] = useState<CodePage>(config?.codePage ?? 'CP850');

    if (!supported) {
        return (
            <PageContent>
                <PageHeader title="Impresora" description="Impresión por Bluetooth desde el navegador" />
                <p role="alert">Esta función necesita Chrome o Edge abierto sobre HTTPS. Abre el sistema desde ese navegador o usa la app de Android.</p>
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

    const handleSave = () => {
        saveConfig({ ...(config ?? defaultPrinterConfig(user?.branchId ?? null)), role, codePage, codePageIndex: DEFAULT_CODEPAGE_INDEX[codePage] });
        setNote({ kind: 'ok', text: 'Guardado' });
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
            <PageHeader title="Impresora" description="Impresión por Bluetooth desde el navegador" />
            <p>
                {paired ? 'Impresora emparejada' : printerErrorMessage('not-configured')}
                {config ? ` · ${roleLabel(config.role)} · ${config.codePage}` : ' · Sin configurar'}
            </p>
            {note && <p role={note.kind === 'error' ? 'alert' : 'status'}>{note.text}</p>}

            {canManage && (
                <FormGrid>
                    <Field label="Rol" htmlFor="printer-role">
                        <AppSelect inputId="printer-role" options={ROLE_OPTIONS} value={role} onChange={(v) => v && setRole(v)} isSearchable={false} />
                    </Field>
                    <Field label="Página de códigos" htmlFor="printer-codepage">
                        <AppSelect inputId="printer-codepage" options={PAGE_OPTIONS} value={codePage} onChange={(v) => v && setCodePage(v)} isSearchable={false} />
                    </Field>
                </FormGrid>
            )}

            <div style={{ display: 'flex', gap: 12, flexWrap: 'wrap', marginTop: 16 }}>
                {canManage && <Button variant="secondary" icon={Link2} onClick={() => void handlePair()}>{paired ? 'Cambiar impresora' : 'Emparejar impresora'}</Button>}
                {canManage && <Button variant="primary" onClick={handleSave} disabled={!paired}>Guardar</Button>}
                <Button icon={Printer} loading={busy} disabled={!paired || !config} onClick={() => void handleTest()}>Imprimir prueba</Button>
            </div>
            {!canManage && <p>Solo un administrador puede cambiar la impresora.</p>}
        </PageContent>
    );
}
