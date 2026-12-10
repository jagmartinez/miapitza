import { useState, useEffect, useCallback, useRef } from 'react';
import { getApiErrorMessage } from '../utils/apiError';
import { notifyError } from '../services/notify';
import { Ban, CreditCard, Download, FileMinus, Pencil, Printer, RotateCcw } from 'lucide-react';
import { renderInvoiceHtml, renderInvoiceLoadingHtml, snapshotFromResponse, writeAndPrint } from '../utils/invoicePrint';
import InvoiceDetailsModal, { type InvoiceDetailsTarget } from '../components/InvoiceDetailsModal';
import {
    AppSelect, Badge, Button, DataTable, Field, FormGrid, FormSection, FullScreenModal, IconButton, Input, NumberInput,
    PageContent, PageHeader, TableToolbar, Tabs, Textarea, formatMoney, formatNumber,
    type Column,
} from '@/ui';
import { ordersAPI, invoicesAPI, settingsAPI, paymentsAPI, warehousesAPI } from '../services/api';
import type { Order, Payment, Warehouse } from '../types';
import { useAuth } from '../hooks/useAuth';
import { useConfirmDialog } from '../context/ConfirmContext';
import { useAppToast } from '../context/ToastContext';
import { canReversePayment, canCancelInvoice, canIssueCreditNote, hasPermission } from '../utils/authz';
import type { CurrencySettings } from '../utils/currency';
import { formatLocalDateInput } from '../utils/dateInput';
import styles from './InvoiceHistory.module.css';
import { readServerPagination } from '../utils/serverPagination';
import { useDebounce } from '../utils/useDebounce';

const PAGE_SIZE = 20;

/** Fila de `GET /invoices`: órdenes (kind ORDER) y facturas de comensal (kind SPLIT). */
type InvoiceListRow = Order & {
    kind?: 'ORDER' | 'SPLIT';
    orderId?: number;
    splitInvoiceId?: number;
    payerName?: string | null;
    fiscalStatus?: Order['invoiceFiscalStatus'];
};

const invoiceRowKey = (invoice: Invoice) => `${invoice.kind}-${invoice.splitInvoiceId ?? invoice.id}`;

interface Invoice {
    /** ORDER = factura de la orden; SPLIT = factura de un comensal (orden dividida). */
    kind: 'ORDER' | 'SPLIT';
    /** Id de la orden (también en filas SPLIT). */
    id: number;
    splitInvoiceId?: number;
    payerName?: string;
    invoiceNumber: string;
    date: string;
    customerName?: string;
    waiterName: string;
    total: number;
    paymentMethod: string;
    status: string;
    orderStatus: Order['status'];
    branchId: number;
    fiscalStatus: NonNullable<Order['invoiceFiscalStatus']>;
    creditNoteNumber?: string;
    cancellationReason?: string;
}

function errorMessage(error: unknown, fallback: string): string {
    if (error && typeof error === 'object') {
        const message = (error as { response?: { data?: { message?: string } } }).response?.data?.message;
        if (message) return message;
    }
    return fallback;
}

const todayStr = () => formatLocalDateInput();
const monthStartStr = () => {
    const d = new Date();
    return formatLocalDateInput(new Date(d.getFullYear(), d.getMonth(), 1));
};

function dateRangeForFilter(filter: string): { startDate?: string; endDate?: string } {
    const today = todayStr();
    switch (filter) {
        case 'today':
            return { startDate: today, endDate: today };
        case 'week': {
            const weekAgo = new Date();
            weekAgo.setDate(weekAgo.getDate() - 7);
            return { startDate: formatLocalDateInput(weekAgo), endDate: today };
        }
        case 'month':
            return { startDate: monthStartStr(), endDate: today };
        default:
            return {};
    }
}

