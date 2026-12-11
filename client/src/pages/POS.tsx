import { useState, useEffect, useRef, useMemo, useCallback, type CSSProperties } from 'react';
import { useNavigate } from 'react-router-dom';
import { useAuth } from '../hooks/useAuth';
import { tablesAPI, menuAPI, ordersAPI, settingsAPI, cashShiftsAPI, promotionsAPI, categoriesAPI, menuBrandsAPI, warehousesAPI, invoicesAPI } from '../services/api';
import { offlineManager } from '../services/offlineManager';
import { useDebounce } from '../utils/useDebounce';
import { initializeWebSocket, subscribeWebSocket, WS_EVENTS } from '../utils/websocket';
import {
    getUserAccentColor,
    hasAnyRole,
    canSendOrderToKitchen,
    canCancelOrder,
    canCreatePayment,
    canVoidKitchenLine,
    hasPermission
} from '../utils/authz';
import KitchenLineVoidModal from '../components/KitchenLineVoidModal';
import { orderLineVoidBlocker, voidableOrderLines } from '../utils/orderLineVoid';
import { getOrderStatusLabel } from '../utils/orderStatus';
import { useConfirmDialog } from '../context/ConfirmContext';
import { useAppToast } from '../context/ToastContext';
import TableSelectionModal from '../components/TableSelectionModal';
import OrderCart from '../components/OrderCart';
import SeatSelector from '../components/pos/SeatSelector';
import { useSeatAccounts } from '../hooks/useSeatAccounts';
import { cartMergeKey, cartSeatFor, seatCountFor, toAddItemPayload, toOrderItemPayload, type SeatTarget } from '../utils/seatAccounts';
import PaymentModal from '../components/PaymentModal';
import NumericKeypad from '../components/NumericKeypad';
import {
    AppSelect, Badge, Button, Checkbox, EmptyState, Field, FormGrid, FullScreenModal, IconButton, Input, SegmentedControl, Spinner, Tabs, Textarea,
} from '@/ui';
import ThemeToggle from '../components/ThemeToggle';
import POSProductCard from '../components/POSProductCard';
import { LoadingOverlay } from '../components/LoadingSpinner';
import { Send, CreditCard, Printer, X, Search, Grid3x3, AlertTriangle, ChevronLeft } from 'lucide-react';
import type { MenuItem, ModifierGroupWithModifiers, ModifierOption, Order, Table, Warehouse } from '../types';
import { useCurrency } from '../hooks/useCurrency';
import { centralShiftNotice, hasUsableCashShift, needsShiftWarning } from '../utils/paymentAccess';
import { isCategoryVisibleInMenu } from '../utils/categoryVisibility';
import { DeliveryAttemptGate } from '../utils/deliveryAttempt';
import { preferredSaleWarehouseId } from '../utils/saleWarehouse';
import { indexAvailability, stockBadgeFor, type MenuAvailabilityResponse, type MenuItemAvailability } from '../utils/stockAvailability';
import { getIdempotentAttempt, isAmbiguousMutationFailure, type IdempotentAttempt } from '../utils/idempotency';
import {
    findTableAccountForTable,
    isEligibleForPosOrderBucket,
} from '../utils/posOrderBucket';
import './POS.css';
import { getApiErrorMessage } from '../utils/apiError';
import { promotionPreviewItems } from '../utils/promotionRules';
import { notifyError } from '../services/notify';

interface OfflineResponse {
    _offline?: boolean;
    [key: string]: unknown;
}

/**
 * Some lines of a batch added to an existing order were saved before a line was
 * definitively rejected. The saved lines are already out of the cart, so a resend
 * never duplicates them; `reason` is the rejection of the failed line.
 */
class PartialCartPersistError extends Error {
    constructor(
        readonly orderId: number,
        readonly savedCount: number,
        readonly totalCount: number,
        readonly failedLineName: string,
        readonly reason: unknown,
        readonly offlineQueued: boolean,
        readonly dependencyKey: string | null,
    ) {
        super('Partial cart persist');
        this.name = 'PartialCartPersistError';
    }
}

function partialCartPersistMessage(error: PartialCartPersistError): string {
    return `Se guardaron ${error.savedCount} de ${error.totalCount} productos en la orden #${error.orderId}; `
        + `"${error.failedLineName}" no se pudo agregar: ${getApiErrorMessage(error.reason)} `
        + 'Lo que no se guardó sigue en el carrito.';
}

interface SelectedModifier {
    id: number;
    name: string;
    price: number;
}

type WarehouseOption = { value: number; label: string };

interface CartItem {
    // Stable per-line id: several lines can share the same menuItemId when they
    // carry different modifier selections, so quantity/remove must key off this.
    lineId: string;
    menuItemId: number;
    menuItem: MenuItem;
    quantity: number;
    // Unit price already includes the selected modifiers' extra price.
    price: number;
    notes: string;
    modifiers: SelectedModifier[];
    // Cuentas por silla: null = la mesa (compartido), N = silla N.
    seat: SeatTarget;
}

interface Category {
    id: number;
    name: string;
    active: boolean;
    showInMenu?: boolean;
}

interface Brand {
    id: number;
    name: string;
    color?: string | null;
    active: boolean;
}

interface POSSettings {
    tax_rate?: string;
    taxRate?: string;
    tipRate?: string;
    tipEnabled?: string;
    currency_symbol?: string;
    enablePromotions?: string;
    [key: string]: string | undefined;
}

function resolveConfiguredTaxRate(settings: POSSettings): number {
    return parseFloat(settings.tax_rate || settings.taxRate || '0');
}

interface FiscalCustomerForm {
    taxId: string;
    taxIdType: string;
    fiscalAddress: string;
    email: string;
    phone: string;
}

interface FiscalCustomerDraft extends FiscalCustomerForm {
    customerName: string;
}

const EMPTY_FISCAL_CUSTOMER: FiscalCustomerForm = {
    taxId: '', taxIdType: '', fiscalAddress: '', email: '', phone: ''
};

const EMPTY_FISCAL_CUSTOMER_DRAFT: FiscalCustomerDraft = {
    customerName: '',
    ...EMPTY_FISCAL_CUSTOMER,
};

interface ShiftInfo {
    cashRegister?: { name: string; branch?: { id: number; name: string } };
    startDate: string;
}

interface ShiftStatus {
    hasActiveShift: boolean;
    shift: ShiftInfo | null;
    requiresClose: boolean;
    message: string | null;
}

interface POSProps {
    initialTableId?: number;
    /** TAKEOUT abre el POS sin mesa ("Orden para llevar" desde Mesas). */
    initialOrderType?: 'DINE_IN' | 'TAKEOUT';
    /** Sucursal del plano: necesaria para una orden sin mesa cuando el usuario no tiene sucursal fija. */
    branchId?: number;
    embedded?: boolean;
    onExit?: () => void;
    onOperationalChange?: () => void | Promise<void>;
}

