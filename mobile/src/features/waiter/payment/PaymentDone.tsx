import { useEffect, useRef, useState } from 'react';
import { PrinterError, printerErrorMessage } from '@web/printing/transport';
import type { PrintableInvoiceSnapshot } from '@web/utils/invoicePrint';
import { getApiErrorMessage } from '@web/utils/apiError';
import { isAmbiguousMutationFailure } from '@web/utils/idempotency';
import { useOnline } from '../../../data/useOnline';
import type { DinerInvoice } from '../../../data/waiterApi';
import { printOut, PrinterUnavailable, type PrintOut } from '../../print/printOut';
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
    /** The printable factura the payment answer brought: printing it needs no `invoices.view`. */
    snapshot?: PrintableInvoiceSnapshot | null;
}

/** How to get the fiscal invoice of this payment: the PDF only for a user who may view invoices; the snapshot to print. */
export interface InvoiceSource {
    load?: () => Promise<Blob>;
    fileName: string;
    /** The printable snapshot, for the Bluetooth printer. Without it only the PDF is offered. */
    loadSnapshot?: () => Promise<PrintableInvoiceSnapshot>;
}

/** How to get the PDF of one diner invoice (present only for a user who may view invoices). */
export interface DinerInvoiceSource {
    load: (splitInvoiceId: number) => Promise<Blob>;
}

/** Invoices already auto-printed in this app session: a remount of the screen never prints the same factura twice on its own. */
const autoPrinted = new Set<string>();
/** Test helper. */
export function resetAutoPrinted(): void {
    autoPrinted.clear();
}

/** No printer on this tablet: the PDF flow of always applies, silently. */
const noPrinter = (cause: unknown) => cause instanceof PrinterUnavailable || (cause instanceof PrinterError && cause.kind === 'not-configured');

type Share = 'print' | 'send' | { diner: DinerInvoice };
const shareKey = (kind: Share) => (typeof kind === 'string' ? kind : `diner-${kind.diner.splitInvoiceId}`);

