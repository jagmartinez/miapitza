import { useState, useEffect, useCallback, useRef } from 'react';
import { useAuth } from '../hooks/useAuth';
import { ordersAPI, invoicesAPI, cashShiftsAPI, warehousesAPI } from '../services/api';
import { canSendOrderToKitchen, canCancelOrder, canCreatePayment, canDeliverOrder, canOperateKitchenLineItems, canVoidKitchenLine, getUserRoleNames, hasAnyRole, hasPermission } from '../utils/authz';
import KitchenLineVoidModal from '../components/KitchenLineVoidModal';
import { isVoidableOrderLine, isVoidedOrderLine, orderLineVoidBlocker } from '../utils/orderLineVoid';
import { useDebounce } from '../utils/useDebounce';
import PaymentModal from '../components/PaymentModal';
import {
    AppSelect, Badge, Button, DataTable, DateInput, Field, FormSection, FullScreenModal, IconButton, Input,
    LoadErrorState, formatNumber, PageContent, PageHeader, TableToolbar, Tabs, Textarea,
    type Column, type Opt, type Tone,
} from '@/ui';
import {
    Send, CheckCircle, XCircle, CreditCard,
    Printer, Package, Search, Ban, Download, Pencil,
} from 'lucide-react';
import type { Order, SplitInvoice, Warehouse } from '../types';
import InvoiceDetailsModal, { type InvoiceDetailsTarget } from '../components/InvoiceDetailsModal';
import { useCurrency } from '../hooks/useCurrency';
import { centralShiftNotice, hasUsableCashShift } from '../utils/paymentAccess';
import { getOrderStatusLabel } from '../utils/orderStatus';
import { useAppToast } from '../context/ToastContext';
import { initializeWebSocket, subscribeWebSocket, WS_EVENTS } from '../utils/websocket';
import { DeliveryAttemptGate } from '../utils/deliveryAttempt';
import { readServerPagination } from '../utils/serverPagination';
import { preferredSaleWarehouseId } from '../utils/saleWarehouse';
import './Orders.css';
import { getApiErrorMessage } from '../utils/apiError';
import {
    renderInvoiceHtml, renderInvoiceLoadingHtml, renderInvoicesHtml, snapshotFromResponse, writeAndPrint,
} from '../utils/invoicePrint';
import { notifyError } from '../services/notify';

const ORDERS_PAGE_SIZE = 50;

interface ActiveShiftStatus {
    hasActiveShift: boolean;
    requiresClose: boolean;
    shift?: { cashRegister?: { branch?: { id: number } } } | null;
    centralShift?: { id: number; userName: string; branchId: number; requiresClose: boolean } | null;
}

const ORDER_STATUS_TABS = ['all', 'OPEN', 'SENT_TO_KITCHEN', 'READY', 'DELIVERED', 'PAID', 'CANCELLED'] as const;