export default function POS({ initialTableId, initialOrderType, branchId: branchIdProp, embedded = false, onExit, onOperationalChange }: POSProps = {}) {
    const navigate = useNavigate();
    const { user } = useAuth();
    const { symbol: currencySymbol, formatMoney } = useCurrency();
    const { confirm } = useConfirmDialog();
    const { success, error: showError, warning, info } = useAppToast();
    const canManageShift = hasAnyRole(user, ['SUPERADMIN', 'ADMIN', 'CAJERO']);
    const canManageWarehouse = hasAnyRole(user, ['SUPERADMIN', 'ADMIN', 'BODEGA', 'CHEF']);
    const canSendToKitchen = canSendOrderToKitchen(user);
    const canCancelActive = canCancelOrder(user);
    const canVoidLines = canVoidKitchenLine(user);
    const [showLineVoid, setShowLineVoid] = useState(false);
    const canPay = canCreatePayment(user);
    const canIssueInvoice = hasPermission(user, 'invoices.issue', ['SUPERADMIN', 'ADMIN', 'CAJERO']);
    const [tables, setTables] = useState<Table[]>([]);
    const [menuItems, setMenuItems] = useState<MenuItem[]>([]);
    const [categories, setCategories] = useState<Category[]>([]);
    const [brands, setBrands] = useState<Brand[]>([]);
    const [selectedBrand, setSelectedBrand] = useState<number | null>(null);
    const [selectedTable, setSelectedTable] = useState<Table | null>(null);
    // DELIVERY is created from the delivery flow, not from the POS.
    const [orderType, setOrderType] = useState<'DINE_IN' | 'TAKEOUT'>(initialOrderType ?? 'DINE_IN');
    // Sucursal cuando no hay mesa (orden para llevar): la del plano o la del usuario.
    const defaultBranchId = branchIdProp ?? user?.branchId ?? undefined;
    const [cart, setCart] = useState<CartItem[]>([]);
    const [showMobileCart, setShowMobileCart] = useState(false);
    const [loading, setLoading] = useState(true);
    const [loadError, setLoadError] = useState<string | null>(null);
    const [sendingToKitchen, setSendingToKitchen] = useState(false);
    const [processingPayment, setProcessingPayment] = useState(false);
    const [currentOrderId, setCurrentOrderId] = useState<number | null>(null);
    const [activeTableOrder, setActiveTableOrder] = useState<Order | null>(null);
    const [showPaymentModal, setShowPaymentModal] = useState(false);
    const [paymentOrder, setPaymentOrder] = useState<Order | null>(null);
    const paymentBranchRef = useRef<number | null>(null);
    paymentBranchRef.current = paymentOrder?.branchId ?? null;
    // La orden a cobrar puede no ser la de la mesa seleccionada: el ajuste se lee de su sucursal.
    const paymentSeatAccounts = useSeatAccounts(paymentOrder?.branchId ?? null);
    const [showTableModal, setShowTableModal] = useState(false);
    const [settings, setSettings] = useState<POSSettings>({});
    const [discount, setDiscount] = useState<number>(0);
    const [discountAmountOverride, setDiscountAmountOverride] = useState<number | null>(null);
    const [appliedPromotionCode, setAppliedPromotionCode] = useState<string | null>(null);
    const [tipApplied, setTipApplied] = useState<boolean>(false);
    const [customerName, setCustomerName] = useState('');
    const [fiscalCustomer, setFiscalCustomer] = useState<FiscalCustomerForm>(EMPTY_FISCAL_CUSTOMER);
    const [showFiscalCustomer, setShowFiscalCustomer] = useState(false);
    const [fiscalCustomerDraft, setFiscalCustomerDraft] = useState<FiscalCustomerDraft>(EMPTY_FISCAL_CUSTOMER_DRAFT);
    const [savingFiscalCustomer, setSavingFiscalCustomer] = useState(false);
    const [fiscalCustomerError, setFiscalCustomerError] = useState<string | null>(null);
    const [searchQuery, setSearchQuery] = useState('');
    const debouncedSearch = useDebounce(searchQuery, 250);
    const [selectedCategory, setSelectedCategory] = useState<number | null>(null);
    const searchInputRef = useRef<HTMLInputElement>(null);
    const [showKeypad, setShowKeypad] = useState(false);
    const [selectedItemForKeypad, setSelectedItemForKeypad] = useState<MenuItem | null>(null);
    const [shiftStatus, setShiftStatus] = useState<ShiftStatus | null>(null);
    const [showShiftWarning, setShowShiftWarning] = useState(false);
    // null = aún sin verificar; false bloquea el cobro proactivamente.
    const [hasWarehouse, setHasWarehouse] = useState<boolean | null>(null);
    const [branchWarehouses, setBranchWarehouses] = useState<Warehouse[]>([]);
    const [warehouseAction, setWarehouseAction] = useState<'CANCEL' | null>(null);
    const [operationalWarehouseId, setOperationalWarehouseId] = useState<number | null>(null);
    const [processingWarehouseAction, setProcessingWarehouseAction] = useState(false);
    const warehouseActionGateRef = useRef(new DeliveryAttemptGate());
    const warehouseOptions = useMemo<WarehouseOption[]>(() => branchWarehouses.map((warehouse) => ({
        value: warehouse.id,
        label: `${warehouse.name} (${warehouse.code})`,
    })), [branchWarehouses]);
    const [pendingCancelReason, setPendingCancelReason] = useState<string | undefined>();
    // Informational stock badges per menu item (never blocks selling).
    const [stockAvailability, setStockAvailability] = useState<Map<number, MenuItemAvailability>>(() => new Map());
    const waiterAccentColor = getUserAccentColor(activeTableOrder?.user || user);

    // Scope the local menu cache by company + branch so different tenants/branches
    // don't read each other's cached menu from a shared localStorage key.
    const menuCacheKey = useMemo(
        () => `pos_menu_cache_v2_${user?.companyId ?? 'anon'}_${selectedTable?.branchId ?? defaultBranchId ?? 'none'}`,
        [selectedTable?.branchId, user?.companyId, defaultBranchId]
    );

    // Keep the latest selected table in a ref so the websocket subscription effect
    // can stay mounted once instead of tearing down/re-subscribing on every change.
    const selectedTableRef = useRef<Table | null>(null);
    useEffect(() => {
        selectedTableRef.current = selectedTable;
    }, [selectedTable]);

    // Cuentas por silla: solo en mesas de la sucursal con el ajuste y más de una silla.
    const seatAccountsEnabled = useSeatAccounts(selectedTable?.branchId ?? null);
    const seatCount = selectedTable ? seatCountFor(selectedTable, selectedTable.activeTableGroup, tables) : 1;
    const seatMode = seatAccountsEnabled && orderType === 'DINE_IN' && Boolean(selectedTable) && seatCount > 1;
    const tableNumberById = useMemo(() => new Map(tables.map((table) => [table.id, table.number])), [tables]);
    const [seatTarget, setSeatTarget] = useState<SeatTarget>(null);
    useEffect(() => {
        setSeatTarget(null);
    }, [selectedTable?.id]);
    const activeSeat: SeatTarget = seatMode && seatTarget != null && seatTarget <= seatCount ? seatTarget : null;
    // POSProductCard ignora cambios de onClick (memo), así que addToCart lee la silla de un ref y nunca queda vieja.
    const activeSeatRef = useRef<SeatTarget>(activeSeat);
    activeSeatRef.current = activeSeat;
    // Al pasar a llevar, o si la mesa pierde sillas (se separa un grupo), las líneas vuelven a la mesa.
    useEffect(() => {
        setCart(prev => (prev.some(c => c.seat !== cartSeatFor(c.seat, seatMode, seatCount))
            ? prev.map(c => ({ ...c, seat: cartSeatFor(c.seat, seatMode, seatCount) }))
            : prev));
    }, [seatMode, seatCount]);

    const clearDraftCart = useCallback((nextCustomerName: string = '') => {
        setCart([]);
        setDiscount(0);
        setDiscountAmountOverride(null);
        setAppliedPromotionCode(null);
        setCustomerName(nextCustomerName);
    }, []);

    const clearTableContext = useCallback(() => {
        clearDraftCart();
        setFiscalCustomer(EMPTY_FISCAL_CUSTOMER);
        setSelectedTable(null);
        setCurrentOrderId(null);
        setActiveTableOrder(null);
    }, [clearDraftCart]);

    const loadDataRequestRef = useRef(0);
    // Per user action (create order / add cart batch): kept across retries of the
    // same payload after an ambiguous failure so the server can deduplicate.
    const persistCartAttemptRef = useRef<IdempotentAttempt | null>(null);
    // Synchronous guard: state flags lag a render behind fast double taps and key repeats.
    const cartSubmitInFlightRef = useRef(false);
    const tablesRefreshRequestRef = useRef(0);
    const tipInitializedRef = useRef(false);
    const settingsRef = useRef<POSSettings>({});
    useEffect(() => {
        settingsRef.current = settings;
    }, [settings]);
    const currentOrderIdRef = useRef<number | null>(null);
    useEffect(() => {
        currentOrderIdRef.current = currentOrderId;
    }, [currentOrderId]);

    const loadData = useCallback(async (notifyOnError = true): Promise<boolean> => {
        const requestId = ++loadDataRequestRef.current;
        setLoadError(null);
        try {
            const effectiveBranchId = selectedTable?.branchId ?? defaultBranchId;
            const cached = localStorage.getItem(menuCacheKey);
            if (cached) {
                const { data, timestamp } = JSON.parse(cached);
                if (Date.now() - timestamp < 5 * 60 * 1000) {
                    setMenuItems(data);
                }
            }

            const [tablesRes, menuRes, settingsRes, categoriesRes, brandsRes] = await Promise.all([
                tablesAPI.getAll(),
                effectiveBranchId
                    ? menuAPI.getAll({ active: true, effectivePricing: true, branchId: effectiveBranchId })
                    : Promise.resolve({ data: { data: [] } }),
                settingsAPI.getAll(),
                categoriesAPI.getAll(),
                menuBrandsAPI.getAll()
            ]);
            // A newer loadData superseded this one: never let a late response overwrite it.
            if (requestId !== loadDataRequestRef.current) return true;
            setTables(tablesRes.data.data);
            setSelectedTable(prevTable =>
                prevTable
                    ? tablesRes.data.data.find((table: Table) => table.id === prevTable.id) || prevTable
                    : prevTable
            );
            setMenuItems(menuRes.data.data);
            setSettings(settingsRes.data.data);
            // The tip toggle is the cashier's choice: seed it from settings only once and
            // never overwrite it on later refreshes (only force it off if tips get disabled).
            const tipEnabledSetting = settingsRes.data.data.tipEnabled === 'true';
            if (!tipInitializedRef.current) {
                tipInitializedRef.current = true;
                setTipApplied(tipEnabledSetting);
            } else if (!tipEnabledSetting) {
                setTipApplied(false);
            }
            setCategories(categoriesRes.data.data);
            setBrands(brandsRes.data.data || []);
            return true;
        } catch (error) {
            if (requestId !== loadDataRequestRef.current) return true;
            const message = getApiErrorMessage(error, 'No se pudieron cargar los datos del POS (mesas, menú o configuración)');
            setLoadError(message);
            if (notifyOnError) {
                showError(message);
            }
            return false;
        } finally {
            if (requestId === loadDataRequestRef.current) setLoading(false);
        }
    }, [menuCacheKey, selectedTable?.branchId, showError, defaultBranchId]);

    // Lightweight refresh for websocket events: only tables (and the active order's
    // server snapshot when the event targets it). Menu/settings/catalogs stay as loaded.
    const refreshFromRealtimeEvent = useCallback(async (eventOrderId?: number) => {
        const requestId = ++tablesRefreshRequestRef.current;
        try {
            const tablesRes = await tablesAPI.getAll();
            if (requestId !== tablesRefreshRequestRef.current) return;
            setTables(tablesRes.data.data);
            setSelectedTable(prevTable =>
                prevTable
                    ? tablesRes.data.data.find((table: Table) => table.id === prevTable.id) || prevTable
                    : prevTable
            );
        } catch (error) {
            console.error('POS realtime table refresh failed:', error);
            notifyError(error, 'No se pudo actualizar el estado de las mesas en tiempo real', { type: 'warning' });
        }

        const activeOrderId = currentOrderIdRef.current;
        if (!eventOrderId || !activeOrderId || eventOrderId !== activeOrderId || !offlineManager.getStatus()) return;
        try {
            const response = await ordersAPI.getById(activeOrderId);
            const refreshedOrder = response.data.data as Order;
            setActiveTableOrder((current) => (current?.id === refreshedOrder.id ? refreshedOrder : current));
        } catch (error) {
            console.error('POS realtime active order refresh failed:', error);
            notifyError(error, 'No se pudo actualizar la orden activa en tiempo real', { type: 'warning' });
        }
    }, []);

    // Check if user has an active shift
    const checkShiftStatus = useCallback(async (branchId?: number | null) => {
        try {
            // A reload keeps the branch of the order being charged, so its central shift is not dropped.
            const res = await cashShiftsAPI.getActiveStatus(branchId ?? paymentBranchRef.current);
            const status = res.data.data as ShiftStatus;
            setShiftStatus(status);

            // Show warning if no shift or requires close; a usable central shift needs none
            if (needsShiftWarning(status, branchId ?? paymentBranchRef.current)) {
                setShowShiftWarning(true);
            }
        } catch (error) {
            // Never keep the status of a previous order: cash stays blocked until it is verified.
            setShiftStatus(null);
            notifyError(error, 'No se pudo verificar el estado del turno de caja (los cobros podrían no estar disponibles)', { type: 'warning' });
        }
    }, []);

    // Proactively detect whether the active branch has at least one warehouse.
    // Mirrors the backend payment guard so the cashier is warned BEFORE trying to
    // charge instead of only seeing the abort error at checkout.
    const checkBranchWarehouse = useCallback(async () => {
        const branchId = selectedTable?.branchId ?? defaultBranchId;
        if (!branchId) {
            // Sin sucursal asignada (p. ej. SUPERADMIN global): no bloqueamos aquí;
            // el guard del backend sigue protegiendo el descargue de inventario.
            setHasWarehouse(true);
            setBranchWarehouses([]);
            return;
        }
        try {
            const res = await warehousesAPI.getAll({ branchId });
            const list = ((res.data?.data || []) as Warehouse[]).filter(
                (warehouse) => warehouse.type === 'BRANCH' && warehouse.branchId === branchId
            );
            setBranchWarehouses(list);
            setHasWarehouse(list.length > 0);
        } catch {
            // Ante un fallo de consulta no bloqueamos proactivamente; el cobro lo
            // seguirá validando el backend.
            setHasWarehouse(true);
            setBranchWarehouses([]);
        }
    }, [selectedTable?.branchId, defaultBranchId]);

    useEffect(() => {
        checkBranchWarehouse();
    }, [checkBranchWarehouse]);

    // Stock availability of the branch sale warehouse: one batched request,
    // refreshed periodically. Failures only hide the badges.
    const availabilityBranchId = selectedTable?.branchId ?? defaultBranchId;
    const loadStockAvailability = useCallback(async () => {
        if (!availabilityBranchId) {
            setStockAvailability(new Map());
            return;
        }
        try {
            const res = await menuAPI.getAvailability(availabilityBranchId);
            setStockAvailability(indexAvailability(res.data?.data as MenuAvailabilityResponse));
        } catch {
            setStockAvailability(new Map());
        }
    }, [availabilityBranchId]);

    useEffect(() => {
        loadStockAvailability();
        const timer = setInterval(loadStockAvailability, 60_000);
        return () => clearInterval(timer);
    }, [loadStockAvailability]);

    // Show table modal on first load only in the standalone POS. The map-owned
    // workspace receives a table explicitly and must never ask again.
    useEffect(() => {
        if (!initialTableId && initialOrderType !== 'TAKEOUT' && !loading && !selectedTable && tables.length > 0) {
            setShowTableModal(true);
        }
    }, [initialOrderType, initialTableId, loading, selectedTable, tables]);

    useEffect(() => {
        initializeWebSocket();
        const unsubscribe = subscribeWebSocket((message) => {
            if (!message?.type) {
                return;
            }

            if (
                message.type === WS_EVENTS.TABLE_STATUS_CHANGED ||
                message.type === WS_EVENTS.ORDER_READY ||
                message.type === WS_EVENTS.ORDER_IN_PREPARATION ||
                message.type === WS_EVENTS.ORDER_UPDATE
            ) {
                const eventOrderId = Number(message.payload?.orderId);
                void refreshFromRealtimeEvent(Number.isFinite(eventOrderId) && eventOrderId > 0 ? eventOrderId : undefined);
            }

            const activeTable = selectedTableRef.current;

            if (activeTable && message.type === WS_EVENTS.ORDER_READY) {
                const readyTableNumber = String(message.payload?.tableNumber || '');
                if (readyTableNumber && readyTableNumber === String(activeTable.number)) {
                    success(`Mesa ${activeTable.number}: la orden ya está lista para entregar.`);
                }
            }

            if (activeTable && message.type === WS_EVENTS.ORDER_IN_PREPARATION) {
                const preparingTableNumber = String(message.payload?.tableNumber || '');
                if (preparingTableNumber && preparingTableNumber === String(activeTable.number)) {
                    info(`Mesa ${activeTable.number}: cocina ya inició la preparación.`);
                }
            }
        });

        return unsubscribe;
    }, [info, refreshFromRealtimeEvent, success]);

    // Cache products in localStorage
    useEffect(() => {
        if (menuItems.length > 0) {
            localStorage.setItem(menuCacheKey, JSON.stringify({
                data: menuItems,
                timestamp: Date.now()
            }));
        }
    }, [menuCacheKey, menuItems]);

    // Refs to avoid stale closures in keyboard handler
    const handlePaymentRef = useRef<() => Promise<void> | void>(() => {});
    const handleSendToKitchenRef = useRef<() => Promise<void> | void>(() => {});

    // Keyboard shortcuts
    useEffect(() => {
        const handleKeyPress = (e: KeyboardEvent) => {
            const eventTarget = e.target instanceof HTMLElement ? e.target : null;
            if (eventTarget?.closest('[role="dialog"], [role="alertdialog"]')) return;

            if (e.ctrlKey && e.key === 'f') {
                e.preventDefault();
                searchInputRef.current?.focus();
            }
            if (e.ctrlKey && e.key === 'p') {
                e.preventDefault();
                if (cart.length > 0 || currentOrderId) handlePaymentRef.current();
            }
            if (e.ctrlKey && e.key === 'k') {
                e.preventDefault();
                if (canSendToKitchen && cart.length > 0 && (selectedTable || orderType === 'TAKEOUT')) handleSendToKitchenRef.current();
            }
            if (e.key === 'Escape' && cart.length > 0) {
                void (async () => {
                    if (await confirm('¿Limpiar carrito?', { title: 'Confirmar acción' })) {
                        clearDraftCart(activeTableOrder?.customerName || '');
                    }
                })();
            }
        };

        window.addEventListener('keydown', handleKeyPress);
        return () => window.removeEventListener('keydown', handleKeyPress);
    }, [activeTableOrder?.customerName, canSendToKitchen, cart, clearDraftCart, confirm, currentOrderId, orderType, selectedTable]);

    useEffect(() => {
        // On load, ask for this POS's branch so an open central box does not raise a false "Sin turno de caja".
        checkShiftStatus(paymentBranchRef.current ?? defaultBranchId ?? null);
        loadData();
    }, [checkShiftStatus, loadData, defaultBranchId]);

    const loadActiveOrderForTable = useCallback(async (table: Table) => {
        if (!offlineManager.getStatus()) {
            setCurrentOrderId(null);
            setActiveTableOrder(null);
            setCustomerName('');
            setFiscalCustomer(EMPTY_FISCAL_CUSTOMER);
            return;
        }

        try {
            const response = await ordersAPI.getActive();
            const tableOrder = findTableAccountForTable(response.data.data as Order[], table.id);

            setCurrentOrderId(tableOrder?.id ?? null);
            setActiveTableOrder(tableOrder);
            // Seed the tip toggle per table: a priced/pre-invoiced order is authoritative,
            // otherwise fall back to the configured default.
            const tipSettingEnabled = settingsRef.current.tipEnabled === 'true';
            const orderTipIsAuthoritative = Boolean(tableOrder && (
                Number(tableOrder.tipAmount || 0) > 0 || tableOrder.preInvoicedAt || tableOrder.invoiceNumber
            ));
            if (orderTipIsAuthoritative) tipInitializedRef.current = true;
            setTipApplied(orderTipIsAuthoritative
                ? Number(tableOrder?.tipAmount || 0) > 0
                : tipSettingEnabled);
            setCustomerName(tableOrder?.customerName || '');
            setFiscalCustomer(tableOrder ? {
                taxId: tableOrder.customerTaxId || '',
                taxIdType: tableOrder.customerTaxIdType || '',
                fiscalAddress: tableOrder.customerFiscalAddress || '',
                email: tableOrder.customerEmail || '',
                phone: tableOrder.customerPhone || ''
            } : EMPTY_FISCAL_CUSTOMER);

            if (tableOrder) {
                info(`Mesa ${table.number}: retomaste la orden #${tableOrder.id} (${tableOrder.status}).`);
            }
        } catch {
            setCurrentOrderId(null);
            setActiveTableOrder(null);
        }
    }, [info]);

    const handleSelectTable = useCallback(async (table: Table) => {
        if (selectedTable?.id === table.id) {
            setShowTableModal(false);
            return;
        }

        if (cart.length > 0) {
            const confirmChange = await confirm('Hay productos pendientes en el carrito actual. Si cambias de mesa se limpiará este borrador. ¿Deseas continuar?', { title: 'Confirmar acción' });
            if (!confirmChange) {
                return;
            }
        }

        clearDraftCart();
        setSelectedTable(table);
        setShowTableModal(false);
        await loadActiveOrderForTable(table);
    }, [cart.length, clearDraftCart, confirm, loadActiveOrderForTable, selectedTable?.id]);

    const initialTableAppliedRef = useRef<number | null>(null);
    useEffect(() => {
        if (!initialTableId || loading || initialTableAppliedRef.current === initialTableId) return;
        const table = tables.find((candidate) => candidate.id === initialTableId);
        if (!table) return;
        initialTableAppliedRef.current = initialTableId;
        void handleSelectTable(table);
    }, [handleSelectTable, initialTableId, loading, tables]);

    // Selector de modificadores: producto en edición + sus grupos cargados.
    const [modifierItem, setModifierItem] = useState<MenuItem | null>(null);
    const [modifierGroups, setModifierGroups] = useState<ModifierGroupWithModifiers[]>([]);
    const [loadingModifiers, setLoadingModifiers] = useState(false);

    const addToCart = useCallback((item: MenuItem, quantity: number = 1, modifiers: SelectedModifier[] = []) => {
        if (activeTableOrder?.preInvoicedAt || activeTableOrder?.invoiceNumber) {
            warning('La orden ya tiene prefactura o factura y no admite cambios. Completa el cobro mediante el flujo fiscal.');
            return;
        }
        const modifiersExtra = modifiers.reduce((sum, mod) => sum + Number(mod.price), 0);
        const unitPrice = Number(item.price) + modifiersExtra;

        const seat = activeSeatRef.current;
        setCart(prevCart => {
            // Lines without modifiers can merge; lines with modifiers stay separate
            // so each distinct selection keeps its own price and OrderItemModifier set.
            if (modifiers.length === 0) {
                const mergeKey = cartMergeKey(item.id, seat);
                const existing = prevCart.find(c => cartMergeKey(c.menuItemId, c.seat) === mergeKey && c.modifiers.length === 0);
                if (existing) {
                    return prevCart.map(c =>
                        c.lineId === existing.lineId ? { ...c, quantity: c.quantity + quantity } : c
                    );
                }
            }

            return [...prevCart, {
                lineId: `${item.id}-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
                menuItemId: item.id,
                menuItem: item,
                quantity,
                price: unitPrice,
                notes: '',
                modifiers,
                seat
            }];
        });
    }, [activeTableOrder?.invoiceNumber, activeTableOrder?.preInvoicedAt, warning]);

    const changeLineSeat = useCallback((lineId: string, seat: SeatTarget) => {
        setCart(prevCart => prevCart.map(c => (c.lineId === lineId ? { ...c, seat } : c)));
    }, []);

    const openModifierSelector = useCallback(async (item: MenuItem) => {
        setModifierItem(item);
        setModifierGroups([]);
        setLoadingModifiers(true);
        try {
            const res = await menuAPI.getById(item.id);
            const groups = (res.data.data?.modifierGroups || []) as ModifierGroupWithModifiers[];
            setModifierGroups(groups);
        } catch (error) {
            showError(getApiErrorMessage(error, 'No se pudieron cargar los modificadores de este producto'));
            setModifierItem(null);
        } finally {
            setLoadingModifiers(false);
        }
    }, [showError]);

    const handleItemClick = useCallback((item: MenuItem) => {
        // Open the modifier selector only when the product actually has groups;
        // otherwise keep the existing one-tap add behavior.
        if ((item._count?.modifierGroups ?? 0) > 0) {
            void openModifierSelector(item);
            return;
        }
        addToCart(item, 1);
    }, [addToCart, openModifierSelector]);

    const handleModifierConfirm = useCallback((selected: SelectedModifier[]) => {
        if (modifierItem) {
            addToCart(modifierItem, 1, selected);
        }
        setModifierItem(null);
        setModifierGroups([]);
    }, [addToCart, modifierItem]);

    const handleItemRightClick = useCallback((e: React.MouseEvent, item: MenuItem) => {
        e.preventDefault();
        setSelectedItemForKeypad(item);
        setShowKeypad(true);
    }, []);

    const handleQuantityEdit = useCallback((item: MenuItem) => {
        setSelectedItemForKeypad(item);
        setShowKeypad(true);
    }, []);

    const handleKeypadConfirm = (quantity: number) => {
        if (selectedItemForKeypad) {
            // Right-click / quantity keypad keeps the quick path (no modifiers).
            addToCart(selectedItemForKeypad, quantity);
        }
        setShowKeypad(false);
        setSelectedItemForKeypad(null);
    };

    const updateQuantity = (lineId: string, delta: number) => {
        setCart(cart.map(item => {
            if (item.lineId === lineId) {
                const newQuantity = item.quantity + delta;
                return newQuantity > 0 ? { ...item, quantity: newQuantity } : item;
            }
            return item;
        }).filter(item => item.quantity > 0));
    };

    const removeFromCart = (lineId: string) => {
        setCart(cart.filter(item => item.lineId !== lineId));
    };

    const buildOrderPayload = useCallback(() => ({
        tableId: selectedTable?.id,
        branchId: selectedTable?.branchId ?? defaultBranchId,
        orderType,
        customerName: customerName || undefined,
        customerTaxId: fiscalCustomer.taxId || undefined,
        customerTaxIdType: fiscalCustomer.taxIdType || undefined,
        customerFiscalAddress: fiscalCustomer.fiscalAddress || undefined,
        customerEmail: fiscalCustomer.email || undefined,
        customerPhone: fiscalCustomer.phone || undefined,
        items: cart.map(item => toOrderItemPayload({ ...item, seat: cartSeatFor(item.seat, seatMode, seatCount) }))
    }), [selectedTable, defaultBranchId, orderType, customerName, fiscalCustomer, cart, seatMode, seatCount]);

    const syncOrderContext = useCallback(async (orderId: number) => {
        if (!offlineManager.getStatus()) {
            return null;
        }

        const response = await ordersAPI.getById(orderId);
        const refreshedOrder = response.data.data as Order;
        setActiveTableOrder(refreshedOrder);
        setCurrentOrderId(refreshedOrder.id);
        setCustomerName(refreshedOrder.customerName || '');
        setFiscalCustomer({
            taxId: refreshedOrder.customerTaxId || '',
            taxIdType: refreshedOrder.customerTaxIdType || '',
            fiscalAddress: refreshedOrder.customerFiscalAddress || '',
            email: refreshedOrder.customerEmail || '',
            phone: refreshedOrder.customerPhone || ''
        });
        if (!isEligibleForPosOrderBucket(refreshedOrder)) {
            clearDraftCart(refreshedOrder.customerName || '');
        }
        return refreshedOrder;
    }, [clearDraftCart]);

    const persistCartWithKey = useCallback(async (
        actionKey: string,
        orderPayload: ReturnType<typeof buildOrderPayload>,
    ) => {
        if (currentOrderId) {
            let offlineQueued = false;
            const operationGroupKey = `order-${currentOrderId}-kitchen-${typeof crypto !== 'undefined' && crypto.randomUUID
                ? crypto.randomUUID()
                : `${Date.now()}-${Math.random().toString(36).slice(2, 10)}`}`;

            const savedLineIds = new Set<string>();
            for (const [index, item] of cart.entries()) {
                let response;
                try {
                    response = await ordersAPI.addItem(currentOrderId, toAddItemPayload({ ...item, seat: cartSeatFor(item.seat, seatMode, seatCount) }), {
                        operationType: 'ADD_ORDER_ITEM',
                        entityTempId: operationGroupKey,
                    }, `${actionKey}:item-${index}`);
                } catch (error) {
                    // An ambiguous failure keeps the cart and its key so a retry deduplicates.
                    // A definitive one drops the saved lines so a resend never repeats them.
                    if (savedLineIds.size === 0 || isAmbiguousMutationFailure(error)) throw error;
                    setCart(prev => prev.filter(line => !savedLineIds.has(line.lineId)));
                    try {
                        await syncOrderContext(currentOrderId);
                    } catch (refreshError) {
                        console.error('POS could not refresh the order after a partial add:', refreshError);
                    }
                    throw new PartialCartPersistError(
                        currentOrderId,
                        savedLineIds.size,
                        cart.length,
                        item.menuItem.name,
                        error,
                        offlineQueued,
                        offlineQueued ? operationGroupKey : null,
                    );
                }
                savedLineIds.add(item.lineId);

                if ((response.data as OfflineResponse)._offline) {
                    offlineQueued = true;
                }
            }

            if (!offlineQueued) {
                const refreshedOrder = await syncOrderContext(currentOrderId);
                clearDraftCart(refreshedOrder?.customerName || activeTableOrder?.customerName || '');
            } else {
                clearDraftCart(activeTableOrder?.customerName || '');
            }

            return {
                orderId: currentOrderId,
                offlineQueued,
                dependencyKey: offlineQueued ? operationGroupKey : null,
            };
        }

        const createResponse = await ordersAPI.create(orderPayload, {
            operationType: 'CREATE_ORDER',
            entityTempId: `order-${Date.now()}`
        }, actionKey);

        if ((createResponse.data as OfflineResponse)._offline) {
            // The create is queued: empty the cart so another tap cannot queue a twin order.
            // The queued payload carries no discount/promotion: say so instead of dropping it silently.
            if (discount > 0 || discountAmountOverride != null || appliedPromotionCode) {
                warning('La orden en cola no lleva el descuento ni la promoción: aplícalos al cobrar.');
            }
            clearDraftCart(customerName);
            return {
                orderId: null,
                offlineQueued: true,
                dependencyKey: null,
            };
        }

        const createdOrder = createResponse.data.data as Order;
        setCurrentOrderId(createdOrder.id);
        setActiveTableOrder(createdOrder);
        clearDraftCart(createdOrder.customerName || '');

        return {
            orderId: createdOrder.id,
            offlineQueued: false,
            dependencyKey: null,
        };
    }, [activeTableOrder?.customerName, appliedPromotionCode, cart, clearDraftCart, currentOrderId, customerName, discount, discountAmountOverride, seatCount, seatMode, syncOrderContext, warning]);

    const persistCartToOrder = useCallback(async () => {
        if (cart.length === 0) {
            return {
                orderId: currentOrderId,
                offlineQueued: false,
                dependencyKey: null,
            };
        }

        const orderPayload = buildOrderPayload();
        const attempt = getIdempotentAttempt(
            persistCartAttemptRef.current,
            JSON.stringify({ orderId: currentOrderId ?? null, payload: orderPayload }),
        );
        persistCartAttemptRef.current = attempt;
        try {
            const result = await persistCartWithKey(attempt.key, orderPayload);
            persistCartAttemptRef.current = null;
            return result;
        } catch (error) {
            if (error instanceof PartialCartPersistError || !isAmbiguousMutationFailure(error)) persistCartAttemptRef.current = null;
            throw error;
        }
    }, [buildOrderPayload, cart.length, currentOrderId, persistCartWithKey]);

    const handleSendToKitchen = async () => {
        if (!canSendToKitchen) {
            warning('Tu rol no puede enviar órdenes a cocina. Pide apoyo a un mesero o administrador.');
            return;
        }

        // Una orden para llevar no necesita mesa (el backend acepta tableId opcional).
        if (!selectedTable && orderType !== 'TAKEOUT' && !currentOrderId) {
            warning('Selecciona una mesa o cambia a Para llevar');
            return;
        }

        if (cart.length === 0) {
            warning('El carrito está vacío');
            return;
        }

        // Shared with the payment flow (buttons and Ctrl+K/Ctrl+P): one cart save at a time.
        if (cartSubmitInFlightRef.current) return;
        cartSubmitInFlightRef.current = true;
        setSendingToKitchen(true);
        let persistedOrderId: number | null = null;
        let partialFailure: PartialCartPersistError | null = null;
        try {
            const requestedDiscountPercent = discount;
            const requestedDiscountOverride = discountAmountOverride;
            const requestedPromotionCode = appliedPromotionCode;
            const requestedTipApplied = tipApplied;
            let persisted: Awaited<ReturnType<typeof persistCartToOrder>>;
            try {
                persisted = await persistCartToOrder();
            } catch (error) {
                if (!(error instanceof PartialCartPersistError)) throw error;
                // The saved lines still go to the kitchen; the rejected ones stay in the cart.
                partialFailure = error;
                warning(partialCartPersistMessage(error));
                persisted = { orderId: error.orderId, offlineQueued: error.offlineQueued, dependencyKey: error.dependencyKey };
            }
            const { orderId, offlineQueued, dependencyKey } = persisted;
            persistedOrderId = orderId;

            if (!orderId) {
                info('Sin conexión: la orden quedó en cola y se creará al volver la conexión. Después envíala a cocina desde Pedidos.');
                return;
            }

            const hasExplicitPricing = requestedDiscountPercent > 0
                || requestedDiscountOverride !== null
                || Boolean(requestedPromotionCode)
                || requestedTipApplied;
            if (offlineQueued && hasExplicitPricing) {
                setDiscount(requestedDiscountPercent);
                setDiscountAmountOverride(requestedDiscountOverride);
                setAppliedPromotionCode(requestedPromotionCode);
                setTipApplied(requestedTipApplied);
                warning('La promoción o propina no puede confirmarse sin conexión. La orden no se enviará a cocina hasta sincronizar el precio.');
                return;
            }

            if (!offlineQueued && hasExplicitPricing) {
                const refreshedOrder = await syncOrderContext(orderId);
                if (!refreshedOrder) throw new Error('No se pudo confirmar el total de la orden');
                const refreshedSubtotal = (refreshedOrder.items || []).reduce(
                    (sum, item) => sum + Number(item.subtotal || 0),
                    0
                );
                const computedDiscount = Math.min(
                    Math.max(0, requestedDiscountOverride ?? (refreshedSubtotal * (requestedDiscountPercent / 100))),
                    refreshedSubtotal
                );
                const taxRate = resolveConfiguredTaxRate(settings);
                const computedTax = Math.max(0, (refreshedSubtotal - computedDiscount) * (taxRate / 100));
                const computedTipRate = parseFloat(settings.tipRate || '0');
                const computedTip = requestedTipApplied
                    ? Math.max(0, (refreshedSubtotal - computedDiscount) * (computedTipRate / 100))
                    : 0;
                const pricingResponse = await ordersAPI.updatePricing(orderId, {
                    discount: Number(computedDiscount.toFixed(2)),
                    discountCode: requestedPromotionCode || null,
                    tax: Number(computedTax.toFixed(2)),
                    tipAmount: Number(computedTip.toFixed(2))
                });
                setActiveTableOrder(pricingResponse.data.data as Order);
            }

            const response = await ordersAPI.sendToKitchen(orderId, {
                operationType: 'SEND_TO_KITCHEN',
                dependencyKey,
                forceQueue: Boolean(dependencyKey),
            });
            const queuedOffline = Boolean((response.data as OfflineResponse)._offline);

            if (queuedOffline) {
                info('La orden quedó pendiente de sincronización para enviarse a cocina.');
            } else {
                success(partialFailure ? 'Los productos guardados se enviaron a cocina.' : 'Orden enviada a cocina exitosamente');
            }

            if (!queuedOffline) {
                await syncOrderContext(orderId);
                await loadData();
            }
        } catch (error: unknown) {
            if (persistedOrderId) {
                warning(getApiErrorMessage(error, 'No se pudo enviar la nueva tanda a cocina (los productos sí quedaron guardados en la orden)'));
                try {
                    await syncOrderContext(persistedOrderId);
                    await loadData();
                } catch (refreshError) {
                    console.error('Order persisted but could not be refreshed after kitchen failure:', refreshError);
                    notifyError(refreshError, 'Los productos quedaron guardados, pero la orden no pudo actualizarse (recarga la página)', { type: 'warning' });
                }
            } else {
                showError(getApiErrorMessage(error, 'No se pudo enviar la nueva tanda a cocina'));
            }
        } finally {
            cartSubmitInFlightRef.current = false;
            setSendingToKitchen(false);
        }
    };

    const handlePrint = () => {
        window.print();
    };

    const openFiscalCustomerModal = useCallback(() => {
        setFiscalCustomerDraft({
            customerName,
            ...fiscalCustomer,
        });
        setFiscalCustomerError(null);
        setShowFiscalCustomer(true);
    }, [customerName, fiscalCustomer]);

    const closeFiscalCustomerModal = useCallback(() => {
        if (savingFiscalCustomer) return;
        setFiscalCustomerError(null);
        setShowFiscalCustomer(false);
    }, [savingFiscalCustomer]);

    const saveFiscalCustomer = async () => {
        const normalized: FiscalCustomerDraft = {
            customerName: fiscalCustomerDraft.customerName.trim(),
            taxId: fiscalCustomerDraft.taxId.trim(),
            taxIdType: fiscalCustomerDraft.taxIdType.trim(),
            fiscalAddress: fiscalCustomerDraft.fiscalAddress.trim(),
            email: fiscalCustomerDraft.email.trim(),
            phone: fiscalCustomerDraft.phone.trim(),
        };
        const hasTaxIdentity = Boolean(normalized.taxId || normalized.taxIdType);

        if (hasTaxIdentity && (!normalized.customerName || !normalized.taxId || !normalized.taxIdType)) {
            setFiscalCustomerError('Nombre, identificación tributaria y tipo de identificación deben registrarse juntos.');
            return;
        }
        if (normalized.email && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(normalized.email)) {
            setFiscalCustomerError('El correo fiscal del cliente no es válido.');
            return;
        }

        setSavingFiscalCustomer(true);
        setFiscalCustomerError(null);
        try {
            if (currentOrderId) {
                const response = await ordersAPI.updateFiscalCustomer(currentOrderId, {
                    customerName: normalized.customerName,
                    customerTaxId: normalized.taxId,
                    customerTaxIdType: normalized.taxIdType,
                    customerFiscalAddress: normalized.fiscalAddress,
                    customerEmail: normalized.email,
                    customerPhone: normalized.phone,
                });
                const persistedOrder = response.data.data as Order;
                setActiveTableOrder((current) => (
                    current?.id === currentOrderId
                        ? { ...current, ...persistedOrder }
                        : current
                ));
            }

            setCustomerName(normalized.customerName);
            setFiscalCustomer({
                taxId: normalized.taxId,
                taxIdType: normalized.taxIdType,
                fiscalAddress: normalized.fiscalAddress,
                email: normalized.email,
                phone: normalized.phone,
            });
            setShowFiscalCustomer(false);
            success(currentOrderId
                ? 'Datos fiscales guardados en la orden.'
                : 'Datos fiscales guardados para este pedido.');
        } catch (error: unknown) {
            // Shown inside the fiscal dialog, so the server reason alone is clearer than a prefixed lead.
            const message = getApiErrorMessage(error);
            setFiscalCustomerError(message);
            showError(message);
        } finally {
            setSavingFiscalCustomer(false);
        }
    };

    const handlePayment = async () => {
        if (!canPay || !canIssueInvoice) {
            warning('Tu rol necesita permisos de cobro y facturación. Pide apoyo a un cajero o administrador.');
            return;
        }

        if (cart.length === 0 && !currentOrderId) {
            warning('El carrito está vacío');
            return;
        }

        if (cartSubmitInFlightRef.current) return;
        cartSubmitInFlightRef.current = true;
        setProcessingPayment(true);
        try {
            const requestedDiscountPercent = discount;
            const requestedDiscountOverride = discountAmountOverride;
            const requestedPromotionCode = appliedPromotionCode;
            const { orderId, offlineQueued } = await persistCartToOrder();

            if (!orderId) {
                info('Sin conexión: la orden quedó en cola y se creará al volver la conexión. El cobro se habilita cuando exista en el servidor.');
                return;
            }

            if (offlineQueued) {
                warning('Hay productos pendientes de sincronizar en esta orden. Espera conexión antes de cobrarla.');
                return;
            }

            let paymentSnapshot = await syncOrderContext(orderId);
            if (!paymentSnapshot) {
                throw new Error('No se pudo confirmar la orden antes de facturarla.');
            }

            // Persist pricing snapshot on the server before opening payment modal. A tip toggle
            // alone must also be persisted, otherwise the prefactura freezes a stale tip.
            const isPreInvoiced = Boolean(paymentSnapshot.preInvoicedAt || paymentSnapshot.invoiceNumber);
            const tipStateChanged = !isPreInvoiced && (Number(paymentSnapshot.tipAmount || 0) > 0) !== tipApplied;
            if (cart.length > 0 || requestedDiscountPercent > 0 || requestedDiscountOverride !== null || requestedPromotionCode || tipStateChanged) {
                const refreshedSubtotal = (paymentSnapshot.items || []).reduce(
                    (sum, item) => sum + Number(item.subtotal || 0),
                    0
                );
                const computedDiscount = Math.min(
                    Math.max(0, requestedDiscountOverride ?? (refreshedSubtotal * (requestedDiscountPercent / 100))),
                    refreshedSubtotal
                );
                const taxRate = resolveConfiguredTaxRate(settings);
                const computedTax = Math.max(0, (refreshedSubtotal - computedDiscount) * (taxRate / 100));
                const computedTipRate = parseFloat(settings.tipRate || '0');
                const computedTip = tipApplied ? Math.max(0, (refreshedSubtotal - computedDiscount) * (computedTipRate / 100)) : 0;

                const pricingResponse = await ordersAPI.updatePricing(orderId, {
                    discount: Number(computedDiscount.toFixed(2)),
                    discountCode: requestedPromotionCode || null,
                    tax: Number(computedTax.toFixed(2)),
                    tipAmount: Number(computedTip.toFixed(2))
                });
                paymentSnapshot = pricingResponse.data.data as Order;
                setActiveTableOrder(paymentSnapshot);
            }

            if (!paymentSnapshot.preInvoicedAt && !paymentSnapshot.invoiceNumber) {
                await ordersAPI.updateFiscalCustomer(orderId, {
                    customerName,
                    customerTaxId: fiscalCustomer.taxId,
                    customerTaxIdType: fiscalCustomer.taxIdType,
                    customerFiscalAddress: fiscalCustomer.fiscalAddress,
                    customerEmail: fiscalCustomer.email,
                    customerPhone: fiscalCustomer.phone
                });
            }

            let payableOrder = paymentSnapshot;
            if (!paymentSnapshot.preInvoicedAt && !paymentSnapshot.invoiceNumber) {
                const preInvoiceResponse = await invoicesAPI.issuePreInvoice(orderId);
                if (!preInvoiceResponse.data?.data?.invoiceNumber) {
                    throw new Error('La prefactura no pudo emitirse antes del cobro');
                }
                payableOrder = {
                    ...paymentSnapshot,
                    preInvoicedAt: preInvoiceResponse.data.data.date,
                };
            }
            // Central shift is resolved per the order's branch.
            await checkShiftStatus(payableOrder.branchId);
            setPaymentOrder(payableOrder);
            setActiveTableOrder(payableOrder);
            setCurrentOrderId(orderId);
            clearDraftCart(payableOrder.customerName || '');
            setShowPaymentModal(true);
            success('Prefactura confirmada. La orden está lista para cobrar.');

            const tableViewRefreshed = await loadData(false);
            if (!tableViewRefreshed) {
                warning('La prefactura fue emitida y la mesa sigue ocupada hasta el pago total, pero la vista de mesas no pudo actualizarse. Recarga la página.');
            }
            try {
                await onOperationalChange?.();
            } catch {
                warning('La prefactura fue emitida y la mesa sigue ocupada hasta el pago total, pero el mapa operativo no pudo actualizarse. Recarga la página.');
            }
        } catch (error: unknown) {
            showError(error instanceof PartialCartPersistError
                ? `${partialCartPersistMessage(error)} Revisa el carrito y vuelve a cobrar.`
                : getApiErrorMessage(error, 'No se pudo preparar la orden para cobrarla'));
            return;
        } finally {
            cartSubmitInFlightRef.current = false;
            setProcessingPayment(false);
        }
    };
    handlePaymentRef.current = handlePayment;
    handleSendToKitchenRef.current = handleSendToKitchen;

    const handlePaymentComplete = async (paymentData?: {
        offlineQueued?: boolean;
        fiscalInvoice?: { invoiceNumber: string } | null;
        fiscalInvoiceError?: string | null;
        invoicePrinted?: boolean;
    }) => {
        if (!paymentOrder) {
            showError('No se encontró una orden lista para cobrar');
            return;
        }

        // La factura inmoviliza la orden, pero la cuenta de mesa se conserva
        // hasta que el backend confirme el pago total. Un pago en cola no libera.
        if (paymentData?.offlineQueued) {
            warning('Pago pendiente de sincronización. La prefactura permanece abierta hasta confirmar la conexión.');
            return;
        }

        setShowPaymentModal(false);
        setPaymentOrder(null);
        clearTableContext();
        if (paymentData?.fiscalInvoiceError) {
            warning(`Pago confirmado, pero la factura fiscal debe reintentarse: ${paymentData.fiscalInvoiceError}`);
        } else if (paymentData?.fiscalInvoice && !paymentData.invoicePrinted) {
            warning('Pago y factura fiscal confirmados. Reimprime la factura porque el navegador bloqueó la ventana.');
        } else {
            success(paymentData?.fiscalInvoice
                ? `Pago confirmado y factura ${paymentData.fiscalInvoice.invoiceNumber} emitida.`
                : 'Pago procesado exitosamente');
        }

        const refreshed = await loadData(false);
        if (!refreshed) {
            warning('El pago fue confirmado, pero el POS no pudo actualizarse. Recarga la página antes de continuar.');
        }
        try {
            await onOperationalChange?.();
        } catch {
            warning('El pago fue confirmado, pero el mapa operativo no pudo actualizarse. Recarga la página.');
        }
        if (embedded) onExit?.();
    };

    const handleCancelActiveOrder = useCallback(async () => {
        if (!activeTableOrder) {
            return;
        }

        if (!canCancelActive) {
            warning('Tu rol no puede cancelar órdenes. Pide apoyo a un mesero o administrador.');
            return;
        }

        if (!(await confirm('¿Cancelar la orden activa de esta mesa?', { variant: 'warning', confirmText: 'Sí, cancelar' }))) {
            return;
        }

        const reason = window.prompt('Motivo de cancelación (opcional):') || undefined;
        const requiresWasteWarehouse = activeTableOrder.status !== 'OPEN';
        if (requiresWasteWarehouse) {
            setPendingCancelReason(reason);
            setOperationalWarehouseId(preferredSaleWarehouseId(branchWarehouses));
            setWarehouseAction('CANCEL');
            return;
        }

        try {
            await ordersAPI.cancel(activeTableOrder.id, reason);
            await loadData();
            clearTableContext();
            success(`Orden #${activeTableOrder.id} cancelada correctamente.`);
        } catch (error: unknown) {
            showError(getApiErrorMessage(error, 'No se pudo cancelar la orden'));
        }
    }, [activeTableOrder, branchWarehouses, canCancelActive, clearTableContext, confirm, loadData, showError, success, warning]);

    const handleWarehouseAction = useCallback(async () => {
        if (!activeTableOrder || !warehouseAction || !operationalWarehouseId) {
            warning('Selecciona una bodega de la sucursal.');
            return;
        }

        const orderId = activeTableOrder.id;
        const warehouseId = operationalWarehouseId;
        const cancelReason = pendingCancelReason;
        await warehouseActionGateRef.current.execute({
            request: async () => {
                await ordersAPI.cancel(orderId, cancelReason, warehouseId);
            },
            onSuccess: async () => {
                const refreshed = await loadData(false);
                clearTableContext();
                success(`Orden #${orderId} cancelada correctamente.`);
                setWarehouseAction(null);
                setOperationalWarehouseId(null);
                setPendingCancelReason(undefined);
                if (!refreshed) {
                    throw new Error('La operación se aplicó, pero el POS no pudo actualizarse.');
                }
            },
            onError: (message) => showError(message),
            onSuccessError: (error) => {
                console.error('Warehouse operation completed but POS refresh failed:', error);
                showError('La orden fue cancelada, pero el POS no pudo actualizarse. Recarga la página.');
            },
            onPendingChange: setProcessingWarehouseAction,
            fallbackMessage: 'No se pudo cancelar la orden ni registrar la merma.',
        });
    }, [activeTableOrder, clearTableContext, loadData, operationalWarehouseId, pendingCancelReason, showError, success, warehouseAction, warning]);
    // Branch of the order being priced: the POS only offers/applies promotions valid there.
    const promotionBranchId = activeTableOrder?.branchId ?? selectedTable?.branchId ?? defaultBranchId ?? null;
    const handleApplyPromotion = async (code: string) => {
        try {
            // Preview against the open order's lines plus the unsent cart so
            // per-item, combo and happy-hour rules can be evaluated. The server
            // recomputes the discount from the persisted lines when pricing.
            const previewItems = promotionPreviewItems(cart, activeTableOrder?.items ?? []);
            const previewTotal = previewItems.reduce((sum, item) => sum + item.unitPrice * item.quantity, 0);
            const res = await promotionsAPI.validate(code, Math.round(Math.max(subtotal, previewTotal) * 100) / 100, {
                branchId: promotionBranchId,
                items: previewItems,
            });
            const result = res.data.data;
            if (res.data.success && result) {
                const discountAmount = Number(result.discount || 0);
                const discountAsPercent = subtotal > 0
                    ? Math.min(100, Math.max(0, (discountAmount / subtotal) * 100))
                    : 0;
                setDiscount(discountAsPercent);
                setDiscountAmountOverride(discountAmount);
                setAppliedPromotionCode(code.toUpperCase());
                success(result.message || 'Promoción aplicada');
            } else {
                showError(result?.message || 'Promoción inválida');
            }
        } catch (error: unknown) {
            showError(getApiErrorMessage(error, 'Error al validar promoción'));
        }
    };

    const filteredMenuItems = useMemo(() =>
        menuItems.filter(item => {
            // Brand switcher: show the selected brand's items plus shared ("común") items.
            const matchesBrand = selectedBrand === null
                || item.brandId === selectedBrand
                || item.brandId === null
                || item.brandId === undefined;
            if (!matchesBrand) return false;
            const matchesSearch = item.name.toLowerCase().includes(debouncedSearch.toLowerCase()) ||
                item.category?.name.toLowerCase().includes(debouncedSearch.toLowerCase());
            const matchesCategory = selectedCategory ? item.categoryId === Number(selectedCategory) : true;
            return matchesSearch && matchesCategory;
        }),
        [menuItems, debouncedSearch, selectedCategory, selectedBrand]
    );

    if (loading) {
        return <LoadingOverlay text="Cargando POS..." />;
    }

    if (loadError) {
        return (
            <div className="pos-load-error">
                <EmptyState
                    icon={AlertTriangle}
                    title="No se pudo cargar el POS"
                    description={loadError}
                    action={(
                        <Button
                            variant="primary"
                            onClick={() => {
                                setLoading(true);
                                void loadData().finally(() => setLoading(false));
                            }}
                        >
                            Reintentar
                        </Button>
                    )}
                />
            </div>
        );
    }

    const subtotal = cart.reduce((sum, item) => sum + (item.price * item.quantity), 0);
    const cartItemCount = cart.reduce((acc, item) => acc + item.quantity, 0);
    const showMobileActions = cartItemCount > 0 || Boolean(currentOrderId);
    const discountAmount = Math.min(
        Math.max(0, discountAmountOverride ?? (subtotal * (discount / 100))),
        subtotal
    );
    const taxAmount = (subtotal - discountAmount) * (resolveConfiguredTaxRate(settings) / 100);
    const tipRate = parseFloat(settings.tipRate || '0');
    const tipAmount = tipApplied ? (subtotal - discountAmount) * (tipRate / 100) : 0;
    const total = subtotal - discountAmount + taxAmount + tipAmount;
    const activeOrderTotal = Number(activeTableOrder?.total || 0);
    const displayTotal = cart.length > 0 ? total : activeOrderTotal;
    // With saved lines plus an unsent cart the server reprices the whole order, so no amount is promised.
    const hasSavedOrderItems = Boolean(currentOrderId) && (activeTableOrder?.items?.length ?? 0) > 0;
    const chargeLabel = cart.length > 0 && hasSavedOrderItems ? 'Cobrar' : `Cobrar ${formatMoney(displayTotal)}`;
    const branchHasNoWarehouse = hasWarehouse === false;
    const canProcessPayment = canPay && canIssueInvoice && (cart.length > 0 || Boolean(currentOrderId));
    const hasOrderTarget = Boolean(selectedTable) || orderType === 'TAKEOUT' || Boolean(currentOrderId);
    const canSubmitToKitchen = canSendToKitchen && cart.length > 0 && hasOrderTarget && !sendingToKitchen;
    const orderTypeLocked = Boolean(currentOrderId || activeTableOrder);
    const visibleCategories = categories.filter(c => isCategoryVisibleInMenu(c) && c.name !== 'Catering');
    const activeBrands = brands.filter(b => b.active);
    const ticketTitle = currentOrderId ? `Orden #${currentOrderId}` : 'Nueva orden';
    const fiscalLocked = Boolean(activeTableOrder?.invoiceNumber || activeTableOrder?.preInvoicedAt);
    const fiscalFieldsDisabled = fiscalLocked || savingFiscalCustomer;
    const setFiscalField = (patch: Partial<FiscalCustomerDraft>) => setFiscalCustomerDraft((current) => ({ ...current, ...patch }));
    const closeWarehouseAction = () => {
        if (processingWarehouseAction) return;
        setWarehouseAction(null);
        setOperationalWarehouseId(null);
        setPendingCancelReason(undefined);
    };
    const changeOrderType = (next: 'DINE_IN' | 'TAKEOUT') => {
        setOrderType(next);
        // "Mesa" sin mesa elegida abre el selector (solo fuera del espacio de una mesa del plano).
        if (next === 'DINE_IN' && !selectedTable) setShowTableModal(true);
    };

    const ticketActions = (
        <div className="pos-ticket-actions">
            <Button
                size="lg"
                icon={Send}
                onClick={handleSendToKitchen}
                loading={sendingToKitchen}
                disabled={!canSubmitToKitchen}
                title={canSendToKitchen ? 'Enviar a Cocina (Ctrl+K)' : 'Tu rol no puede enviar a cocina'}
            >
                {sendingToKitchen ? 'Enviando...' : 'Enviar a cocina'}
            </Button>
            <Button
                size="lg"
                variant="primary"
                icon={CreditCard}
                onClick={handlePayment}
                loading={processingPayment}
                disabled={!canProcessPayment || processingPayment}
                title={!canPay || !canIssueInvoice ? 'Tu rol necesita permisos de cobro y facturación' : 'Pagar (Ctrl+P)'}
            >
                {processingPayment ? 'Preparando...' : chargeLabel}
            </Button>
        </div>
    );

    return (
        <div className={`pos-container-new pos-layout ${embedded ? 'pos-embedded' : ''}`}>
            {/* El cobro es financiero y no descarga inventario. La advertencia se
                limita al flujo operativo de entrega, que sí exige una bodega. */}
            {branchHasNoWarehouse && (
                <div className="pos-warehouse-banner" role="alert">
                    <AlertTriangle size={20} className="pos-warehouse-banner-icon" aria-hidden="true" />
                    <div className="pos-warehouse-banner-text">
                        <strong>Entrega de inventario no disponible</strong>
                        <span>
                            Puedes emitir la factura y cobrar, pero no completar la entrega con descarga de
                            inventario hasta configurar un almacén para esta sucursal.
                        </span>
                    </div>
                    {canManageWarehouse && (
                        <Button size="sm" onClick={() => navigate('/warehouses')}>
                            Ir a Bodegas
                        </Button>
                    )}
                </div>
            )}

            {/* Main Content */}
            <div className="pos-main-new">
                {/* Productos: búsqueda, categorías y grilla */}
                <section className="product-area" aria-label="Productos">
                    <div className="pos-toolbar">
                        {embedded && (
                            <Button
                                variant="secondary"
                                icon={ChevronLeft}
                                onClick={() => {
                                    void onOperationalChange?.();
                                    onExit?.();
                                }}
                            >
                                Mesas
                            </Button>
                        )}
                        <Input
                            ref={searchInputRef}
                            type="search"
                            className="pos-search"
                            prefix={<Search size={16} aria-hidden="true" />}
                            suffix={searchQuery ? (
                                <IconButton size="sm" icon={X} label="Limpiar búsqueda" tooltip="Limpiar búsqueda" onClick={() => setSearchQuery('')} />
                            ) : undefined}
                            aria-label="Buscar producto"
                            placeholder="Buscar producto (Ctrl+F)"
                            value={searchQuery}
                            onChange={(e) => setSearchQuery(e.target.value)}
                        />
                        <ThemeToggle />
                    </div>

                    <Tabs
                        ariaLabel="Categorías"
                        active={selectedCategory === null ? 'all' : String(selectedCategory)}
                        onChange={(id) => setSelectedCategory(id === 'all' ? null : Number(id))}
                        tabs={[
                            { id: 'all', label: 'Todos' },
                            ...visibleCategories.map((cat) => ({ id: String(cat.id), label: cat.name })),
                        ]}
                    />

                    {activeBrands.length > 0 && (
                        <div className="pos-brand-switcher" role="group" aria-label="Marca">
                            <Button
                                size="sm"
                                variant={selectedBrand === null ? 'primary' : 'secondary'}
                                aria-pressed={selectedBrand === null}
                                onClick={() => setSelectedBrand(null)}
                            >
                                Todas
                            </Button>
                            {activeBrands.map(brand => (
                                <Button
                                    key={brand.id}
                                    size="sm"
                                    variant={selectedBrand === brand.id ? 'primary' : 'secondary'}
                                    aria-pressed={selectedBrand === brand.id}
                                    onClick={() => setSelectedBrand(brand.id)}
                                >
                                    {brand.color && (
                                        <span className="pos-brand-dot" style={{ background: brand.color }} aria-hidden="true" />
                                    )}
                                    {brand.name}
                                </Button>
                            ))}
                        </div>
                    )}
                    <div className="products-grid-new">
                        {filteredMenuItems.map(item => (
                            <POSProductCard
                                key={item.id}
                                item={item}
                                onClick={handleItemClick}
                                onContextMenu={handleItemRightClick}
                                onQuantityEdit={handleQuantityEdit}
                                formatMoney={formatMoney}
                                stockBadge={stockBadgeFor(stockAvailability.get(item.id))}
                            />
                        ))}
                        {filteredMenuItems.length === 0 && (
                            <div className="no-products">
                                <EmptyState icon={Search} title="No se encontraron productos" description="Prueba otra búsqueda o categoría." />
                            </div>
                        )}
                    </div>
                </section>

                {/* Orden actual: tipo, destino, cliente, líneas, totales y acciones */}
                <aside className={`cart-area ${showMobileCart ? 'mobile-visible' : ''}`} aria-label="Orden actual">
                    {showMobileCart && (
                        <div className="mobile-cart-header">
                            <Button
                                icon={ChevronLeft}
                                onClick={() => setShowMobileCart(false)}
                                className="pos-mobile-back"
                            >
                                Volver al Menú
                            </Button>
                        </div>
                    )}
                    <div className="pos-ticket-head">
                        <div className="pos-ticket-title">
                            <h2>{ticketTitle}</h2>
                            <IconButton icon={Printer} label="Imprimir" tooltip="Imprimir" onClick={handlePrint} />
                        </div>
                        {!orderTypeLocked && (
                            <div className="pos-order-type">
                                <SegmentedControl
                                    ariaLabel="Tipo de orden"
                                    value={orderType}
                                    onChange={changeOrderType}
                                    options={[
                                        { value: 'DINE_IN', label: 'Mesa' },
                                        { value: 'TAKEOUT', label: 'Para llevar' },
                                    ]}
                                />
                            </div>
                        )}
                        <div className="pos-ticket-targets">
                            {orderType === 'TAKEOUT' && !orderTypeLocked ? (
                                <Input
                                    aria-label="Nombre para llamar"
                                    placeholder="Nombre para llamar"
                                    value={customerName}
                                    maxLength={191}
                                    onChange={(e) => setCustomerName(e.target.value)}
                                />
                            ) : selectedTable ? (
                                <div className="pos-target">
                                    <Grid3x3 size={16} aria-hidden="true" />
                                    <span className="pos-target__label">Mesa {selectedTable.number}{orderType === 'TAKEOUT' ? ' · para llevar' : ''}</span>
                                    {!embedded && (
                                        <Button size="sm" variant="ghost" onClick={() => setShowTableModal(true)}>
                                            Cambiar
                                        </Button>
                                    )}
                                </div>
                            ) : orderTypeLocked ? (
                                <div className="pos-target">
                                    <span className="pos-target__label">Para llevar{customerName ? ` · ${customerName}` : ''}</span>
                                </div>
                            ) : (
                                <Button icon={Grid3x3} className="pos-target-button" onClick={() => setShowTableModal(true)}>
                                    Seleccionar mesa
                                </Button>
                            )}
                            <Button
                                className="pos-target-button"
                                onClick={openFiscalCustomerModal}
                                aria-haspopup="dialog"
                                aria-expanded={showFiscalCustomer}
                                title="Datos fiscales del cliente"
                            >
                                {fiscalCustomer.taxId ? `${fiscalCustomer.taxIdType || 'ID'} ${fiscalCustomer.taxId}` : 'Consumidor final'}
                            </Button>
                        </div>
                    </div>
                    {activeTableOrder && (
                        <div
                            className="pos-active-order-summary"
                            style={{ '--waiter-accent': waiterAccentColor } as CSSProperties}
                        >
                            <div className="pos-active-order-row">
                                <div className="pos-active-order-info">
                                    <div className="pos-active-order-line">
                                        <strong>Orden activa #{activeTableOrder.id}</strong>
                                        <span className="pos-active-order-waiter">
                                            {activeTableOrder.user?.name || 'Sin mesero'}
                                        </span>
                                    </div>
                                    <div className="pos-active-order-meta">
                                        Estado: {getOrderStatusLabel(activeTableOrder.status)} · {activeTableOrder.items?.length || 0} items
                                    </div>
                                    <div className="pos-active-order-actions">
                                        {canCancelActive && activeTableOrder.financialStatus === 'UNPAID' && !activeTableOrder.payments?.length && activeTableOrder.status !== 'CANCELLED' && (
                                            <Button size="sm" variant="danger" onClick={handleCancelActiveOrder}>
                                                Cancelar
                                            </Button>
                                        )}
                                        {canVoidLines && !orderLineVoidBlocker(activeTableOrder) && voidableOrderLines(activeTableOrder).length > 0 && (
                                            <Button
                                                size="sm"
                                                onClick={() => setShowLineVoid(true)}
                                                title="Anular una línea ya enviada a cocina y registrar su merma"
                                            >
                                                Anular línea
                                            </Button>
                                        )}
                                    </div>
                                </div>
                                <strong className="pos-active-order-total">
                                    {formatMoney(activeOrderTotal)}
                                </strong>
                            </div>
                        </div>
                    )}
                    {seatMode && (
                        <SeatSelector seats={seatCount} value={activeSeat} onChange={setSeatTarget} />
                    )}
                    <OrderCart
                        cart={cart}
                        seatMode={seatMode}
                        seatCount={seatCount}
                        onChangeLineSeat={changeLineSeat}
                        discount={discount}
                        taxRate={resolveConfiguredTaxRate(settings)}
                        tipRate={tipRate}
                        tipEnabled={tipApplied}
                        onUpdateQuantity={updateQuantity}
                        onRemoveItem={removeFromCart}
                        onDiscountChange={(value) => {
                            setDiscount(value);
                            setDiscountAmountOverride(null);
                            setAppliedPromotionCode(null);
                        }}
                        onTipToggle={settings.tipEnabled === 'true' ? (enabled) => setTipApplied(enabled) : undefined}
                        enablePromotions={settings.enablePromotions === 'true'}
                        onApplyPromotion={handleApplyPromotion}
                        promotionBranchId={promotionBranchId}
                        formatMoney={formatMoney}
                        hideHeader
                        footerActions={ticketActions}
                    />
                </aside>
            </div>

            {showMobileActions && !showMobileCart && (
                <div className="pos-mobile-actions">
                    <Button
                        size="lg"
                        icon={Send}
                        onClick={handleSendToKitchen}
                        loading={sendingToKitchen}
                        disabled={!canSubmitToKitchen}
                    >
                        {sendingToKitchen ? 'Enviando...' : 'Enviar'}
                    </Button>
                    <Button
                        size="lg"
                        variant="primary"
                        icon={CreditCard}
                        onClick={handlePayment}
                        loading={processingPayment}
                        disabled={!canProcessPayment || processingPayment}
                    >
                        {processingPayment ? 'Preparando...' : 'Cobrar'}
                    </Button>
                </div>
            )}

            {/* Mobile Cart Summary Bar */}
            <div className="mobile-cart-summary">
                <div className="cart-total-preview">
                    <span className="cart-total-label">Total:</span>
                    <span className="cart-total-value">{formatMoney(displayTotal)}</span>
                </div>
                <Button variant="primary" onClick={() => setShowMobileCart(true)}>
                    Ver Orden ({cart.reduce((acc, item) => acc + item.quantity, 0) || activeTableOrder?.items?.length || 0})
                </Button>
            </div>

            <KitchenLineVoidModal
                isOpen={showLineVoid}
                order={activeTableOrder}
                onClose={() => setShowLineVoid(false)}
                onVoided={(updated) => {
                    if (updated) {
                        setActiveTableOrder((current) => (current?.id === updated.id ? { ...current, ...updated } : current));
                        void syncOrderContext(updated.id).catch((error) => {
                            notifyError(error, 'La línea fue anulada, pero la orden no pudo actualizarse (recarga la página)', { type: 'warning' });
                        });
                    }
                }}
            />
            {/* Modals */}
            {showTableModal && (
                <TableSelectionModal
                    tables={tables}
                    excludeTableId={selectedTable?.id}
                    onSelectTable={handleSelectTable}
                    onClose={() => setShowTableModal(false)}
                />
            )}

            {showPaymentModal && (
                <PaymentModal
                    isOpen={showPaymentModal}
                    onClose={() => {
                        setShowPaymentModal(false);
                        setPaymentOrder(null);
                    }}
                    orderId={paymentOrder?.id ?? null}
                    orderTotal={Number(paymentOrder?.total ?? 0)}
                    order={paymentOrder}
                    onPaymentSuccess={handlePaymentComplete}
                    currencySymbol={currencySymbol}
                    hasUsableCashShift={hasUsableCashShift(shiftStatus, paymentOrder?.branchId)}
                        cashShiftNotice={centralShiftNotice(shiftStatus, paymentOrder?.branchId, canManageShift)}
                    seatMode={paymentSeatAccounts}
                    currentTableId={paymentOrder?.tableId ?? null}
                    tableNumberById={tableNumberById}
                />
            )}

            {showFiscalCustomer && (
                <FullScreenModal
                    size="compact"
                    isOpen
                    onClose={closeFiscalCustomerModal}
                    title="Datos fiscales del cliente"
                    subtitle="Déjalos vacíos para consumidor final. Si registras identificación tributaria, nombre, tipo e identificación son obligatorios y quedarán congelados al emitir."
                    footer={fiscalLocked
                        ? <Button type="button" variant="primary" onClick={closeFiscalCustomerModal}>Cerrar</Button>
                        : ({ requestClose }: { requestClose(): void }) => (
                            <>
                                <Button type="button" variant="secondary" onClick={requestClose} disabled={savingFiscalCustomer}>
                                    Cancelar
                                </Button>
                                <Button type="submit" form="pos-fiscal-form" variant="primary" loading={savingFiscalCustomer}>
                                    {savingFiscalCustomer ? 'Guardando...' : 'Guardar'}
                                </Button>
                            </>
                        )}
                >
                    <form
                        id="pos-fiscal-form"
                        noValidate
                        onSubmit={(event) => {
                            event.preventDefault();
                            if (!fiscalLocked) void saveFiscalCustomer();
                        }}
                    >
                        <FormGrid columns="repeat(auto-fit, minmax(min(100%, 14rem), 1fr))">
                            <Field label="Nombre o razón social" htmlFor="pos-fiscal-customer-name">
                                <Input id="pos-fiscal-customer-name" value={fiscalCustomerDraft.customerName} maxLength={191} disabled={fiscalFieldsDisabled} onChange={(event) => setFiscalField({ customerName: event.target.value })} placeholder="Consumidor final" />
                            </Field>
                            <Field label="Tipo de identificación" htmlFor="pos-fiscal-tax-id-type">
                                <Input id="pos-fiscal-tax-id-type" value={fiscalCustomerDraft.taxIdType} maxLength={50} disabled={fiscalFieldsDisabled} onChange={(event) => setFiscalField({ taxIdType: event.target.value })} placeholder="RUC, NIT u otro configurado" />
                            </Field>
                            <Field label="Identificación tributaria" htmlFor="pos-fiscal-tax-id">
                                <Input id="pos-fiscal-tax-id" value={fiscalCustomerDraft.taxId} maxLength={100} disabled={fiscalFieldsDisabled} onChange={(event) => setFiscalField({ taxId: event.target.value })} />
                            </Field>
                            <Field label="Teléfono" htmlFor="pos-fiscal-phone">
                                <Input id="pos-fiscal-phone" type="tel" value={fiscalCustomerDraft.phone} maxLength={50} disabled={fiscalFieldsDisabled} onChange={(event) => setFiscalField({ phone: event.target.value })} />
                            </Field>
                        </FormGrid>
                        <div className="pos-fiscal-wide">
                            <Field label="Dirección fiscal" htmlFor="pos-fiscal-address">
                                <Textarea id="pos-fiscal-address" rows={2} value={fiscalCustomerDraft.fiscalAddress} maxLength={1000} disabled={fiscalFieldsDisabled} onChange={(event) => setFiscalField({ fiscalAddress: event.target.value })} />
                            </Field>
                            <Field label="Correo" htmlFor="pos-fiscal-email">
                                <Input id="pos-fiscal-email" type="email" value={fiscalCustomerDraft.email} maxLength={191} disabled={fiscalFieldsDisabled} onChange={(event) => setFiscalField({ email: event.target.value })} />
                            </Field>
                        </div>
                    </form>
                    {fiscalCustomerError && (
                        <p className="pos-fiscal-error" role="alert">{fiscalCustomerError}</p>
                    )}
                    {fiscalLocked && (
                        <p className="shift-warning-note">La prefactura o factura ya fue emitida; estos datos son de solo lectura.</p>
                    )}
                </FullScreenModal>
            )}

            {showKeypad && (
                <NumericKeypad
                    onConfirm={handleKeypadConfirm}
                    onClose={() => setShowKeypad(false)}
                    initialValue={1}
                />
            )}

            {warehouseAction && (
                <FullScreenModal
                    size="compact"
                    isOpen
                    onClose={closeWarehouseAction}
                    title="Bodega para registrar merma"
                    subtitle="La orden ya fue enviada a cocina. Selecciona la bodega donde se registrará el desperdicio."
                    footer={({ requestClose }: { requestClose(): void }) => (
                        <>
                            <Button
                                type="button"
                                variant="secondary"
                                disabled={processingWarehouseAction}
                                onClick={requestClose}
                            >
                                Volver
                            </Button>
                            <Button
                                type="button"
                                variant="primary"
                                loading={processingWarehouseAction}
                                disabled={!operationalWarehouseId || processingWarehouseAction}
                                onClick={() => void handleWarehouseAction()}
                            >
                                {processingWarehouseAction ? 'Procesando…' : 'Confirmar'}
                            </Button>
                        </>
                    )}
                >
                    <Field label="Bodega operativa" htmlFor="pos-operational-warehouse">
                        <AppSelect
                            inputId="pos-operational-warehouse"
                            placeholder="Seleccionar bodega…"
                            options={warehouseOptions}
                            value={operationalWarehouseId}
                            onChange={setOperationalWarehouseId}
                        />
                    </Field>
                    {branchWarehouses.length === 0 && (
                        <p className="shift-warning-note">No hay una bodega tipo sucursal configurada para completar esta operación.</p>
                    )}
                </FullScreenModal>
            )}

            {modifierItem && (
                <ModifierSelectorModal
                    item={modifierItem}
                    groups={modifierGroups}
                    loading={loadingModifiers}
                    formatMoney={formatMoney}
                    onClose={() => {
                        setModifierItem(null);
                        setModifierGroups([]);
                    }}
                    onConfirm={handleModifierConfirm}
                />
            )}

            {/* Cash Shift Warning Modal */}
            {showShiftWarning && shiftStatus && (
                <FullScreenModal
                    size="compact"
                    isOpen
                    onClose={() => setShowShiftWarning(false)}
                    title={shiftStatus.requiresClose ? 'Turno de caja pendiente' : 'Sin turno de caja'}
                    subtitle={canManageShift
                        ? shiftStatus.message
                        : 'No hay un turno de caja activo. Solicita al cajero o administrador que abra un turno para procesar pagos.'}
                    footer={canManageShift ? ({ requestClose }: { requestClose(): void }) => (
                        <>
                            <Button type="button" variant="secondary" onClick={requestClose}>Cerrar</Button>
                            <Button type="button" variant="primary" onClick={() => navigate('/cash-registers')}>
                                {shiftStatus.requiresClose ? 'Ir a cerrar turno' : 'Ir a abrir turno'}
                            </Button>
                        </>
                    ) : (
                        <Button type="button" variant="primary" onClick={() => setShowShiftWarning(false)}>Entendido</Button>
                    )}
                >
                    {shiftStatus.requiresClose && shiftStatus.shift && (
                        <dl className="shift-warning-details">
                            <div><dt>Caja</dt><dd>{shiftStatus.shift.cashRegister?.name}</dd></div>
                            <div><dt>Abierto</dt><dd>{new Date(shiftStatus.shift.startDate).toLocaleString('es-NI')}</dd></div>
                        </dl>
                    )}
                    <p className="shift-warning-note">
                        {canManageShift
                            ? 'Aviso: Debe tener un turno activo válido para efectuar ventas.'
                            : canSendToKitchen
                                ? 'Aviso: Puedes crear órdenes y enviarlas a cocina. Los cobros los registra cajería y requieren turno activo.'
                                : 'Aviso: Los cobros los registra cajería y requieren turno de caja activo.'}
                    </p>
                </FullScreenModal>
            )}
        </div>
    );
}

interface ModifierSelectorModalProps {
    item: MenuItem;
    groups: ModifierGroupWithModifiers[];
    loading: boolean;
    formatMoney: (amount: unknown) => string;
    onClose: () => void;
    onConfirm: (selected: SelectedModifier[]) => void;
}

function ModifierSelectorModal({
    item,
    groups,
    loading,
    formatMoney,
    onClose,
    onConfirm
}: ModifierSelectorModalProps) {
    // Selección por grupo (ids de modificadores elegidos).
    const [selected, setSelected] = useState<Record<number, number[]>>({});

    const toggleModifier = (group: ModifierGroupWithModifiers, modifierId: number) => {
        setSelected(prev => {
            const current = prev[group.id] || [];
            const isSelected = current.includes(modifierId);
            const max = group.maxSelect;

            // Single-choice group behaves like a radio (replace selection).
            if (max === 1) {
                if (isSelected) {
                    // Allow clearing only when the group is optional (minSelect === 0).
                    return { ...prev, [group.id]: group.minSelect > 0 ? current : [] };
                }
                return { ...prev, [group.id]: [modifierId] };
            }

            if (isSelected) {
                return { ...prev, [group.id]: current.filter(id => id !== modifierId) };
            }

            // Respect the upper bound for multi-select groups (null = unlimited).
            if (max != null && current.length >= max) {
                return prev;
            }
            return { ...prev, [group.id]: [...current, modifierId] };
        });
    };

    const selectedOptions: SelectedModifier[] = groups.flatMap(group =>
        (selected[group.id] || [])
            .map(id => group.modifiers.find(m => m.id === id))
            .filter((m): m is ModifierOption => Boolean(m))
            .map(m => ({ id: m.id, name: m.name, price: Number(m.price) }))
    );

    const modifiersExtra = selectedOptions.reduce((sum, mod) => sum + mod.price, 0);
    const subtotal = Number(item.price) + modifiersExtra;

    // Every group must satisfy its minSelect before the item can be added.
    const isValid = groups.every(group => (selected[group.id] || []).length >= group.minSelect);

    const groupHint = (group: ModifierGroupWithModifiers): string => {
        const min = group.minSelect;
        const max = group.maxSelect;
        if (min > 0 && max != null) return min === max ? `Elige ${min}` : `Elige ${min}–${max}`;
        if (min > 0) return `Elige al menos ${min}`;
        if (max != null) return `Hasta ${max}`;
        return 'Opcional';
    };

    return (
        <FullScreenModal
            isOpen
            onClose={onClose}
            title={item.name}
            subtitle="Personaliza el producto y revisa el subtotal antes de agregarlo."
            footerStart={(
                <div className="pos-modifier-subtotal">
                    <span>Subtotal</span>
                    <strong>{formatMoney(subtotal)}</strong>
                </div>
            )}
            footer={({ requestClose }: { requestClose(): void }) => (
                <>
                    <Button type="button" variant="secondary" onClick={requestClose}>Cancelar</Button>
                    <Button type="button" variant="primary" onClick={() => onConfirm(selectedOptions)} disabled={loading || !isValid}>Agregar</Button>
                </>
            )}
        >
            <div className="pos-modifier-body">
                {loading ? (
                    <div className="pos-modifier-empty"><Spinner size={20} label="Cargando modificadores" /> Cargando modificadores...</div>
                ) : groups.length === 0 ? (
                    <p className="pos-modifier-empty">Este producto no tiene modificadores.</p>
                ) : (
                    groups.map(group => {
                        const groupSelected = selected[group.id] || [];
                        return (
                            <section key={group.id} className="pos-modifier-group" aria-label={group.name}>
                                <div className="pos-modifier-group-head">
                                    <h3 className="pos-modifier-group-name">{group.name}</h3>
                                    <Badge tone={group.minSelect > 0 ? 'primary' : 'neutral'}>{groupHint(group)}</Badge>
                                </div>
                                <div className="pos-modifier-options">
                                    {group.modifiers.map(mod => {
                                        const checked = groupSelected.includes(mod.id);
                                        return (
                                            <Checkbox
                                                key={mod.id}
                                                className="pos-modifier-option"
                                                checked={checked}
                                                onChange={() => toggleModifier(group, mod.id)}
                                                label={(
                                                    <>
                                                        <span className="pos-modifier-option-name">{mod.name}</span>
                                                        {Number(mod.price) > 0 && (
                                                            <span className="pos-modifier-option-price">
                                                                +{formatMoney(Number(mod.price))}
                                                            </span>
                                                        )}
                                                    </>
                                                )}
                                            />
                                        );
                                    })}
                                </div>
                            </section>
                        );
                    })
                )}
            </div>
        </FullScreenModal>
    );
}
