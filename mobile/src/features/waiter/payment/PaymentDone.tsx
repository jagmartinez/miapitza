import { useRef, useState } from 'react';
import { getApiErrorMessage } from '@web/utils/apiError';
import { isAmbiguousMutationFailure } from '@web/utils/idempotency';
import { useOnline } from '../../../data/useOnline';
import type { DinerInvoice } from '../../../data/waiterApi';
import { printOut, type PrintOut } from '../../print/printOut';
import { money } from '../order/orderModel';

export interface DoneData {
    tableLabel: string;
    invoiceNumber: string | null;
    /** Server text when the payment is committed but the fiscal invoice must be retried. */
    invoiceError: string | null;
    /** One fiscal invoice per diner when the order was settled per diner (then `invoiceNumber` is null). */
    dinerInvoices?: DinerInvoice[];
    methods: string;
    change: number;
}

/** How to get the fiscal invoice PDF of this payment (present only for a user who may view invoices). */
export interface InvoiceSource {
    load: () => Promise<Blob>;
    fileName: string;
}

/** How to get the PDF of one diner invoice (present only for a user who may view invoices). */
export interface DinerInvoiceSource {
    load: (splitInvoiceId: number) => Promise<Blob>;
}

type Share = 'print' | 'send' | { diner: DinerInvoice };
const shareKey = (kind: Share) => (typeof kind === 'string' ? kind : `diner-${kind.diner.splitInvoiceId}`);

export function PaymentDone({ data, onFinish, onSurvey, invoice, dinerInvoice, printer = printOut }: { data: DoneData; onFinish: () => void; /** Hands the tablet to the customer for the locked survey. */ onSurvey?: () => void; invoice?: InvoiceSource; dinerInvoice?: DinerInvoiceSource; printer?: Pick<PrintOut, 'sharePdf'> }) {
    const online = useOnline();
    const [busy, setBusy] = useState<string | null>(null);
    const [failure, setFailure] = useState<{ text: string; retry: Share | null } | null>(null);
    const busyRef = useRef(false);
    const canShare = !!invoice && !!data.invoiceNumber && !data.invoiceError;
    const diners = data.invoiceError ? [] : (data.dinerInvoices ?? []);
    const canShareDiners = !!dinerInvoice && !data.invoiceNumber;

    /** One action at a time: a double tap shares once. Download and share failures are told apart so the cashier knows what to retry. */
    const share = async (kind: Share) => {
        const source = typeof kind === 'string' ? (invoice ? { load: invoice.load, fileName: invoice.fileName } : null) : dinerInvoice ? { load: () => dinerInvoice.load(kind.diner.splitInvoiceId), fileName: `factura-${kind.diner.number}.pdf` } : null;
        if (!source || busyRef.current) return;
        busyRef.current = true;
        setBusy(shareKey(kind));
        setFailure(null);
        let blob: Blob;
        try {
            blob = await source.load();
        } catch (cause) {
            // Network / timeout / 5xx: try again. A definitive answer (403, 404...) says why in Spanish and offers nothing to retry.
            const again = isAmbiguousMutationFailure(cause);
            setFailure({ text: again ? 'No se pudo descargar la factura. Revisa la conexión e inténtalo de nuevo.' : `No se pudo descargar la factura. ${getApiErrorMessage(cause)}`, retry: again ? kind : null });
            busyRef.current = false;
            setBusy(null);
            return;
        }
        try {
            await printer.sharePdf(blob, source.fileName);
        } catch {
            setFailure({ text: 'No se pudo compartir la factura. Inténtalo de nuevo.', retry: kind });
        } finally {
            busyRef.current = false;
            setBusy(null);
        }
    };

    return (
        <main className="pay-done" data-testid="payment-done" aria-label="Cobro confirmado">
            <div className="pay-done-check" aria-hidden="true">
                ✓
            </div>
            <h1>{`${data.tableLabel} cobrada`}</h1>
            {data.invoiceError ? (
                <p className="pay-done-notice" role="status">
                    {`Pago confirmado, pero la factura fiscal debe reintentarse: ${data.invoiceError}`}
                </p>
            ) : data.invoiceNumber ? (
                <p className="muted">{`Factura ${data.invoiceNumber}`}</p>
            ) : diners.length > 0 ? (
                <ul className="pay-done-diners" aria-label="Facturas por comensal">
                    {diners.map((d) => (
                        <li key={d.splitInvoiceId}>
                            <span className="muted">{`Factura ${d.number}${d.payerName ? ` · ${d.payerName}` : ''}`}</span>
                            {canShareDiners && (
                                <button type="button" className="btn" aria-label={`Compartir factura ${d.number}`} disabled={busy !== null || !online} onClick={() => void share({ diner: d })}>
                                    {busy === shareKey({ diner: d }) ? 'Abriendo…' : 'Compartir'}
                                </button>
                            )}
                        </li>
                    ))}
                    {canShareDiners && !online && <li className="muted">Requiere conexión</li>}
                </ul>
            ) : null}
            {data.methods && <p className="muted">{data.methods}</p>}
            {data.change > 0 && (
                <div className="pay-done-change">
                    <span className="muted">Cambio a entregar</span>
                    <strong>{money(data.change)}</strong>
                </div>
            )}
            {canShare && (
                <div className="pay-done-share">
                    <button type="button" className="btn" disabled={busy !== null || !online} onClick={() => void share('print')}>
                        Imprimir
                    </button>
                    <button type="button" className="btn" disabled={busy !== null || !online} onClick={() => void share('send')}>
                        Enviar
                    </button>
                    {!online && <span className="muted">Requiere conexión</span>}
                </div>
            )}
            {failure && (
                <p className="error" role="alert">
                    {failure.text}{' '}
                    {failure.retry && (
                        <button type="button" className="btn" disabled={busy !== null || !online} onClick={() => void share(failure.retry!)}>
                            Reintentar
                        </button>
                    )}
                </p>
            )}
            {onSurvey && (
                <button type="button" className="btn pay-survey" onClick={onSurvey}>
                    Pedir opinión
                </button>
            )}
            <button type="button" className="btn btn-primary pay-charge" onClick={onFinish}>
                Liberar mesa y volver
            </button>
        </main>
    );
}