export default function Orders() {
    const { user } = useAuth();
    const { formatMoney, symbol: currencySymbol } = useCurrency();
    const { success, error: showError, warning: showWarning } = useAppToast();
    const canSendKitchen = canSendOrderToKitchen(user);
    const canManageKitchen = canOperateKitchenLineItems(user);
    const canCancel = canCancelOrder(user);
    const canPayOrder = canCreatePayment(user);
    const canDeliver = canDeliverOrder(user);
    const canIssueInvoice = hasPermission(user, 'invoices.issue', ['SUPERADMIN', 'ADMIN', 'CAJERO']);
    const canViewInvoice = hasPermission(user, 'invoices.view', ['SUPERADMIN', 'ADMIN', 'CAJERO']);
    const canVoidLines = canVoidKitchenLine(user);
    const userRoleNames = getUserRoleNames(user);
    const isWaiterWithoutAdministrativeRole = userRoleNames.includes('MESERO')
        && !userRoleNames.some((role) => role === 'ADMIN' || role === 'SUPERADMIN');

    const [orders, setOrders] = useState<Order[]>([]);
    const [loading, setLoading] = useState(true);
    const [loadError, setLoadError] = useState(false);
    const [statusFilter, setStatusFilter] = useState<string>('all');
    const [page, setPage] = useState(1);
    const [totalOrders, setTotalOrders] = useState(0);
    // Total por estado (mismo rango y búsqueda) para los badges de todas las pestañas.
    const [statusCounts, setStatusCounts] = useState<Record<string, number>>({});
    const [selectedOrder, setSelectedOrder] = useState<Order | null>(null);
    const [voidLineItemId, setVoidLineItemId] = useState<number | null>(null);
    const [detailsTarget, setDetailsTarget] = useState<InvoiceDetailsTarget | null>(null);
    const [splitInvoices, setSplitInvoices] = useState<SplitInvoice[]>([]);
    const [isSidebarOpen, setIsSidebarOpen] = useState(false);
    const [searchQuery, setSearchQuery] = useState('');
    const debouncedSearch = useDebounce(searchQuery, 300);

    // Date Range Filter State
    const [dateRange, setDateRange] = useState<'24h' | '7d' | '30d' | 'custom'>('7d');
    const [customStartDate, setCustomStartDate] = useState('');
    const [customEndDate, setCustomEndDate] = useState('');

    // Payment Modal State
    const [showPaymentModal, setShowPaymentModal] = useState(false);
    const [paymentOrder, setPaymentOrder] = useState<Order | null>(null);
    const [activeShiftStatus, setActiveShiftStatus] = useState<ActiveShiftStatus | null>(null);
    const [preparingPaymentOrderId, setPreparingPaymentOrderId] = useState<number | null>(null);

    // Cancel modal state
    const [showCancelModal, setShowCancelModal] = useState(false);
    const [cancelOrder, setCancelOrder] = useState<Order | null>(null);
    const [cancelReason, setCancelReason] = useState('');
    const [cancelWarehouseId, setCancelWarehouseId] = useState<number | null>(null);
    const [cancelWarehouses, setCancelWarehouses] = useState<Warehouse[]>([]);
    const [cancelling, setCancelling] = useState(false);

    const [showDeliveryModal, setShowDeliveryModal] = useState(false);
    const [deliveryOrder, setDeliveryOrder] = useState<Order | null>(null);
    const [deliveryWarehouseId, setDeliveryWarehouseId] = useState<number | null>(null);
    const [deliveryWarehouses, setDeliveryWarehouses] = useState<Warehouse[]>([]);
    const [loadingWarehouses, setLoadingWarehouses] = useState(false);
    const [completingDelivery, setCompletingDelivery] = useState(false);
    const deliveryAttemptGateRef = useRef(new DeliveryAttemptGate());
    const loadOrdersRequestRef = useRef(0);

    const loadOrders = useCallback(async () => {
        const requestId = ++loadOrdersRequestRef.current;
        try {
            const now = new Date();
            let startDate: string;
            let endDate: string = now.toISOString();

            // Calculate start date based on selected range
            switch (dateRange) {
                case '24h':
                    startDate = new Date(now.getTime() - (24 * 60 * 60 * 1000)).toISOString();
                    break;
                case '7d':
                    startDate = new Date(now.getTime() - (7 * 24 * 60 * 60 * 1000)).toISOString();
                    break;
                case '30d':
                    startDate = new Date(now.getTime() - (30 * 24 * 60 * 60 * 1000)).toISOString();
                    break;
                case 'custom':
                    if (customStartDate && customEndDate) {
                        startDate = new Date(customStartDate).toISOString();
                        endDate = new Date(customEndDate + 'T23:59:59').toISOString();
                    } else {
                        // Default to last 24 hours if custom dates not set
                        startDate = new Date(now.getTime() - (24 * 60 * 60 * 1000)).toISOString();
                    }
                    break;
                default:
                    startDate = new Date(now.getTime() - (24 * 60 * 60 * 1000)).toISOString();
            }

            const countBase = { startDate, endDate, ...(debouncedSearch.trim() ? { search: debouncedSearch.trim() } : {}) };
            void Promise.all(ORDER_STATUS_TABS.map(async (status) => {
                try {
                    const r = await ordersAPI.getAll({ ...countBase, ...(status !== 'all' ? { status } : {}), page: 1, limit: 1 });
                    const rows = Array.isArray(r.data?.data) ? r.data.data : [];
                    return [status as string, readServerPagination(r.data, rows.length, 1, 1).total] as [string, number];
                } catch {
                    return null;
                }
            })).then((entries) => {
                if (requestId !== loadOrdersRequestRef.current) return;
                setStatusCounts(Object.fromEntries(entries.filter((e): e is [string, number] => e !== null)));
            });

            const response = await ordersAPI.getAll({
                startDate,
                endDate,
                // Status filtering happens on the server so totals/pages describe the filtered set.
                ...(statusFilter !== 'all' ? { status: statusFilter } : {}),
                // Text search runs server-side so pagination/totals describe the matches.
                ...(debouncedSearch.trim() ? { search: debouncedSearch.trim() } : {}),
                page,
                limit: ORDERS_PAGE_SIZE,
            });
            // A late response for an older date range must not overwrite newer results.
            if (requestId !== loadOrdersRequestRef.current) return true;
            const rows: Order[] = Array.isArray(response.data?.data) ? response.data.data : [];
            const pagination = readServerPagination(response.data, rows.length, ORDERS_PAGE_SIZE, page);
            setOrders(rows);
            setTotalOrders(pagination.total);
            // A refresh can shrink the result set (e.g. orders cancelled elsewhere); clamp to the last page.
            if (page > pagination.totalPages) setPage(pagination.totalPages);
            setLoadError(false);
            return true;
        } catch (error) {
            if (requestId !== loadOrdersRequestRef.current) return true;
            console.error('Error loading orders:', error);
            setLoadError(true);
            return false;
        } finally {
            if (requestId === loadOrdersRequestRef.current) setLoading(false);
        }
    }, [customEndDate, customStartDate, dateRange, debouncedSearch, page, statusFilter]);

    // Any filter change restarts from the first page.
    useEffect(() => {
        setPage(1);
    }, [statusFilter, dateRange, customStartDate, customEndDate, debouncedSearch]);

    const loadShiftStatus = useCallback(async (branchId?: number | null) => {
        try {
            const res = await cashShiftsAPI.getActiveStatus(branchId);
            setActiveShiftStatus(res.data.data as ActiveShiftStatus);
        } catch {
            // Unknown, not "no shift": cash stays blocked and the notice says it could not be verified.
            setActiveShiftStatus(null);
        }
    }, []);

    useEffect(() => {
        void loadShiftStatus();
    }, [loadShiftStatus]);

    useEffect(() => {
        void loadOrders();
    }, [loadOrders]);

    useEffect(() => {
        initializeWebSocket();
        const unsubscribe = subscribeWebSocket((message) => {
            if (!message?.type) return;
            if (
                message.type === WS_EVENTS.ORDER_CREATED ||
                message.type === WS_EVENTS.ORDER_SENT_TO_KITCHEN ||
                message.type === WS_EVENTS.ORDER_IN_PREPARATION ||
                message.type === WS_EVENTS.ORDER_READY ||
                message.type === WS_EVENTS.ORDER_COMPLETED ||
                message.type === WS_EVENTS.ORDER_UPDATE
            ) {
                void loadOrders();
            }
        });
        return unsubscribe;
    }, [loadOrders]);

    const handleViewDetails = (order: Order) => {
        setSelectedOrder(order);
        setIsSidebarOpen(true);
    };

    const handleUpdateStatus = async (orderId: number, newStatus: string) => {
        if (newStatus === 'SENT_TO_KITCHEN' && !canSendKitchen) {
            showWarning('Tu rol no puede enviar órdenes a cocina. Pide apoyo a un mesero o administrador.');
            return;
        }
        if (newStatus === 'READY' && !canManageKitchen) {
            showWarning('Solo cocina puede marcar una orden como lista.');
            return;
        }
        try {
            if (newStatus === 'SENT_TO_KITCHEN') {
                await ordersAPI.sendToKitchen(orderId);
            } else if (newStatus === 'READY') {
                await ordersAPI.markKitchenReady(orderId);
            } else {
                await ordersAPI.updateStatus(orderId, newStatus);
            }
            loadOrders();
            setIsSidebarOpen(false);
        } catch (error) {
            console.error('Error updating order status:', error);
            showError(getApiErrorMessage(error, 'Error al actualizar el estado de la orden'));
        }
    };

    const handlePaymentClick = async (order: Order) => {
        if (!canPayOrder || !canIssueInvoice) {
            showWarning('Tu rol necesita permisos de cobro y facturación. Pide apoyo a un cajero o administrador.');
            return;
        }
        setPreparingPaymentOrderId(order.id);
        try {
            let payableOrder = order;
            if (!order.preInvoicedAt && !order.invoiceNumber) {
                const preInvoiceResponse = await invoicesAPI.issuePreInvoice(order.id);
                if (!preInvoiceResponse.data?.data?.invoiceNumber) {
                    throw new Error('La prefactura no devolvió una referencia imprimible.');
                }
                payableOrder = {
                    ...order,
                    preInvoicedAt: preInvoiceResponse.data.data.date,
                };
            }

            try {
                const refreshed = await ordersAPI.getById(order.id);
                payableOrder = refreshed.data.data as Order;
            } catch (refreshError) {
                console.error('Pre-invoice issued but order refresh failed:', refreshError);
                notifyError(refreshError, 'La prefactura fue emitida, pero el detalle no pudo actualizarse (el cobro usará la última información disponible)', { type: 'warning' });
            }

            await loadOrders();
            // Central shift is resolved per the order's branch.
            await loadShiftStatus(payableOrder.branchId);
            setPaymentOrder(payableOrder);
            setShowPaymentModal(true);
            success('Prefactura confirmada. La orden está lista para cobrar.');
        } catch (error: unknown) {
            const message = typeof error === 'object' && error !== null && 'response' in error
                ? (error as { response?: { data?: { message?: string } } }).response?.data?.message
                : undefined;
            showError(message || 'No se pudo emitir la prefactura antes del cobro.');
        } finally {
            setPreparingPaymentOrderId(null);
        }
    };

    const handlePaymentComplete = (result?: {
        fiscalInvoice?: { invoiceNumber: string } | null;
        fiscalInvoiceError?: string | null;
        invoicePrinted?: boolean;
    }) => {
        setShowPaymentModal(false);
        setPaymentOrder(null);
        loadOrders();
        if (result?.fiscalInvoiceError) {
            showWarning(`El pago fue confirmado, pero la factura fiscal debe reintentarse: ${result.fiscalInvoiceError}`);
        } else if (result?.fiscalInvoice && !result.invoicePrinted) {
            showWarning('Pago y factura fiscal confirmados. El navegador bloqueó la impresión: usa «Imprimir ticket» o «Descargar PDF» en el detalle de la orden.');
        } else if (result?.fiscalInvoice) {
            success(`Pago confirmado y factura ${result.fiscalInvoice.invoiceNumber} emitida.`);
        }
        // Close sidebar if the paid order was the one open
        if (selectedOrder && paymentOrder && selectedOrder.id === paymentOrder.id) {
            setIsSidebarOpen(false);
        }
    };

    const loadBranchWarehouses = async (branchId: number) => {
        const response = await warehousesAPI.getAll({ branchId });
        return (response.data.data as Warehouse[]).filter(
            (warehouse) => warehouse.type === 'BRANCH' && warehouse.branchId === branchId
        );
    };

    const openCancelModal = async (order: Order) => {
        if (!canCancel) {
            showWarning('Tu rol no puede cancelar órdenes. Pide apoyo a un mesero o administrador.');
            return;
        }
        setCancelOrder(order);
        setCancelReason('');
        setCancelWarehouseId(null);
        setCancelWarehouses([]);
        setShowCancelModal(true);
        if (order.status !== 'OPEN') {
            setLoadingWarehouses(true);
            try {
                const warehouses = await loadBranchWarehouses(order.branchId);
                setCancelWarehouses(warehouses);
                setCancelWarehouseId(preferredSaleWarehouseId(warehouses));
            } catch (error) {
                showError(getApiErrorMessage(error, 'No se pudieron cargar las bodegas de la sucursal'));
            } finally {
                setLoadingWarehouses(false);
            }
        }
    };

    const handleCancelOrder = async () => {
        if (!cancelOrder) return;
        if (!canCancel) {
            showWarning('Tu rol no puede cancelar órdenes. Pide apoyo a un mesero o administrador.');
            return;
        }
        if (cancelOrder.status !== 'OPEN' && !cancelWarehouseId) {
            showWarning('Selecciona la bodega que registrará el desperdicio de los productos ya enviados.');
            return;
        }
        setCancelling(true);
        try {
            await ordersAPI.cancel(cancelOrder.id, cancelReason, cancelWarehouseId ?? undefined);
            loadOrders();
            setIsSidebarOpen(false);
            setShowCancelModal(false);
            setCancelOrder(null);
            setCancelReason('');
            setCancelWarehouseId(null);
        } catch (error) {
            console.error('Error cancelling order:', error);
            showError(getApiErrorMessage(error, 'Error al cancelar la orden'));
        } finally {
            setCancelling(false);
        }
    };

    const handleReprintInvoice = async (order: Order) => {
        try {
            const needsIssuance = !order.invoiceNumber;
            const invoice = order.invoiceNumber
                ? await invoicesAPI.getData(order.id)
                : await invoicesAPI.issue(order.id);
            const invoiceNumber = invoice.data.data.invoiceNumber as string;
            if (needsIssuance) await loadOrders();
            const pdf = await invoicesAPI.downloadPdf(order.id);
            const url = URL.createObjectURL(new Blob([pdf.data], { type: 'application/pdf' }));
            const link = document.createElement('a');
            link.href = url;
            link.download = `${invoiceNumber}.pdf`;
            link.click();
            URL.revokeObjectURL(url);
        } catch (error: unknown) {
            const message = typeof error === 'object' && error !== null && 'response' in error
                ? (error as { response?: { data?: { message?: string } } }).response?.data?.message
                : undefined;
            showError(message || 'No se pudo generar la factura oficial.');
        }
    };

    /** Imprime el ticket (80 mm) desde el snapshot fiscal; la ventana se abre dentro del clic para evitar el bloqueo de emergentes. */
    const handlePrintTicket = async (order: Order) => {
        const ticketWindow = window.open('', '_blank');
        if (!ticketWindow) {
            showError('No se pudo abrir el ticket. Permite ventanas emergentes e inténtalo de nuevo.');
            return;
        }
        try {
            ticketWindow.document.write(renderInvoiceLoadingHtml(order.id));
            ticketWindow.document.close();
            const res = await invoicesAPI.getData(order.id);
            writeAndPrint(ticketWindow, renderInvoiceHtml(res.data?.data));
        } catch (error) {
            if (!ticketWindow.closed) ticketWindow.close();
            showError(getApiErrorMessage(error, 'No se pudo preparar el ticket de la factura.'));
        }
    };

    /**
     * Orden dividida: imprime todas las facturas vigentes de sus comensales en UNA ventana
     * (una página por factura). Las anuladas no se reimprimen.
     */
    const handlePrintSplitInvoices = async (order: Order) => {
        const ticketWindow = window.open('', '_blank');
        if (!ticketWindow) {
            showError('No se pudo abrir el ticket. Permite ventanas emergentes e inténtalo de nuevo.');
            return;
        }
        try {
            ticketWindow.document.write(renderInvoiceLoadingHtml(order.id));
            ticketWindow.document.close();
            const res = await ordersAPI.listSplitInvoices(order.id);
            const rows: SplitInvoice[] = Array.isArray(res.data?.data) ? res.data.data : [];
            const issued = rows.filter((row) => row.fiscalStatus !== 'CANCELLED');
            if (issued.length === 0) throw new Error('La orden no tiene facturas de comensal vigentes para imprimir.');
            const snapshots = await Promise.all(issued.map(async (row) => {
                if (row.data && typeof row.data === 'object') return row.data;
                const detail = await invoicesAPI.getSplit(row.id);
                return snapshotFromResponse(detail.data?.data);
            }));
            writeAndPrint(ticketWindow, renderInvoicesHtml(snapshots));
        } catch (error) {
            if (!ticketWindow.closed) ticketWindow.close();
            showError(getApiErrorMessage(error, 'No se pudieron preparar las facturas de los comensales.'));
        }
    };

    // showError puede cambiar de identidad entre renders: se lee por ref para no re-disparar la carga.
    const showErrorRef = useRef(showError);
    showErrorRef.current = showError;
    const splitInvoicesRequestRef = useRef(0);
    const loadSplitInvoices = useCallback(async (orderId: number) => {
        const requestId = ++splitInvoicesRequestRef.current;
        try {
            const res = await ordersAPI.listSplitInvoices(orderId);
            if (requestId !== splitInvoicesRequestRef.current) return;
            setSplitInvoices(Array.isArray(res.data?.data) ? res.data.data : []);
        } catch (error) {
            if (requestId !== splitInvoicesRequestRef.current) return;
            setSplitInvoices((current) => (current.length ? [] : current));
            showErrorRef.current(getApiErrorMessage(error, 'No se pudieron cargar las facturas de los comensales.'));
        }
    }, []);

    const selectedOrderId = selectedOrder?.id;
    const selectedOrderIsSplit = selectedOrder?.invoiceFiscalStatus === 'SPLIT';
    useEffect(() => {
        // GET /orders/:id/split-invoices exige invoices.view: sin él (p. ej. mesero) no se consulta.
        if (!isSidebarOpen || !selectedOrderId || !selectedOrderIsSplit || !canViewInvoice) {
            splitInvoicesRequestRef.current += 1;
            setSplitInvoices((current) => (current.length ? [] : current));
            return;
        }
        void loadSplitInvoices(selectedOrderId);
    }, [canViewInvoice, isSidebarOpen, selectedOrderId, selectedOrderIsSplit, loadSplitInvoices]);

    const downloadFiscalCounterDocument = async (order: Order, kind: 'CREDIT_NOTE' | 'CANCELLATION') => {
        try {
            const response = kind === 'CREDIT_NOTE'
                ? await invoicesAPI.downloadCreditNotePdf(order.id)
                : await invoicesAPI.downloadCancellationPdf(order.id);
            const fileName = kind === 'CREDIT_NOTE'
                ? (order.fiscalCreditNote?.number || `nota-credito-${order.id}`)
                : `anulacion-${order.invoiceNumber || order.id}`;
            const url = URL.createObjectURL(new Blob([response.data], { type: 'application/pdf' }));
            const link = document.createElement('a');
            link.href = url;
            link.download = `${fileName}.pdf`;
            link.click();
            URL.revokeObjectURL(url);
        } catch (error) {
            showError(getApiErrorMessage(error, 'No se pudo descargar el contraflujo fiscal'));
        }
    };

    const openDeliveryModal = async (order: Order) => {
        setDeliveryOrder(order);
        setDeliveryWarehouseId(null);
        setDeliveryWarehouses([]);
        setShowDeliveryModal(true);
        setLoadingWarehouses(true);
        try {
            const warehouses = await loadBranchWarehouses(order.branchId);
            setDeliveryWarehouses(warehouses);
            // Branch default sale warehouse first, else the only one.
            setDeliveryWarehouseId(preferredSaleWarehouseId(warehouses));
        } catch (error) {
            showError(getApiErrorMessage(error, 'No se pudieron cargar las bodegas de la sucursal'));
        } finally {
            setLoadingWarehouses(false);
        }
    };

    const handleCompleteDelivery = async () => {
        if (!deliveryOrder || !deliveryWarehouseId) {
            showWarning('Selecciona la bodega de la que se descontará el inventario.');
            return;
        }

        const orderId = deliveryOrder.id;
        const warehouseId = deliveryWarehouseId;
        await deliveryAttemptGateRef.current.execute({
            request: () => ordersAPI.complete(orderId, warehouseId),
            onSuccess: async () => {
                const refreshed = await loadOrders();
                setIsSidebarOpen(false);
                setShowDeliveryModal(false);
                setDeliveryOrder(null);
                setDeliveryWarehouseId(null);
                success(`Orden #${orderId} entregada. El inventario fue descontado de la bodega seleccionada.`);
                if (!refreshed) {
                    throw new Error('La entrega se aplicó, pero la lista de órdenes no pudo actualizarse.');
                }
            },
            onError: (message, error) => {
                console.error('Error completing delivery:', error);
                showError(message);
            },
            onSuccessError: (error) => {
                console.error('Delivery completed but order refresh failed:', error);
                showError('La orden fue entregada, pero no se pudo actualizar la lista. Recarga la página.');
            },
            onPendingChange: setCompletingDelivery,
            fallbackMessage: 'No se pudo entregar la orden ni descontar el inventario.',
        });
    };

    const getStatusText = (status: string) => {
        return getOrderStatusLabel(status as Order['status']);
    };

    const getStatusTone = (status: string): Tone => {
        switch (status) {
            case 'OPEN': return 'primary';
            case 'SENT_TO_KITCHEN':
            case 'IN_PREPARATION': return 'warning';
            case 'READY':
            case 'DELIVERED': return 'success';
            default: return 'neutral';
        }
    };

    const financialLabel = (order: Order) => (
        order.financialStatus === 'PAID' ? 'Pagada' : order.financialStatus === 'PARTIAL' ? 'Pago parcial' : 'Pendiente de pago'
    );
    const financialTone = (order: Order): Tone => (
        order.financialStatus === 'PAID' ? 'success' : order.financialStatus === 'PARTIAL' ? 'warning' : 'neutral'
    );

    const getActionButtons = (order: Order) => {
        const buttons = [];

        if (order.status === 'OPEN' && canSendKitchen) {
            buttons.push(
                <Button key="send" variant="primary" icon={Send} onClick={() => handleUpdateStatus(order.id, 'SENT_TO_KITCHEN')}>
                    Enviar a Cocina
                </Button>
            );
        }

        if (canManageKitchen && (order.status === 'SENT_TO_KITCHEN' || order.status === 'IN_PREPARATION')) {
            buttons.push(
                <Button key="ready" variant="primary" icon={CheckCircle} onClick={() => handleUpdateStatus(order.id, 'READY')}>
                    Marcar Lista
                </Button>
            );
        }

        if (canDeliver && order.status === 'READY' && (order.financialStatus === 'PAID' || Math.round(Number(order.total) * 100) === 0)) {
            buttons.push(
                <Button key="delivered" variant="primary" icon={Package} onClick={() => void openDeliveryModal(order)}>
                    Entregar
                </Button>
            );
        }

        if (
            order.status !== 'CANCELLED'
            && order.financialStatus !== 'PAID'
            && canPayOrder
            && canIssueInvoice
        ) {
            buttons.push(
                <Button
                    key="pay"
                    variant="primary"
                    icon={CreditCard}
                    loading={preparingPaymentOrderId === order.id}
                    disabled={preparingPaymentOrderId === order.id}
                    onClick={() => void handlePaymentClick(order)}
                >
                    {preparingPaymentOrderId === order.id ? 'Preparando…' : 'Cobrar'}
                </Button>
            );
        }

        const wasSentToKitchen = order.items.some((item) => item.sentAt != null);
        if (
            order.financialStatus === 'UNPAID'
            && order.status !== 'CANCELLED'
            && !order.invoiceNumber
            && !order.preInvoicedAt
            && canCancel
            && !(isWaiterWithoutAdministrativeRole && wasSentToKitchen)
        ) {
            buttons.push(
                <Button key="cancel" variant="danger" icon={XCircle} onClick={() => void openCancelModal(order)}>
                    Cancelar
                </Button>
            );
        }

        const isSplitInvoiced = order.invoiceFiscalStatus === 'SPLIT';
        if (isSplitInvoiced) {
            // Orden dividida: no hay factura de orden; cada comensal tiene la suya.
            if (canViewInvoice) buttons.push(
                <Button key="split-print" variant="secondary" icon={Printer} onClick={() => void handlePrintSplitInvoices(order)}>
                    Imprimir facturas de comensal
                </Button>
            );
        } else if (
            order.invoiceNumber
            || (
                canIssueInvoice
                && order.financialStatus === 'PAID'
                && Boolean(order.preInvoicedAt)
            )
        ) {
            buttons.push(
                <Button key="reprint" variant="secondary" icon={order.invoiceNumber ? Download : Printer} onClick={() => void handleReprintInvoice(order)}>
                    {order.invoiceNumber ? 'Descargar PDF' : 'Emitir Factura Original'}
                </Button>
            );
            if (order.invoiceNumber) {
                buttons.push(
                    <Button key="ticket" variant="secondary" icon={Printer} onClick={() => void handlePrintTicket(order)}>
                        Imprimir ticket
                    </Button>
                );
                if (canIssueInvoice && (order.invoiceFiscalStatus ?? 'ISSUED') === 'ISSUED') {
                    buttons.push(
                        <Button
                            key="invoice-details"
                            variant="secondary"
                            icon={Pencil}
                            onClick={() => setDetailsTarget({ kind: 'ORDER', orderId: order.id, invoiceNumber: order.invoiceNumber! })}
                        >
                            Editar datos de factura
                        </Button>
                    );
                }
            }
        }
        if (order.fiscalCreditNote) {
            buttons.push(
                <Button key="credit-note" variant="secondary" onClick={() => void downloadFiscalCounterDocument(order, 'CREDIT_NOTE')}>
                    Nota de crédito
                </Button>
            );
        }
        if (order.fiscalInvoiceCancellation) {
            buttons.push(
                <Button key="invoice-cancellation" variant="secondary" onClick={() => void downloadFiscalCounterDocument(order, 'CANCELLATION')}>
                    Constancia de anulación
                </Button>
            );
        }

        return buttons;
    };

    // Text search is applied by the server (`search` param) across every page.
    const filteredOrders = orders.filter(o => statusFilter === 'all'
        || (statusFilter === 'PAID' ? o.financialStatus === 'PAID' : o.status === statusFilter));

    const statusOptions: { value: (typeof ORDER_STATUS_TABS)[number]; label: string }[] = [
        { value: 'all', label: 'Todas' },
        { value: 'OPEN', label: 'Abierta' },
        { value: 'SENT_TO_KITCHEN', label: 'En cocina' },
        { value: 'READY', label: 'Lista' },
        { value: 'DELIVERED', label: 'Entregada' },
        { value: 'PAID', label: 'Pagada' },
        { value: 'CANCELLED', label: 'Cancelada' },
    ];
    const dateOptions: Opt<'24h' | '7d' | '30d' | 'custom'>[] = [
        { value: '24h', label: 'Últimas 24 horas' },
        { value: '7d', label: 'Últimos 7 días' },
        { value: '30d', label: 'Últimos 30 días' },
        { value: 'custom', label: 'Rango personalizado' },
    ];
    const rangeLabel = dateOptions.find((o) => o.value === dateRange)?.label ?? '';

    const printSplitInvoice = async (row: SplitInvoice) => {
        const ticketWindow = window.open('', '_blank');
        if (!ticketWindow) {
            showError('No se pudo abrir el ticket. Permite ventanas emergentes e inténtalo de nuevo.');
            return;
        }
        try {
            ticketWindow.document.write(renderInvoiceLoadingHtml(row.orderId));
            ticketWindow.document.close();
            const res = await invoicesAPI.getSplit(row.id);
            writeAndPrint(ticketWindow, renderInvoiceHtml(snapshotFromResponse(res.data?.data)));
        } catch (error) {
            if (!ticketWindow.closed) ticketWindow.close();
            showError(getApiErrorMessage(error, 'No se pudo preparar el ticket de la factura.'));
        }
    };

    const splitInvoiceColumns: Column<SplitInvoice>[] = [
        { key: 'invoiceNumber', header: 'Número' },
        { key: 'payerName', header: 'Comensal' },
        {
            key: 'fiscalStatus', header: 'Estado', type: 'status',
            render: (row) => (
                <Badge tone={row.fiscalStatus === 'CANCELLED' ? 'neutral' : 'success'} dot>
                    {row.fiscalStatus === 'CANCELLED' ? 'Anulada' : 'Emitida'}
                </Badge>
            ),
        },
        {
            key: 'actions', header: '', width: '88px', type: 'actions',
            render: (row) => (
                <span className="order-detail__row-actions">
                    <IconButton size="sm" icon={Printer} tooltip="Imprimir ticket" label={`Imprimir ticket de ${row.invoiceNumber}`} onClick={() => void printSplitInvoice(row)} />
                    {canIssueInvoice && row.fiscalStatus !== 'CANCELLED' && (
                        <IconButton
                            size="sm"
                            icon={Pencil}
                            tooltip="Editar datos de factura"
                            label={`Editar datos de factura ${row.invoiceNumber}`}
                            onClick={() => setDetailsTarget({ kind: 'SPLIT', splitInvoiceId: row.id, invoiceNumber: row.invoiceNumber, payerName: row.payerName })}
                        />
                    )}
                </span>
            ),
        },
    ];

    const columns: Column<Order>[] = [
        { key: 'id', header: '#', render: (o) => `#${o.id}` },
        { key: 'time', header: 'Hora', type: 'time', render: (o) => new Date(o.createdAt).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' }) },
        { key: 'status', header: 'Estado', type: 'status', render: (o) => <Badge tone={getStatusTone(o.status)} dot>{getStatusText(o.status)}</Badge> },
        { key: 'financial', header: 'Pago', type: 'status', render: (o) => <Badge tone={financialTone(o)}>{financialLabel(o)}</Badge> },
        { key: 'table', header: 'Mesa', render: (o) => (o.table ? `Mesa ${o.table.number}` : 'Para llevar') },
        { key: 'waiter', header: 'Mesero', render: (o) => o.user?.name || 'N/D' },
        { key: 'customer', header: 'Cliente', hideBelow: 'lg', render: (o) => o.customerName || '' },
        { key: 'items', header: 'Ítems', type: 'qty', decimals: 0, accessor: (o) => o.items?.length ?? 0 },
        { key: 'total', header: `Total (${currencySymbol})`, type: 'money', accessor: (o) => Number(o.total) },
    ];

    type OrderItemRow = Order['items'][number];
    const lineColumns: Column<OrderItemRow>[] = [
        { key: 'qty', header: 'Cant.', type: 'qty', decimals: 0, accessor: (item) => (isVoidedOrderLine(item) ? item.voidedQuantity : item.quantity) },
        {
            key: 'name',
            header: 'Producto',
            render: (item) => isVoidedOrderLine(item) ? (
                <span className="order-line is-voided" title={item.voidReason || undefined}>
                    <span className="order-line__name">{item.menuItem?.name || 'Item eliminado'}</span>
                    {item.voidReason && <small>Anulado: {item.voidReason}</small>}
                </span>
            ) : (
                <span className="order-line">
                    <span className="order-line__name">{item.menuItem?.name || 'Item eliminado'}</span>
                    {item.notes && <small>{item.notes}</small>}
                </span>
            ),
        },
        {
            key: 'unitPrice',
            header: `P. unitario (${currencySymbol})`,
            type: 'money',
            accessor: (item) => (isVoidedOrderLine(item) ? null : Number(item.price)),
            render: (item) => (isVoidedOrderLine(item) ? null : formatNumber(Number(item.price), 2)),
        },
        {
            key: 'amount',
            header: `Importe (${currencySymbol})`,
            type: 'money',
            accessor: (item) => (isVoidedOrderLine(item) ? null : Number(item.subtotal)),
            render: (item) => (isVoidedOrderLine(item) ? <Badge tone="danger">Anulado</Badge> : formatNumber(Number(item.subtotal), 2)),
        },
        {
            key: 'actions',
            header: 'Acciones',
            type: 'actions',
            render: (item) => (!isVoidedOrderLine(item) && selectedOrder && canVoidLines && isVoidableOrderLine(item) && !orderLineVoidBlocker(selectedOrder) ? (
                <IconButton size="sm" icon={Ban} tone="danger" tooltip="Anular línea y registrar merma" label={`Anular ${item.menuItem?.name || 'línea'}`} onClick={() => setVoidLineItemId(item.id)} />
            ) : null),
        },
    ];

    // Acciones de la orden en el pie del modal: cancelar a la izquierda, el resto a la derecha.
    const orderActions = selectedOrder ? getActionButtons(selectedOrder) : [];
    const orderFooterStart = orderActions.filter((b) => b.key === 'cancel');
    const orderFooterEnd = orderActions.filter((b) => b.key !== 'cancel');
    const loadErrorMessage = 'No se pudieron cargar las órdenes. Los datos mostrados pueden estar desactualizados.';
    const formatDateTime = (value: string) => new Date(value).toLocaleString('es-ES', {
        day: '2-digit',
        month: 'short',
        hour: '2-digit',
        minute: '2-digit',
    });

    return (
        <PageContent>
            <PageHeader
                title="Gestión de órdenes"
                description={`Control operativo de sala y cocina · ${rangeLabel}`}
            />

            <Tabs
                ariaLabel="Estado de la orden"
                active={statusFilter}
                onChange={setStatusFilter}
                tabs={statusOptions.map((o) => ({
                    id: o.value,
                    label: o.label,
                    badge: loadError ? undefined : o.value === statusFilter && !loading ? totalOrders : statusCounts[o.value],
                }))}
            />

            <TableToolbar>
                <Input
                    type="search"
                    prefix={<Search size={16} aria-hidden="true" />}
                    aria-label="Buscar órdenes por número, mesa, mesero, cliente o factura"
                    placeholder="Buscar por #, mesa, mesero o cliente..."
                    value={searchQuery}
                    onChange={(e) => setSearchQuery(e.target.value)}
                />
                <AppSelect<'24h' | '7d' | '30d' | 'custom'>
                    aria-label="Filtrar por fecha"
                    options={dateOptions}
                    value={dateRange}
                    onChange={(v) => { if (v) setDateRange(v); }}
                    isClearable={false}
                    placeholder="Filtrar por fecha"
                />
                {dateRange === 'custom' && (
                    <DateInput aria-label="Desde" value={customStartDate} onChange={(e) => setCustomStartDate(e.target.value)} />
                )}
                {dateRange === 'custom' && (
                    <DateInput aria-label="Hasta" value={customEndDate} onChange={(e) => setCustomEndDate(e.target.value)} />
                )}
            </TableToolbar>

            {/* Con filas ya cargadas se conservan (pueden estar desactualizadas) y el aviso queda encima. */}
            {loadError && filteredOrders.length > 0 && (
                <LoadErrorState message={loadErrorMessage} onRetry={() => void loadOrders()} />
            )}

            <DataTable
                ariaLabel="Órdenes"
                columns={columns}
                rows={filteredOrders}
                rowKey={(o) => o.id}
                loading={loading}
                error={loadError && filteredOrders.length === 0 ? loadErrorMessage : null}
                onRetry={() => void loadOrders()}
                resetKey={`${statusFilter}|${debouncedSearch}|${dateRange}`}
                pagination={{ mode: 'server', page, pageSize: ORDERS_PAGE_SIZE, total: totalOrders, onChange: (nextPage) => setPage(nextPage) }}
                pageSizeOptions={[ORDERS_PAGE_SIZE]}
                onRowClick={handleViewDetails}
                empty="No hay órdenes con los filtros seleccionados."
            />

            <FullScreenModal
                isOpen={isSidebarOpen}
                onClose={() => setIsSidebarOpen(false)}
                title={`Orden #${selectedOrder?.id ?? ''}`}
                subtitle={selectedOrder ? `${selectedOrder.table ? `Mesa ${selectedOrder.table.number}` : 'Para Llevar'} · ${formatDateTime(selectedOrder.createdAt)}` : undefined}
                status={selectedOrder ? <Badge tone={getStatusTone(selectedOrder.status)} dot>{getStatusText(selectedOrder.status)}</Badge> : undefined}
                footerStart={orderFooterStart.length > 0 ? orderFooterStart : undefined}
                footer={orderFooterEnd.length > 0 ? orderFooterEnd : undefined}
            >
                {selectedOrder && (
                    <div className="order-detail">
                        <dl className="order-detail__list" aria-label="Datos de la orden">
                            <div>
                                <dt>Mesa</dt>
                                <dd>{selectedOrder.table ? `Mesa ${selectedOrder.table.number}` : 'Para Llevar'}</dd>
                            </div>
                            <div>
                                <dt>Mesero</dt>
                                <dd className="order-detail__waiter">
                                    {selectedOrder.user?.color && (
                                        <span
                                            className="order-detail__waiter-dot"
                                            style={{ backgroundColor: selectedOrder.user.color }}
                                            aria-hidden="true"
                                        />
                                    )}
                                    {selectedOrder.user?.name || 'Sin asignar'}
                                </dd>
                            </div>
                            <div>
                                <dt>Fecha y Hora</dt>
                                <dd>{formatDateTime(selectedOrder.createdAt)}</dd>
                            </div>
                            <div>
                                <dt>Estado financiero</dt>
                                <dd><Badge tone={financialTone(selectedOrder)}>{financialLabel(selectedOrder)}</Badge></dd>
                            </div>
                            {selectedOrder.customerName && (
                                <div>
                                    <dt>Cliente</dt>
                                    <dd>{selectedOrder.customerName}</dd>
                                </div>
                            )}
                            {selectedOrder.invoiceFiscalStatus === 'SPLIT' && (
                                <div>
                                    <dt>Estado fiscal</dt>
                                    <dd>Facturada por comensal</dd>
                                </div>
                            )}
                            {selectedOrder.invoiceNumber && (
                                <div>
                                    <dt>Estado fiscal</dt>
                                    <dd>
                                        {selectedOrder.invoiceFiscalStatus === 'CREDITED'
                                            ? `Acreditada · ${selectedOrder.fiscalCreditNote?.number || ''}`
                                            : selectedOrder.invoiceFiscalStatus === 'CANCELLED'
                                                ? 'Anulada'
                                                : 'Emitida'}
                                    </dd>
                                </div>
                            )}
                        </dl>

                        {selectedOrder.status === 'CANCELLED' && (selectedOrder.cancelledBy || selectedOrder.cancelReason || selectedOrder.cancelledAt) && (
                            <section className="order-detail__section" aria-label="Cancelación">
                                <h3 className="order-detail__heading order-detail__heading--danger">Cancelación</h3>
                                <dl className="order-detail__list">
                                    {selectedOrder.cancelledBy && (
                                        <div>
                                            <dt>Cancelada por</dt>
                                            <dd>{selectedOrder.cancelledBy.name}</dd>
                                        </div>
                                    )}
                                    {selectedOrder.cancelReason && (
                                        <div>
                                            <dt>Motivo</dt>
                                            <dd>{selectedOrder.cancelReason}</dd>
                                        </div>
                                    )}
                                    {selectedOrder.cancelledAt && (
                                        <div>
                                            <dt>Fecha cancelación</dt>
                                            <dd>{new Date(selectedOrder.cancelledAt).toLocaleString('es-ES')}</dd>
                                        </div>
                                    )}
                                </dl>
                            </section>
                        )}

                        {selectedOrder.invoiceFiscalStatus === 'SPLIT' && canViewInvoice && (
                            <section className="order-detail__section" aria-label="Facturas de comensal">
                                <h3 className="order-detail__heading">Facturas de comensal ({splitInvoices.length})</h3>
                                <DataTable<SplitInvoice>
                                    ariaLabel="Facturas de comensal"
                                    variant="flat"
                                    columns={splitInvoiceColumns}
                                    rows={splitInvoices}
                                    rowKey={(row) => row.id}
                                    hidePaginationIfSinglePage
                                    empty="Sin facturas de comensal registradas."
                                />
                            </section>
                        )}

                        <section className="order-detail__section" aria-label="Productos de la orden">
                            <h3 className="order-detail__heading">Productos ({selectedOrder.items?.length || 0})</h3>
                            <DataTable<OrderItemRow>
                                ariaLabel="Productos de la orden"
                                variant="flat"
                                columns={lineColumns}
                                rows={selectedOrder.items ?? []}
                                rowKey={(item) => item.id || item.menuItemId}
                                hidePaginationIfSinglePage
                                defaultPageSize={25}
                                empty="Esta orden no tiene productos."
                            />
                        </section>

                        <dl className="order-detail__totals" aria-label="Totales">
                            {(() => {
                                const lineSum = selectedOrder.items
                                    .filter((item) => !isVoidedOrderLine(item))
                                    .reduce((sum, item) => sum + Number(item.subtotal || 0), 0);
                                const subtotal = selectedOrder.subtotal != null ? Number(selectedOrder.subtotal) : lineSum;
                                const discount = Number(selectedOrder.discount || 0);
                                const tip = Number(selectedOrder.tipAmount || 0);
                                const tax = Number(selectedOrder.tax || 0);
                                const other = Number(selectedOrder.total) - (subtotal - discount + tax + tip);
                                const rows: Array<[string, number]> = [['Subtotal', subtotal]];
                                if (discount > 0) rows.push(['Descuento', -discount]);
                                if (tax > 0) rows.push(['Impuesto', tax]);
                                if (Math.abs(other) >= 0.01) rows.push([other > 0 ? 'Impuestos y cargos' : 'Ajuste', other]);
                                if (tip > 0) rows.push(['Propina', tip]);
                                return rows.map(([label, value]) => (
                                    <div key={label}>
                                        <dt>{label}</dt>
                                        <dd>{formatMoney(value)}</dd>
                                    </div>
                                ));
                            })()}
                            <div className="order-detail__grand">
                                <dt>Total a Pagar</dt>
                                <dd>{formatMoney(Number(selectedOrder.total))}</dd>
                            </div>
                        </dl>
                    </div>
                )}
            </FullScreenModal>


            <InvoiceDetailsModal
                target={detailsTarget}
                onClose={() => setDetailsTarget(null)}
                onSaved={() => {
                    void loadOrders();
                    if (!selectedOrder) return;
                    if (selectedOrder.invoiceFiscalStatus === 'SPLIT') {
                        void loadSplitInvoices(selectedOrder.id);
                        return;
                    }
                    // El detalle abierto muestra el cliente de la orden: se refresca con lo guardado.
                    const orderId = selectedOrder.id;
                    void ordersAPI.getById(orderId)
                        .then((res) => {
                            const updated = res.data?.data as Order | undefined;
                            if (updated) setSelectedOrder((current) => (current && current.id === orderId ? { ...current, ...updated } : current));
                        })
                        .catch(() => undefined);
                }}
            />

            <KitchenLineVoidModal
                isOpen={voidLineItemId !== null}
                order={selectedOrder}
                initialItemId={voidLineItemId}
                onClose={() => setVoidLineItemId(null)}
                onVoided={(updated) => {
                    if (updated) setSelectedOrder((current) => (current && current.id === updated.id ? { ...current, ...updated } : current));
                    void loadOrders();
                }}
            />

            {/* Payment Modal */}
            {
                showPaymentModal && paymentOrder && (
                    <PaymentModal
                        isOpen={showPaymentModal}
                        onClose={() => setShowPaymentModal(false)}
                        orderId={paymentOrder.id}
                        orderTotal={Number(paymentOrder.total)}
                        order={paymentOrder}
                        onPaymentSuccess={handlePaymentComplete}
                        currencySymbol={currencySymbol}
                        hasUsableCashShift={hasUsableCashShift(activeShiftStatus, paymentOrder.branchId)}
                        cashShiftNotice={centralShiftNotice(activeShiftStatus, paymentOrder.branchId, hasAnyRole(user, ['SUPERADMIN', 'ADMIN', 'CAJERO']))}
                    />
                )
            }

            <FullScreenModal
                isOpen={showDeliveryModal}
                onClose={() => {
                    if (completingDelivery) return;
                    setShowDeliveryModal(false);
                    setDeliveryOrder(null);
                    setDeliveryWarehouseId(null);
                }}
                title={`Entregar orden #${deliveryOrder?.id ?? ''}`}
                footer={({ requestClose }) => (
                    <>
                        <Button variant="secondary" onClick={requestClose} disabled={completingDelivery}>Volver</Button>
                        <Button
                            variant="primary"
                            onClick={() => void handleCompleteDelivery()}
                            disabled={!deliveryWarehouseId || loadingWarehouses || completingDelivery}
                            loading={completingDelivery}
                        >
                            {completingDelivery ? 'Entregando…' : 'Confirmar Entrega'}
                        </Button>
                    </>
                )}
            >
                <FormSection title="Bodega de descuento" description="La orden seguirá visible como pendiente hasta confirmar la entrega. Selecciona la bodega de la sucursal: al entregar se descontará allí el inventario.">
                    <Field label="Bodega" htmlFor="delivery-warehouse" required>
                        <AppSelect<number>
                            inputId="delivery-warehouse"
                            options={deliveryWarehouses.map((warehouse) => ({ value: warehouse.id, label: `${warehouse.name} (${warehouse.code})` }))}
                            value={deliveryWarehouseId}
                            onChange={setDeliveryWarehouseId}
                            placeholder={loadingWarehouses ? 'Cargando bodegas...' : deliveryWarehouses.length === 0 ? 'No hay bodegas de sucursal disponibles' : 'Seleccionar bodega...'}
                            noOptionsText="No hay bodegas de sucursal disponibles"
                        />
                    </Field>
                </FormSection>
            </FullScreenModal>

            <FullScreenModal
                isOpen={showCancelModal}
                onClose={() => { setShowCancelModal(false); setCancelOrder(null); setCancelReason(''); setCancelWarehouseId(null); }}
                title={`Cancelar orden #${cancelOrder?.id ?? ''}`}
                dirty={cancelReason.trim().length > 0}
                footer={({ requestClose }) => (
                    <>
                        <Button variant="secondary" onClick={requestClose} disabled={cancelling}>Volver</Button>
                        <Button
                            variant="danger"
                            onClick={() => void handleCancelOrder()}
                            loading={cancelling}
                            disabled={!cancelReason.trim() || (cancelOrder?.status !== 'OPEN' && !cancelWarehouseId)}
                        >
                            Confirmar cancelación
                        </Button>
                    </>
                )}
            >
                <FormSection title="Motivo" description="Esta acción quedará registrada en el historial de auditoría.">
                    <Field label="Motivo de cancelación" htmlFor="cancel-reason" required>
                        <Textarea
                            id="cancel-reason"
                            value={cancelReason}
                            onChange={(e) => setCancelReason(e.target.value)}
                            placeholder="Motivo de cancelación (requerido)..."
                            autoFocus
                        />
                    </Field>
                    {cancelOrder?.status !== 'OPEN' && (
                        <Field label="Bodega para registrar la merma" htmlFor="cancel-warehouse" required>
                            <AppSelect<number>
                                inputId="cancel-warehouse"
                                options={cancelWarehouses.map((warehouse) => ({ value: warehouse.id, label: `${warehouse.name} (${warehouse.code})` }))}
                                value={cancelWarehouseId}
                                onChange={setCancelWarehouseId}
                                placeholder={loadingWarehouses ? 'Cargando bodegas...' : cancelWarehouses.length === 0 ? 'No hay bodegas de sucursal disponibles' : 'Bodega para registrar la merma...'}
                                noOptionsText="No hay bodegas de sucursal disponibles"
                            />
                        </Field>
                    )}
                </FormSection>
            </FullScreenModal>
        </PageContent>
    );
}