export function PaymentDone({ data, onFinish, onSurvey, invoice, dinerInvoice, printer = printOut }: { data: DoneData; onFinish: () => void; /** Hands the tablet to the customer for the locked survey. */ onSurvey?: () => void; invoice?: InvoiceSource; dinerInvoice?: DinerInvoiceSource; printer?: Pick<PrintOut, 'sharePdf'> & Partial<Pick<PrintOut, 'printInvoice'>> }) {
    const online = useOnline();
    const [busy, setBusy] = useState<string | null>(null);
    const [failure, setFailure] = useState<{ text: string; retry: Share | null } | null>(null);
    const busyRef = useRef(false);
    const hasInvoice = !!invoice && !!data.invoiceNumber && !data.invoiceError;
    const canShare = hasInvoice && !!invoice?.load;
    const diners = data.invoiceError ? [] : (data.dinerInvoices ?? []);
    const canShareDiners = !!dinerInvoice && !data.invoiceNumber;
    const [printWarning, setPrintWarning] = useState<string | null>(null);
    const [printed, setPrinted] = useState(false);
    const autoRef = useRef(false);
    const canPrint = hasInvoice && !!invoice?.loadSnapshot && !!printer.printInvoice;
    /** Why a factura that exists cannot come out of this tablet (never silent). */
    const [noPrintReason, setNoPrintReason] = useState<string | null>(null);
    const noPrinterText = 'Esta tablet no tiene impresora configurada: configúrala en Impresora o imprime la factura desde caja.';

    /** Bluetooth print of the factura. Resolves 'no-printer' when there is none; a failure becomes a warning, never an error of the payment. */
    const printBluetooth = async (): Promise<'printed' | 'no-printer' | 'failed'> => {
        if (!canPrint || !invoice?.loadSnapshot || !printer.printInvoice) return 'no-printer';
        try {
            await printer.printInvoice(invoice.loadSnapshot, 'factura');
            setPrinted(true);
            setNoPrintReason(null);
            setPrintWarning(null);
            return 'printed';
        } catch (cause) {
            if (noPrinter(cause)) return 'no-printer';
            setPrintWarning(cause instanceof PrinterError ? `No se pudo imprimir la factura: ${printerErrorMessage(cause.kind)}.` : 'No se pudo imprimir la factura. Revisa la conexión e inténtalo de nuevo.');
            return 'failed';
        }
    };

    /** The payment is already done: print once on arrival, without blocking anything. */
    useEffect(() => {
        if (!canPrint || autoRef.current) return;
        autoRef.current = true;
        const key = data.invoiceNumber ?? '';
        if (autoPrinted.has(key)) return;
        autoPrinted.add(key);
        busyRef.current = true;
        setBusy('print');
        void printBluetooth()
            .then((result) => {
                if (result === 'no-printer') setNoPrintReason(noPrinterText);
            })
            .finally(() => {
                busyRef.current = false;
                setBusy(null);
            });
        // eslint-disable-next-line react-hooks/exhaustive-deps
    }, [canPrint]);

    const retryPrint = async () => {
        if (busyRef.current) return;
        busyRef.current = true;
        setBusy('print');
        setPrintWarning(null);
        try {
            await printBluetooth();
        } finally {
            busyRef.current = false;
            setBusy(null);
        }
    };

    const printNow = async () => {
        if (busyRef.current) return;
        if (canPrint) {
            busyRef.current = true;
            setBusy('print');
            setFailure(null);
            let result: Awaited<ReturnType<typeof printBluetooth>>;
            try {
                result = await printBluetooth();
            } finally {
                busyRef.current = false;
                setBusy(null);
            }
            if (result !== 'no-printer') return;
            if (!canShare) {
                setNoPrintReason(noPrinterText);
                return;
            }
        }
        await share('print');
    };

    const sharePrevious = () => {
        setPrintWarning(null);
        void share('send');
    };

    /** One action at a time: a double tap shares once. Download and share failures are told apart so the cashier knows what to retry. */
    const share = async (kind: Share) => {
        const source = typeof kind === 'string' ? (invoice?.load ? { load: invoice.load, fileName: invoice.fileName } : null) : dinerInvoice ? { load: () => dinerInvoice.load(kind.diner.splitInvoiceId), fileName: `factura-${kind.diner.number}.pdf` } : null;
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
            {(canShare || canPrint) && (
                <div className="pay-done-share">
                    <button type="button" className="btn" disabled={busy !== null || (!online && !data.snapshot)} onClick={() => void printNow()}>
                        Imprimir
                    </button>
                    {canShare && (
                        <button type="button" className="btn" disabled={busy !== null || !online} onClick={() => void share('send')}>
                            Enviar
                        </button>
                    )}
                    {!online && !data.snapshot && <span className="muted">Requiere conexión</span>}
                </div>
            )}
            {data.invoiceNumber && !data.invoiceError && !canShare && !canPrint && (
                <p className="pay-done-notice" role="status">
                    No se puede imprimir la factura desde esta tablet con este usuario: imprímela desde caja.
                </p>
            )}
            {noPrintReason && !printWarning && (
                <p className="pay-done-notice" role="status">
                    {noPrintReason}
                </p>
            )}
            {printed && !printWarning && (
                <p className="muted" role="status">
                    Factura impresa
                </p>
            )}
            {printWarning && (
                <p className="error pay-done-notice" role="alert">
                    {printWarning}{' '}
                    <button type="button" className="btn" disabled={busy !== null || (!online && !data.snapshot)} onClick={() => void retryPrint()}>
                        Reintentar
                    </button>{' '}
                    {canShare && (
                        <button type="button" className="btn" disabled={busy !== null || !online} onClick={sharePrevious}>
                            Usar método anterior
                        </button>
                    )}
                </p>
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
