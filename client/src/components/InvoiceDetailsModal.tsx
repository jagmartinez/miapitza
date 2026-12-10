import { useEffect, useState } from 'react';
import { Printer, Save } from 'lucide-react';
import { Button, Field, FormGrid, FullScreenModal, Input, Switch } from '@/ui';
import { invoicesAPI } from '../services/api';
import { useAppToast } from '../context/ToastContext';
import { getApiErrorMessage } from '../utils/apiError';
import {
    renderInvoiceHtml, snapshotFromResponse, writeAndPrint, type PrintableInvoiceSnapshot,
} from '../utils/invoicePrint';
import type { InvoiceDetailsInput } from '../types';
import {
    DEFAULT_CUSTOMER_NAME, DEFAULT_TAX_ID_TYPE, INVOICE_NAME_MAX, INVOICE_TAX_ID_MAX, invoiceDetailsError,
} from './payment/invoiceDetails';

/** Factura cuyos datos de cliente se enmiendan: la de la orden o la de un comensal. */
export type InvoiceDetailsTarget =
    | { kind: 'ORDER'; orderId: number; invoiceNumber: string }
    | { kind: 'SPLIT'; splitInvoiceId: number; invoiceNumber: string; payerName?: string };

interface Props {
    target: InvoiceDetailsTarget | null;
    onClose: () => void;
    /** Tras guardar, para refrescar la vista que abrió el modal. */
    onSaved?: () => void;
}

interface Draft {
    customerName: string;
    customerTaxId: string;
    customerTaxIdType: string;
    summary: boolean;
}

const EMPTY_DRAFT: Draft = { customerName: '', customerTaxId: '', customerTaxIdType: DEFAULT_TAX_ID_TYPE, summary: false };

/**
 * Enmienda nombre/razón social, RUC y "Consumo de restaurante" de una factura emitida
 * (nunca montos ni número). La reimpresión es opcional y sólo ocurre tras guardar con éxito.
 */