export default function InvoiceHistory() {
    const { user } = useAuth();
    const { confirm } = useConfirmDialog();
    const { success: showSuccess, error: showError, warning: showWarning } = useAppToast();
    const [invoices, setInvoices] = useState<Invoice[]>([]);
    const [loading, setLoading] = useState(true);
    const [error, setError] = useState<string | null>(null);
    const [dateFilter, setDateFilter] = useState('month');
    const [searchTerm, setSearchTerm] = useState('');
    const debouncedSearch = useDebounce(searchTerm.trim(), 350);
    const [pageAmount, setPageAmount] = useState(0);
    const [aggregateAmount, setAggregateAmount] = useState<number | null>(null);
    const [settings, setSettings] = useState<CurrencySettings>({});
    const symbol = settings.currency_symbol || 'C$';
    const [page, setPage] = useState(1);
    const [totalInvoices, setTotalInvoices] = useState(0);
    const [totalPages, setTotalPages] = useState(1);
    const [selectedInvoice, setSelectedInvoice] = useState<Invoice | null>(null);
    const [payments, setPayments] = useState<Payment[]>([]);
    const [paymentsLoading, setPaymentsLoading] = useState(false);
    const [reversalPaymentId, setReversalPaymentId] = useState<number | null>(null);
    const [reversalReason, setReversalReason] = useState('');
    const [reversingPaymentId, setReversingPaymentId] = useState<number | null>(null);
    const mayReversePayments = canReversePayment(user);
    const mayCancelInvoice = canCancelInvoice(user);
    // PATCH /invoices/.../details exige invoices.issue.
    const mayEditInvoice = hasPermission(user, 'invoices.issue', ['SUPERADMIN', 'ADMIN', 'CAJERO']);
    const mayIssueCreditNote = canIssueCreditNote(user);
    const [fiscalInvoice, setFiscalInvoice] = useState<Invoice | null>(null);
    const [fiscalAction, setFiscalAction] = useState<'CANCEL' | 'CREDIT_NOTE' | null>(null);
    const [fiscalReason, setFiscalReason] = useState('');
    const [inventoryAction, setInventoryAction] = useState<'NO_RETURN' | 'RETURN_TO_STOCK'>('NO_RETURN');
    const [creditMode, setCreditMode] = useState<'FULL' | 'PARTIAL'>('FULL');
    const [creditOrderItems, setCreditOrderItems] = useState<Order['items']>([]);
    const [creditQuantities, setCreditQuantities] = useState<Record<number, number>>({});
    const [externalRefundReferences, setExternalRefundReferences] = useState<Record<number, string>>({});
    const [fiscalWarehouses, setFiscalWarehouses] = useState<Warehouse[]>([]);
    const [fiscalWasteWarehouseId, setFiscalWasteWarehouseId] = useState<number | null>(null);
    const [fiscalIdempotencyKey, setFiscalIdempotencyKey] = useState('');
    const [fiscalProcessing, setFiscalProcessing] = useState(false);
    const [detailsTarget, setDetailsTarget] = useState<InvoiceDetailsTarget | null>(null);
    const [splitCancelInvoice, setSplitCancelInvoice] = useState<Invoice | null>(null);
    const [splitCancelReason, setSplitCancelReason] = useState('');
    const [splitCancelling, setSplitCancelling] = useState(false);

    const loadSettings = useCallback(async () => {
        try {
            const res = await settingsAPI.getAll();
            setSettings(res.data.data);
        } catch (err) {
            notifyError(err, 'No se pudo cargar la configuración; los montos usan el formato predeterminado', { type: 'warning' });
        }
    }, []);

    // Full-page loader only until the first response: later searches/page changes
    // refresh in place so the search box keeps focus while the user types.
    const hasLoadedInvoicesRef = useRef(false);
    const loadInvoicesRequestRef = useRef(0);
    const loadInvoices = useCallback(async (requestLoader = true) => {
        const requestId = ++loadInvoicesRequestRef.current;
        const showLoader = requestLoader && !hasLoadedInvoicesRef.current;
        try {
            if (showLoader) setLoading(true);
            setError(null);
            const range = dateRangeForFilter(dateFilter);
            // Server-side pagination + search: totals come from the server so the
            // header reflects the whole filtered set, not just the visible page.
            const response = await invoicesAPI.list({
                page,
                limit: PAGE_SIZE,
                ...(debouncedSearch ? { search: debouncedSearch } : {}),
                ...range,
            });

            // A late response for an older search/page must not overwrite newer results.
            if (requestId !== loadInvoicesRequestRef.current) return;
            hasLoadedInvoicesRef.current = true;
            const rows = Array.isArray(response.data?.data) ? response.data.data : [];
            const pagination = readServerPagination(response.data, rows.length, PAGE_SIZE, page);
            setTotalInvoices(pagination.total);
            setTotalPages(pagination.totalPages);
            if (page > pagination.totalPages) setPage(pagination.totalPages);
            const invoiceData: Invoice[] = rows
                .filter((order: InvoiceListRow) => Boolean(order.invoiceNumber))
                .map((order: InvoiceListRow): Invoice => ({
                    kind: order.kind === 'SPLIT' ? 'SPLIT' : 'ORDER',
                    id: order.kind === 'SPLIT' ? Number(order.orderId ?? order.id) : order.id,
                    splitInvoiceId: order.kind === 'SPLIT' ? Number(order.splitInvoiceId ?? order.id) : undefined,
                    payerName: order.payerName || undefined,
                    invoiceNumber: order.invoiceNumber!,
                    date: order.invoicedAt || order.createdAt,
                    customerName: order.customerName,
                    waiterName: order.user?.name || 'N/A',
                    total: Number(order.total) || 0,
                    paymentMethod: order.payments?.find(payment => payment.status !== 'REVERSED')?.paymentMethod?.name
                        || order.payments?.[0]?.paymentMethod?.name
                        || 'N/A',
                    status: order.financialStatus,
                    orderStatus: order.status,
                    branchId: order.branchId,
                    fiscalStatus: order.fiscalStatus || order.invoiceFiscalStatus || 'ISSUED',
                    creditNoteNumber: order.fiscalCreditNote?.number,
                    cancellationReason: order.fiscalInvoiceCancellation?.reason,
                }));

            setInvoices(invoiceData);
            const totals = response.data?.totals as { pageTotal?: number; aggregateNetTotal?: number; aggregateTotal?: number } | undefined;
            setPageAmount(Number(totals?.pageTotal ?? invoiceData.reduce((sum: number, inv: Invoice) => sum + inv.total, 0)) || 0);
            const aggregate = totals?.aggregateNetTotal ?? totals?.aggregateTotal;
            setAggregateAmount(aggregate === undefined ? null : Number(aggregate) || 0);
        } catch (err) {
            if (requestId !== loadInvoicesRequestRef.current) return;
            console.error('Error loading invoices:', err);
            setError(getApiErrorMessage(err, 'No se pudieron cargar las facturas'));
            setInvoices([]);
            setTotalInvoices(0);
            setTotalPages(1);
            setPageAmount(0);
            setAggregateAmount(null);
        } finally {
            if (showLoader && requestId === loadInvoicesRequestRef.current) setLoading(false);
        }
    }, [dateFilter, page, debouncedSearch]);

    useEffect(() => {
        void loadSettings();
    }, [loadSettings]);

    useEffect(() => {
        void loadInvoices();
    }, [loadInvoices]);

    useEffect(() => {
        setPage(1);
    }, [dateFilter, debouncedSearch]);

    /** Reimprime el ticket (80 mm) desde el snapshot fiscal persistido; la ventana se abre dentro del clic para evitar el bloqueo de emergentes. */
    const printTicket = async (invoice: Invoice) => {
        const ticketWindow = window.open('', '_blank');
        if (!ticketWindow) {
            showError('No se pudo abrir el ticket. Permite ventanas emergentes e inténtalo de nuevo.');
            return;
        }
        try {
            ticketWindow.document.write(renderInvoiceLoadingHtml(invoice.id));
            ticketWindow.document.close();
            const res = invoice.kind === 'SPLIT' && invoice.splitInvoiceId
                ? await invoicesAPI.getSplit(invoice.splitInvoiceId)
                : await invoicesAPI.getData(invoice.id);
            writeAndPrint(ticketWindow, renderInvoiceHtml(snapshotFromResponse(res.data?.data)));
        } catch (err) {
            if (!ticketWindow.closed) ticketWindow.close();
            showError(getApiErrorMessage(err, 'No se pudo preparar el ticket de la factura.'));
        }
    };

    const downloadPdf = async (row: Invoice) => {
        const { id: orderId, invoiceNumber } = row;
        try {
            if (row.kind === 'SPLIT' && row.splitInvoiceId) {
                const res = await invoicesAPI.downloadSplitPdf(row.splitInvoiceId);
                const url = URL.createObjectURL(new Blob([res.data], { type: 'application/pdf' }));
                const link = document.createElement('a');
                link.href = url;
                link.download = `${invoiceNumber}.pdf`;
                link.click();
                URL.revokeObjectURL(url);
                return;
            }
            const invoice = await invoicesAPI.getData(orderId);
            const officialNumber = (invoice.data.data?.invoiceNumber as string | undefined) || invoiceNumber;
            const res = await invoicesAPI.downloadPdf(orderId);
            const blob = new Blob([res.data], { type: 'application/pdf' });
            const url = URL.createObjectURL(blob);
            const link = document.createElement('a');
            link.href = url;
            link.download = `${officialNumber}.pdf`;
            link.click();
            URL.revokeObjectURL(url);
            await loadInvoices(false);
        } catch (err) {
            console.error('Error downloading invoice PDF:', err);
            showError(getApiErrorMessage(err, 'No se pudo descargar el PDF de la factura.'));
        }
    };

    const openPaymentHistory = async (invoice: Invoice) => {
        setSelectedInvoice(invoice);
        setPayments([]);
        setReversalPaymentId(null);
        setReversalReason('');
        setPaymentsLoading(true);
        try {
            const response = await paymentsAPI.getByOrderId(invoice.id);
            const rows: Payment[] = Array.isArray(response.data?.data) ? response.data.data : [];
            // Factura de comensal: sólo los pagos de ese comensal.
            const payer = invoice.kind === 'SPLIT' ? (invoice.payerName || '').trim().toLowerCase() : '';
            setPayments(payer
                ? rows.filter((payment) => (payment.payerName || '').trim().toLowerCase() === payer)
                : rows);
        } catch (err) {
            showError(errorMessage(err, 'No se pudo consultar el historial de pagos.'));
        } finally {
            setPaymentsLoading(false);
        }
    };

    const closePaymentHistory = () => {
        if (reversingPaymentId !== null) return;
        setSelectedInvoice(null);
        setPayments([]);
        setReversalPaymentId(null);
        setReversalReason('');
    };

    const beginReversal = (paymentId: number) => {
        setReversalPaymentId(paymentId);
        setReversalReason('');
    };

    const reversePayment = async (payment: Payment) => {
        if (!selectedInvoice || !mayReversePayments || payment.status === 'REVERSED') return;

        const reason = reversalReason.trim();
        if (!reason) {
            showWarning('El motivo del reverso es obligatorio.');
            return;
        }

        const accepted = await confirm(
            `¿Revertir el pago #${payment.id} por ${formatMoney(Number(payment.amount), symbol)}? La factura ${selectedInvoice.invoiceNumber} se conservará emitida.`,
            {
                title: 'Confirmar reverso de pago',
                confirmText: 'Revertir pago',
                variant: 'danger',
            },
        );
        if (!accepted) return;

        setReversingPaymentId(payment.id);
        try {
            await paymentsAPI.reverse(payment.id, reason);
            const [paymentsResponse] = await Promise.all([
                paymentsAPI.getByOrderId(selectedInvoice.id),
                loadInvoices(false),
            ]);
            setPayments(Array.isArray(paymentsResponse.data?.data) ? paymentsResponse.data.data : []);
            setReversalPaymentId(null);
            setReversalReason('');
            showSuccess('Pago revertido correctamente. La factura emitida fue preservada.');
        } catch (err) {
            showError(errorMessage(err, 'No se pudo revertir el pago.'));
        } finally {
            setReversingPaymentId(null);
        }
    };

    const closeFiscalAction = () => {
        setFiscalInvoice(null);
        setFiscalAction(null);
        setFiscalReason('');
        setInventoryAction('NO_RETURN');
        setCreditMode('FULL');
        setCreditOrderItems([]);
        setCreditQuantities({});
        setExternalRefundReferences({});
        setFiscalWarehouses([]);
        setFiscalWasteWarehouseId(null);
        setFiscalIdempotencyKey('');
        setPayments([]);
    };

    const openFiscalAction = async (invoice: Invoice, action: 'CANCEL' | 'CREDIT_NOTE') => {
        setFiscalInvoice(invoice);
        setFiscalAction(action);
        setFiscalReason('');
        setInventoryAction('NO_RETURN');
        setCreditMode('FULL');
        setCreditOrderItems([]);
        setCreditQuantities({});
        setFiscalWasteWarehouseId(null);
        setFiscalWarehouses([]);
        setExternalRefundReferences({});
        setFiscalIdempotencyKey(globalThis.crypto?.randomUUID?.() || `fiscal-${invoice.id}-${Date.now()}`);
        setPaymentsLoading(true);
        try {
            const [paymentsResponse, orderResponse] = await Promise.all([
                paymentsAPI.getByOrderId(invoice.id),
                action === 'CREDIT_NOTE' ? ordersAPI.getById(invoice.id) : Promise.resolve(null)
            ]);
            const activePayments = (Array.isArray(paymentsResponse.data?.data) ? paymentsResponse.data.data : [])
                .filter((payment: Payment) => payment.status !== 'REVERSED');
            setPayments(activePayments);
            if (action === 'CREDIT_NOTE') {
                const items = (orderResponse?.data?.data?.items || []) as Order['items'];
                setCreditOrderItems(items);
            }
            if (action === 'CANCEL' && invoice.orderStatus !== 'OPEN') {
                const warehousesResponse = await warehousesAPI.getAll();
                const warehouses = (Array.isArray(warehousesResponse.data?.data) ? warehousesResponse.data.data : [])
                    .filter((warehouse: Warehouse) => warehouse.type === 'BRANCH' && warehouse.branchId === invoice.branchId);
                setFiscalWarehouses(warehouses);
                if (warehouses.length === 1) setFiscalWasteWarehouseId(warehouses[0].id);
            }
        } catch (err) {
            showError(errorMessage(err, 'No se pudo preparar el contraflujo fiscal.'));
            closeFiscalAction();
        } finally {
            setPaymentsLoading(false);
        }
    };

    const downloadCounterDocument = async (invoice: Invoice, action: 'CANCEL' | 'CREDIT_NOTE') => {
        const response = action === 'CANCEL'
            ? await invoicesAPI.downloadCancellationPdf(invoice.id)
            : await invoicesAPI.downloadCreditNotePdf(invoice.id);
        const name = action === 'CANCEL'
            ? `anulacion-${invoice.invoiceNumber}`
            : (invoice.creditNoteNumber || `nota-credito-${invoice.invoiceNumber}`);
        const url = URL.createObjectURL(new Blob([response.data], { type: 'application/pdf' }));
        const link = document.createElement('a');
        link.href = url;
        link.download = `${name}.pdf`;
        link.click();
        URL.revokeObjectURL(url);
    };

    const submitFiscalAction = async () => {
        if (!fiscalInvoice || !fiscalAction || fiscalReason.trim().length < 5 || !fiscalIdempotencyKey) {
            showWarning('Indica un motivo de al menos 5 caracteres.');
            return;
        }
        if (fiscalAction === 'CANCEL' && fiscalInvoice.orderStatus !== 'OPEN' && !fiscalWasteWarehouseId) {
            showWarning('Selecciona la bodega donde se registrará la merma de cocina.');
            return;
        }
        const nonCashPayments = payments.filter((payment) => payment.status !== 'REVERSED' && payment.paymentMethod?.type !== 'CASH');
        const partialLines = creditOrderItems
            .map((item) => ({ orderItemId: item.id, quantity: Math.trunc(creditQuantities[item.id] || 0) }))
            .filter((line) => line.quantity > 0);
        if (fiscalAction === 'CREDIT_NOTE' && creditMode === 'PARTIAL' && partialLines.length === 0) {
            showWarning('Selecciona al menos una cantidad para la nota parcial.');
            return;
        }
        if (fiscalAction === 'CREDIT_NOTE' && nonCashPayments.some((payment) => !externalRefundReferences[payment.id]?.trim())) {
            showWarning('Cada pago no efectivo requiere la referencia real del reembolso externo.');
            return;
        }
        setFiscalProcessing(true);
        try {
            if (fiscalAction === 'CANCEL') {
                await invoicesAPI.cancel(fiscalInvoice.id, {
                    idempotencyKey: fiscalIdempotencyKey,
                    reason: fiscalReason.trim(),
                    ...(fiscalWasteWarehouseId ? { wasteWarehouseId: fiscalWasteWarehouseId } : {})
                });
            } else {
                await invoicesAPI.issueCreditNote(fiscalInvoice.id, {
                    idempotencyKey: fiscalIdempotencyKey,
                    reason: fiscalReason.trim(),
                    inventoryAction,
                    externalRefunds: nonCashPayments.map((payment) => ({
                        paymentId: payment.id,
                        reference: externalRefundReferences[payment.id].trim()
                    })),
                    ...(creditMode === 'PARTIAL' ? { lines: partialLines } : {})
                });
            }
            await downloadCounterDocument(fiscalInvoice, fiscalAction);
            await loadInvoices(false);
            showSuccess(fiscalAction === 'CANCEL' ? 'Factura anulada con trazabilidad.' : 'Nota de crédito emitida y conciliada.');
            closeFiscalAction();
        } catch (err) {
            showError(errorMessage(err, 'No se pudo completar el contraflujo fiscal.'));
        } finally {
            setFiscalProcessing(false);
        }
    };

    const openDetailsEditor = (invoice: Invoice) => {
        setDetailsTarget(invoice.kind === 'SPLIT' && invoice.splitInvoiceId
            ? { kind: 'SPLIT', splitInvoiceId: invoice.splitInvoiceId, invoiceNumber: invoice.invoiceNumber, payerName: invoice.payerName }
            : { kind: 'ORDER', orderId: invoice.id, invoiceNumber: invoice.invoiceNumber });
    };

    const closeSplitCancel = () => {
        if (splitCancelling) return;
        setSplitCancelInvoice(null);
        setSplitCancelReason('');
    };

    /** Anula sólo la factura de este comensal; las demás de la orden siguen vigentes. */
    const submitSplitCancel = async () => {
        if (!splitCancelInvoice?.splitInvoiceId) return;
        const reason = splitCancelReason.trim();
        if (reason.length < 5) {
            showWarning('Indica un motivo de al menos 5 caracteres.');
            return;
        }
        setSplitCancelling(true);
        try {
            await invoicesAPI.cancelSplit(splitCancelInvoice.splitInvoiceId, { reason });
            showSuccess(`Factura ${splitCancelInvoice.invoiceNumber} anulada. Las demás facturas de la orden siguen vigentes.`);
            setSplitCancelInvoice(null);
            setSplitCancelReason('');
            await loadInvoices(false);
        } catch (err) {
            showError(getApiErrorMessage(err, 'No se pudo anular la factura del comensal.'));
        } finally {
            setSplitCancelling(false);
        }
    };

    // Search (invoice number / customer / NIT) runs server-side across all pages.
    const filteredInvoices = invoices;

    const fiscalLabel = (invoice: Invoice) => (
        invoice.fiscalStatus === 'CREDITED'
            ? `Acreditada · ${invoice.creditNoteNumber || ''}`
            : invoice.fiscalStatus === 'PARTIALLY_CREDITED'
                ? `Acreditada parcialmente · ${invoice.creditNoteNumber || ''}`
                : invoice.fiscalStatus === 'CANCELLED'
                    ? 'Anulada'
                    : 'Emitida'
    );

    const formatPaymentDate = (value?: string | null) => {
        const date = value ? new Date(value) : null;
        return date && !Number.isNaN(date.getTime()) ? date.toLocaleString('es-NI') : 'No disponible';
    };

    const paymentColumns: Column<Payment>[] = [
        { key: 'id', header: 'Pago', render: (payment) => `#${payment.id}` },
        { key: 'method', header: 'Método', render: (payment) => payment.paymentMethod?.name || 'No disponible' },
        { key: 'amount', header: `Monto (${symbol})`, type: 'money', accessor: (payment) => Number(payment.amount) },
        { key: 'payer', header: 'Pagador', hideBelow: 'md', render: (payment) => payment.payerName || 'No indicado' },
        { key: 'reference', header: 'Referencia', hideBelow: 'md', render: (payment) => payment.reference || 'Sin referencia' },
        { key: 'createdAt', header: 'Fecha', type: 'date', render: (payment) => formatPaymentDate(payment.createdAt) },
        {
            key: 'status', header: 'Estado', type: 'status',
            render: (payment) => {
                const reversed = payment.status === 'REVERSED';
                return (
                    <span>
                        <Badge tone={reversed ? 'danger' : 'success'} dot>{reversed ? 'Revertido' : 'Activo'}</Badge>
                        {reversed && (
                            <span className={styles.muted}>
                                {' '}{payment.reversalReason || 'Motivo no disponible'}
                                {payment.reversedAt ? ` · ${formatPaymentDate(payment.reversedAt)}` : ''}
                            </span>
                        )}
                    </span>
                );
            },
        },
        ...(mayReversePayments ? [{
            key: 'actions', header: '', width: '64px', type: 'actions' as const,
            render: (payment: Payment) => payment.status === 'REVERSED' ? null : (
                <IconButton
                    size="sm"
                    icon={RotateCcw}
                    tone="danger"
                    tooltip="Revertir pago"
                    label={`Revertir pago #${payment.id}`}
                    onClick={() => beginReversal(payment.id)}
                    disabled={reversingPaymentId !== null}
                />
            ),
        }] : []),
    ];

    const columns: Column<Invoice>[] = [
        { key: 'invoiceNumber', header: 'Número' },
        {
            key: 'date', header: 'Fecha', type: 'date',
            render: (invoice) => {
                const d = new Date(invoice.date);
                return `${d.toLocaleDateString('es-NI')} ${d.toLocaleTimeString('es-NI', { hour: '2-digit', minute: '2-digit' })}`;
            },
        },
        {
            key: 'customer', header: 'Cliente', hideBelow: 'md',
            render: (invoice) => invoice.kind === 'SPLIT'
                ? (
                    <span>
                        {invoice.customerName || 'Cliente General'}
                        {invoice.payerName && invoice.payerName !== invoice.customerName && (
                            <span className={styles.muted}> · {/^comensal\b/i.test(invoice.payerName) ? invoice.payerName : `Comensal ${invoice.payerName}`}</span>
                        )}
                    </span>
                )
                : invoice.customerName || 'Cliente General',
        },
        { key: 'waiterName', header: 'Mesero', hideBelow: 'lg' },
        { key: 'paymentMethod', header: 'Método de Pago', type: 'status', hideBelow: 'lg', render: (invoice) => <Badge>{invoice.paymentMethod}</Badge> },
        { key: 'total', header: `Total (${symbol})`, type: 'money' },
        {
            key: 'fiscalStatus', header: 'Estado fiscal', type: 'status',
            render: (invoice) => (
                <Badge tone={invoice.fiscalStatus === 'ISSUED' ? 'success' : invoice.fiscalStatus === 'CANCELLED' ? 'neutral' : 'warning'} dot>
                    {fiscalLabel(invoice)}
                </Badge>
            ),
        },
        {
            key: 'actions', header: 'Acciones', width: '248px', type: 'actions',
            render: (invoice) => invoice.kind === 'SPLIT' ? (
                <span className={styles.rowActions}>
                    <IconButton size="sm" icon={Download} tooltip="Descargar PDF" label={`Descargar PDF de ${invoice.invoiceNumber}`} onClick={() => void downloadPdf(invoice)} />
                    <IconButton size="sm" icon={Printer} tooltip="Imprimir ticket" label={`Imprimir ticket de ${invoice.invoiceNumber}`} onClick={() => void printTicket(invoice)} />
                    {invoice.fiscalStatus === 'ISSUED' && mayEditInvoice && (
                        <IconButton size="sm" icon={Pencil} tooltip="Editar datos de factura" label={`Editar datos de factura ${invoice.invoiceNumber}`} onClick={() => openDetailsEditor(invoice)} />
                    )}
                    <IconButton size="sm" icon={CreditCard} tooltip="Pagos" label={`Pagos de ${invoice.invoiceNumber}`} onClick={() => void openPaymentHistory(invoice)} />
                    {invoice.fiscalStatus === 'ISSUED' && mayCancelInvoice && (
                        <IconButton size="sm" icon={Ban} tone="danger" tooltip="Anular factura del comensal" label={`Anular factura ${invoice.invoiceNumber}`} onClick={() => { setSplitCancelInvoice(invoice); setSplitCancelReason(''); }} />
                    )}
                </span>
            ) : (
                <span className={styles.rowActions}>
                    <IconButton size="sm" icon={Download} tooltip="Descargar PDF" label={`Descargar PDF de ${invoice.invoiceNumber}`} onClick={() => void downloadPdf(invoice)} />
                    <IconButton size="sm" icon={Printer} tooltip="Imprimir ticket" label={`Imprimir ticket de ${invoice.invoiceNumber}`} onClick={() => void printTicket(invoice)} />
                    {invoice.fiscalStatus === 'ISSUED' && mayEditInvoice && (
                        <IconButton size="sm" icon={Pencil} tooltip="Editar datos de factura" label={`Editar datos de factura ${invoice.invoiceNumber}`} onClick={() => openDetailsEditor(invoice)} />
                    )}
                    <IconButton size="sm" icon={CreditCard} tooltip="Pagos" label={`Pagos de ${invoice.invoiceNumber}`} onClick={() => void openPaymentHistory(invoice)} />
                    {invoice.fiscalStatus === 'ISSUED' && invoice.status === 'UNPAID'
                        && invoice.orderStatus !== 'DELIVERED' && mayCancelInvoice && (
                        <IconButton size="sm" icon={Ban} tone="danger" tooltip="Anular" label={`Anular factura ${invoice.invoiceNumber}`} onClick={() => void openFiscalAction(invoice, 'CANCEL')} />
                    )}
                    {['ISSUED', 'PARTIALLY_CREDITED'].includes(invoice.fiscalStatus)
                        && ['PAID', 'PARTIAL'].includes(invoice.status)
                        && invoice.orderStatus === 'DELIVERED' && mayIssueCreditNote && (
                        <IconButton size="sm" icon={FileMinus} tone="danger" tooltip={invoice.fiscalStatus === 'PARTIALLY_CREDITED' ? 'Otra nota de crédito' : 'Nota de crédito'} label={`${invoice.fiscalStatus === 'PARTIALLY_CREDITED' ? 'Otra nota de crédito' : 'Nota de crédito'} de ${invoice.invoiceNumber}`} onClick={() => void openFiscalAction(invoice, 'CREDIT_NOTE')} />
                    )}
                    {['PARTIALLY_CREDITED', 'CREDITED'].includes(invoice.fiscalStatus) && (
                        <IconButton size="sm" icon={Download} tooltip="Descargar nota" label={`Descargar nota de crédito de ${invoice.invoiceNumber}`} onClick={() => void downloadCounterDocument(invoice, 'CREDIT_NOTE')} />
                    )}
                    {invoice.fiscalStatus === 'CANCELLED' && (
                        <IconButton size="sm" icon={Download} tooltip="Descargar constancia" label={`Descargar constancia de ${invoice.invoiceNumber}`} onClick={() => void downloadCounterDocument(invoice, 'CANCEL')} />
                    )}
                </span>
            ),
        },
    ];

    const DATE_FILTERS = [
        { value: 'today', label: 'Hoy' },
        { value: 'week', label: 'Última Semana' },
        { value: 'month', label: 'Este Mes' },
        { value: 'all', label: 'Todas' },
    ];

    const reversalPayment = payments.find((payment) => payment.id === reversalPaymentId) ?? null;
    const nonCashFiscalPayments = payments.filter((payment) => payment.paymentMethod?.type !== 'CASH');
    const fiscalDirty = fiscalReason.trim() !== '' || Object.values(externalRefundReferences).some((v) => v.trim() !== '')
        || Object.values(creditQuantities).some((v) => v > 0);

    return (
        <PageContent>
            <PageHeader
                title="Historial de Facturas"
                description={loading || error
                    ? undefined
                    : (
                        <>
                            {formatNumber(totalInvoices, 0)} facturas
                            {aggregateAmount !== null && (
                                <> • Total del período: <span className={styles.nowrap}>{formatMoney(aggregateAmount, symbol)}</span></>
                            )}
                            {(aggregateAmount === null || totalPages > 1) && (
                                <> • Total en esta página: <span className={styles.nowrap}>{formatMoney(pageAmount, symbol)}</span></>
                            )}
                        </>
                    )}
            />

            <Tabs
                ariaLabel="Período de facturas"
                active={dateFilter}
                onChange={(id) => setDateFilter(id)}
                tabs={DATE_FILTERS.map((f) => ({ id: f.value, label: f.label }))}
            />

            <TableToolbar>
                <Input
                    type="search"
                    aria-label="Buscar facturas por número, cliente o NIT"
                    placeholder="Buscar por número, cliente o NIT..."
                    value={searchTerm}
                    onChange={(e) => setSearchTerm(e.target.value)}
                />
            </TableToolbar>

            <DataTable
                ariaLabel="Facturas"
                columns={columns}
                rows={filteredInvoices}
                rowKey={invoiceRowKey}
                loading={loading}
                resetKey={`${dateFilter}|${debouncedSearch}`}
                pagination={{ mode: 'server', page, pageSize: PAGE_SIZE, total: totalInvoices, onChange: (nextPage) => setPage(nextPage) }}
                pageSizeOptions={[PAGE_SIZE]}
                error={error}
                onRetry={() => void loadInvoices()}
                empty="No se encontraron facturas pagadas en el período seleccionado. Prueba ampliar el filtro a «Este Mes» o «Todas»."
            />

            <FullScreenModal
                isOpen={selectedInvoice !== null}
                onClose={closePaymentHistory}
                title={`Pagos de ${selectedInvoice?.invoiceNumber || ''}`}
                subtitle="Historial financiero inmutable de la orden. Los pagos revertidos permanecen visibles para auditoría."
                footer={(
                    <Button variant="ghost" onClick={closePaymentHistory} disabled={reversingPaymentId !== null}>
                        Cerrar
                    </Button>
                )}
            >
                {paymentsLoading ? (
                    <p className={styles.muted} role="status">Cargando pagos...</p>
                ) : (
                    <DataTable
                        ariaLabel="Pagos de la factura"
                        columns={paymentColumns}
                        rows={payments}
                        rowKey={(payment) => payment.id}
                        empty="Sin pagos registrados. Esta factura no tiene movimientos de pago disponibles."
                    />
                )}
            </FullScreenModal>

            <FullScreenModal
                isOpen={reversalPayment !== null}
                size="compact"
                onClose={() => { if (reversingPaymentId === null) { setReversalPaymentId(null); setReversalReason(''); } }}
                title={`Revertir pago #${reversalPayment?.id ?? ''}`}
                subtitle="La factura emitida se conserva; el pago queda visible para auditoría."
                dirty={reversalReason.trim() !== '' && reversingPaymentId === null}
                footer={({ requestClose }) => (
                    <>
                        <Button variant="ghost" onClick={requestClose} disabled={reversingPaymentId !== null}>Cancelar</Button>
                        <Button
                            variant="danger"
                            icon={RotateCcw}
                            onClick={() => reversalPayment && void reversePayment(reversalPayment)}
                            loading={reversingPaymentId !== null}
                            disabled={!reversalReason.trim() || reversingPaymentId !== null}
                        >
                            {reversingPaymentId !== null ? 'Revirtiendo...' : 'Continuar'}
                        </Button>
                    </>
                )}
            >
                <Field label="Motivo del reverso" htmlFor="payment-reversal-reason" required>
                    <Textarea
                        id="payment-reversal-reason"
                        value={reversalReason}
                        onChange={event => setReversalReason(event.target.value)}
                        placeholder="Ej.: cobro duplicado o medio de pago incorrecto"
                        maxLength={500}
                        disabled={reversingPaymentId !== null}
                        autoFocus
                    />
                </Field>
            </FullScreenModal>

            <FullScreenModal
                isOpen={fiscalInvoice !== null && fiscalAction !== null}
                onClose={fiscalProcessing ? () => undefined : closeFiscalAction}
                title={fiscalAction === 'CANCEL'
                    ? `Anular factura ${fiscalInvoice?.invoiceNumber || ''}`
                    : `Emitir nota de crédito para ${fiscalInvoice?.invoiceNumber || ''}`}
                subtitle={fiscalAction === 'CANCEL'
                    ? 'Solo aplica antes de pago y entrega. El número original se conserva como anulado.'
                    : 'Solo aplica a una venta pagada y entregada. Revierte pagos y registra por separado el hecho físico.'}
                dirty={fiscalDirty && !fiscalProcessing}
                footer={({ requestClose }) => (
                    <>
                        <Button variant="ghost" onClick={requestClose} disabled={fiscalProcessing}>Cancelar</Button>
                        <Button variant="danger" onClick={() => void submitFiscalAction()} loading={fiscalProcessing} disabled={fiscalProcessing || paymentsLoading}>
                            {fiscalProcessing ? 'Procesando…' : fiscalAction === 'CANCEL' ? 'Confirmar anulación' : 'Emitir nota de crédito'}
                        </Button>
                    </>
                )}
            >
                {paymentsLoading ? (
                    <p className={styles.muted} role="status">Validando contraflujo...</p>
                ) : (
                    <div className={styles.stack}>
                        <FormSection step={1} title="Motivo">
                            <Field label="Motivo obligatorio" htmlFor="fiscal-action-reason" required>
                                <Textarea
                                    id="fiscal-action-reason"
                                    value={fiscalReason}
                                    onChange={(event) => setFiscalReason(event.target.value)}
                                    minLength={5}
                                    maxLength={500}
                                    disabled={fiscalProcessing}
                                    placeholder="Describe el hecho que origina el documento fiscal"
                                />
                            </Field>
                        </FormSection>

                        {fiscalAction === 'CANCEL' && fiscalInvoice?.orderStatus !== 'OPEN' && (
                            <FormSection step={2} title="Merma de cocina">
                                <Field label="Bodega donde se registrará la merma de lo preparado" htmlFor="fiscal-waste-warehouse" required>
                                    <AppSelect<number>
                                        inputId="fiscal-waste-warehouse"
                                        options={fiscalWarehouses.map((warehouse) => ({ value: warehouse.id, label: `${warehouse.name} (${warehouse.code})` }))}
                                        value={fiscalWasteWarehouseId}
                                        onChange={(v) => setFiscalWasteWarehouseId(v)}
                                        isDisabled={fiscalProcessing}
                                        placeholder="Seleccionar bodega"
                                    />
                                </Field>
                            </FormSection>
                        )}

                        {fiscalAction === 'CREDIT_NOTE' && (
                            <FormSection step={2} title="Alcance y hecho físico">
                                <FormGrid>
                                    <Field label="Alcance de la nota" htmlFor="credit-note-scope">
                                        <AppSelect<string>
                                            inputId="credit-note-scope"
                                            options={[
                                                { value: 'FULL', label: 'Todo el saldo pendiente' },
                                                { value: 'PARTIAL', label: 'Cantidades parciales por línea' },
                                            ]}
                                            value={creditMode}
                                            onChange={(v) => setCreditMode((v ?? 'FULL') as 'FULL' | 'PARTIAL')}
                                            isDisabled={fiscalProcessing}
                                        />
                                    </Field>
                                    <Field label="Hecho físico de inventario" htmlFor="credit-note-inventory-action">
                                        <AppSelect<string>
                                            inputId="credit-note-inventory-action"
                                            options={[
                                                { value: 'NO_RETURN', label: 'Producto no retornado: no reponer inventario' },
                                                { value: 'RETURN_TO_STOCK', label: 'Producto devuelto: reponer consumo en bodega original' },
                                            ]}
                                            value={inventoryAction}
                                            onChange={(v) => setInventoryAction((v ?? 'NO_RETURN') as 'NO_RETURN' | 'RETURN_TO_STOCK')}
                                            isDisabled={fiscalProcessing}
                                        />
                                    </Field>
                                </FormGrid>
                                {creditMode === 'PARTIAL' && (
                                    <div className={styles.stack}>
                                        <FormGrid>
                                            {creditOrderItems.map((item) => (
                                                <Field
                                                    key={item.id}
                                                    label={`${item.menuItem?.name || `Artículo #${item.id}`} · facturado ${item.quantity}`}
                                                    htmlFor={`credit-line-${item.id}`}
                                                >
                                                    <NumberInput
                                                        id={`credit-line-${item.id}`}
                                                        decimals={0}
                                                        min={0}
                                                        value={creditQuantities[item.id] || null}
                                                        onChange={(v) => setCreditQuantities((current) => ({
                                                            ...current,
                                                            [item.id]: Math.max(0, Math.min(item.quantity, Math.trunc(v || 0)))
                                                        }))}
                                                        disabled={fiscalProcessing}
                                                    />
                                                </Field>
                                            ))}
                                        </FormGrid>
                                        <p className={styles.muted}>
                                            El servidor valida el acumulado ya acreditado y rechazará cantidades que excedan la factura.
                                        </p>
                                    </div>
                                )}
                                {nonCashFiscalPayments.length > 0 && (
                                    <FormGrid>
                                        {nonCashFiscalPayments.map((payment) => (
                                            <Field
                                                key={payment.id}
                                                label={`Referencia de reembolso externo · Pago #${payment.id} (${payment.paymentMethod?.name})`}
                                                htmlFor={`external-refund-${payment.id}`}
                                                required
                                            >
                                                <Input
                                                    id={`external-refund-${payment.id}`}
                                                    value={externalRefundReferences[payment.id] || ''}
                                                    maxLength={191}
                                                    onChange={(event) => setExternalRefundReferences((current) => ({ ...current, [payment.id]: event.target.value }))}
                                                    disabled={fiscalProcessing}
                                                    placeholder="Referencia confirmada por banco/procesador"
                                                />
                                            </Field>
                                        ))}
                                    </FormGrid>
                                )}
                                <p className={styles.muted}>
                                    Los pagos en efectivo exigen un turno de caja abierto y generan un egreso compensatorio. Los pagos no efectivos no se marcarán revertidos sin referencia externa.
                                </p>
                            </FormSection>
                        )}
                    </div>
                )}
            </FullScreenModal>

            <InvoiceDetailsModal
                target={detailsTarget}
                onClose={() => setDetailsTarget(null)}
                onSaved={() => void loadInvoices(false)}
            />

            <FullScreenModal
                isOpen={splitCancelInvoice !== null}
                size="compact"
                onClose={closeSplitCancel}
                title={`Anular factura ${splitCancelInvoice?.invoiceNumber || ''}`}
                subtitle={`${/^comensal\b/i.test(splitCancelInvoice?.payerName || '') ? '' : 'Comensal '}${splitCancelInvoice?.payerName || ''}. Sólo se anula esta factura; las demás de la orden siguen vigentes.`}
                dirty={splitCancelReason.trim() !== '' && !splitCancelling}
                footer={({ requestClose }) => (
                    <>
                        <Button variant="ghost" onClick={requestClose} disabled={splitCancelling}>Cancelar</Button>
                        <Button
                            variant="danger"
                            icon={Ban}
                            onClick={() => void submitSplitCancel()}
                            loading={splitCancelling}
                            disabled={splitCancelling || splitCancelReason.trim().length < 5}
                        >
                            {splitCancelling ? 'Anulando…' : 'Confirmar anulación'}
                        </Button>
                    </>
                )}
            >
                <Field label="Motivo de la anulación" htmlFor="split-cancel-reason" required hint="Mínimo 5 caracteres.">
                    <Textarea
                        id="split-cancel-reason"
                        value={splitCancelReason}
                        onChange={(event) => setSplitCancelReason(event.target.value)}
                        minLength={5}
                        maxLength={500}
                        disabled={splitCancelling}
                        placeholder="Describe el hecho que origina la anulación"
                        autoFocus
                    />
                </Field>
            </FullScreenModal>
        </PageContent>
    );
}