export default function InvoiceDetailsModal({ target, onClose, onSaved }: Props) {
    const { success: showSuccess, error: showError, warning: showWarning } = useAppToast();
    const [draft, setDraft] = useState<Draft>(EMPTY_DRAFT);
    const [initial, setInitial] = useState<Draft>(EMPTY_DRAFT);
    const [summaryForced, setSummaryForced] = useState(false);
    const [loading, setLoading] = useState(false);
    const [saving, setSaving] = useState(false);

    useEffect(() => {
        if (!target) return;
        let cancelled = false;
        setDraft(EMPTY_DRAFT);
        setInitial(EMPTY_DRAFT);
        setSummaryForced(false);
        setLoading(true);
        const request = target.kind === 'ORDER'
            ? invoicesAPI.getData(target.orderId)
            : invoicesAPI.getSplit(target.splitInvoiceId);
        request
            .then((res) => {
                if (cancelled) return;
                const snapshot = snapshotFromResponse(res.data?.data) as Partial<PrintableInvoiceSnapshot> | null;
                // Comensal sin ítems asignables (evenly/by-amount): una línea sintética sin orderItemId → SUMMARY forzado.
                const forced = target.kind === 'SPLIT'
                    && Array.isArray(snapshot?.items)
                    && snapshot.items.length > 0
                    && snapshot.items.every((item) => !item?.orderItemId);
                // "Consumidor Final" es el valor por defecto del server, no un nombre capturado.
                const storedName = snapshot?.customerName?.trim() || '';
                const next: Draft = {
                    customerName: storedName.toLowerCase() === DEFAULT_CUSTOMER_NAME.toLowerCase() ? '' : storedName,
                    customerTaxId: snapshot?.customerRuc || '',
                    customerTaxIdType: snapshot?.customerTaxIdType || DEFAULT_TAX_ID_TYPE,
                    summary: forced || snapshot?.displayMode === 'SUMMARY',
                };
                setSummaryForced(forced);
                setDraft(next);
                setInitial(next);
            })
            .catch((err) => {
                if (cancelled) return;
                showError(getApiErrorMessage(err, 'No se pudieron cargar los datos de la factura.'));
                onClose();
            })
            .finally(() => {
                if (!cancelled) setLoading(false);
            });
        return () => { cancelled = true; };
        // eslint-disable-next-line react-hooks/exhaustive-deps
    }, [target]);

    const dirty = JSON.stringify(draft) !== JSON.stringify(initial);

    const save = async (print: boolean) => {
        if (!target) return;
        const customerName = draft.customerName.trim();
        const customerTaxId = draft.customerTaxId.trim();
        const problem = invoiceDetailsError(draft);
        if (problem) {
            showWarning(problem);
            return;
        }
        const body: InvoiceDetailsInput = {
            customerName,
            customerTaxId,
            customerTaxIdType: customerTaxId ? draft.customerTaxIdType.trim() || DEFAULT_TAX_ID_TYPE : '',
            displayMode: draft.summary ? 'SUMMARY' : 'DETAILED',
        };
        setSaving(true);
        try {
            const res = target.kind === 'ORDER'
                ? await invoicesAPI.updateDetails(target.orderId, body)
                : await invoicesAPI.updateSplitDetails(target.splitInvoiceId, body);
            if (!print) {
                showSuccess(`Datos de la factura ${target.invoiceNumber} actualizados.`);
            } else {
                // Se imprime sólo con el cambio ya guardado. Si el navegador bloquea la ventana, el dato
                // queda guardado igual y el ticket se reimprime desde la lista.
                const ticketWindow = window.open('', '_blank');
                try {
                    if (!ticketWindow) throw new Error('blocked');
                    writeAndPrint(ticketWindow, renderInvoiceHtml(snapshotFromResponse(res.data?.data)));
                    showSuccess(`Datos de la factura ${target.invoiceNumber} actualizados.`);
                } catch {
                    if (ticketWindow && !ticketWindow.closed) ticketWindow.close();
                    showWarning('Datos actualizados, pero no se pudo abrir el ticket. Usa «Imprimir ticket».');
                }
            }
            onSaved?.();
            onClose();
        } catch (err) {
            showError(getApiErrorMessage(err, 'No se pudieron actualizar los datos de la factura.'));
        } finally {
            setSaving(false);
        }
    };

    const subtitle = target?.kind === 'SPLIT' && target.payerName
        ? `${/^comensal\b/i.test(target.payerName) ? '' : 'Comensal '}${target.payerName}. Los montos y el número no cambian.`
        : 'Los montos y el número no cambian.';

    return (
        <FullScreenModal
            isOpen={target !== null}
            size="compact"
            onClose={saving ? () => undefined : onClose}
            title={`Editar datos de factura ${target?.invoiceNumber ?? ''}`}
            subtitle={subtitle}
            dirty={dirty && !saving}
            footer={({ requestClose }) => (
                <>
                    <Button variant="ghost" onClick={requestClose} disabled={saving}>Cancelar</Button>
                    <Button variant="secondary" icon={Printer} onClick={() => void save(true)} disabled={saving || loading || !dirty}>
                        Guardar e imprimir
                    </Button>
                    <Button variant="primary" icon={Save} onClick={() => void save(false)} loading={saving} disabled={saving || loading || !dirty}>
                        {saving ? 'Guardando…' : 'Guardar'}
                    </Button>
                </>
            )}
        >
            {loading ? (
                <p role="status">Cargando datos de la factura…</p>
            ) : (
                <FormGrid>
                    <Field label="Nombre o razón social" htmlFor="invoice-details-name">
                        <Input
                            id="invoice-details-name"
                            value={draft.customerName}
                            maxLength={INVOICE_NAME_MAX}
                            disabled={saving}
                            placeholder="Consumidor final"
                            onChange={(event) => setDraft((current) => ({ ...current, customerName: event.target.value }))}
                            autoFocus
                        />
                    </Field>
                    <Field label="RUC / identificación" htmlFor="invoice-details-tax-id" hint="Vacío = consumidor final" error={invoiceDetailsError(draft) ?? undefined}>
                        <Input
                            id="invoice-details-tax-id"
                            value={draft.customerTaxId}
                            maxLength={INVOICE_TAX_ID_MAX}
                            disabled={saving}
                            onChange={(event) => setDraft((current) => ({ ...current, customerTaxId: event.target.value }))}
                        />
                    </Field>
                    <Field label="Tipo de identificación" htmlFor="invoice-details-tax-id-type">
                        <Input
                            id="invoice-details-tax-id-type"
                            value={draft.customerTaxIdType}
                            maxLength={50}
                            disabled={saving || !draft.customerTaxId.trim()}
                            placeholder="RUC"
                            onChange={(event) => setDraft((current) => ({ ...current, customerTaxIdType: event.target.value }))}
                        />
                    </Field>
                    <Field
                        label="Detalle impreso"
                        htmlFor="invoice-details-summary"
                        hint={summaryForced
                            ? 'Esta factura de comensal no tiene productos asignados; siempre se imprime como consumo.'
                            : 'Imprime una sola línea por el subtotal; totales, IVA y propina no cambian.'}
                    >
                        <Switch
                            id="invoice-details-summary"
                            label="Consumo de restaurante"
                            checked={draft.summary}
                            disabled={saving || summaryForced}
                            onChange={(checked) => setDraft((current) => ({ ...current, summary: checked }))}
                        />
                    </Field>
                </FormGrid>
            )}
        </FullScreenModal>
    );
}
