import { lazy, Suspense, useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { plural } from '../../../core/text';
import { getApiErrorMessage } from '@web/utils/apiError';
import { can } from '../../../core/permissions';
import type { Realtime } from '../../../core/realtime';
import type { Session } from '../../../core/session';
import type { Drafts } from '../../../data/drafts';
import type { CashApi } from '../../../data/cashApi';
import type { PaymentPlans } from '../../../data/paymentPlans';
import type { OfflineQueue, QueuedLine } from '../../../data/offlineQueue';
import { OfflineIndicator } from '../../../data/OfflineIndicator';
import { ownerKeyOf } from '../../../data/types';
import { isOnline } from '../../../data/useOnline';
import { cleanNote } from '../../../data/offlineQueue';
import type { OrderRef, WaiterApi } from '../../../data/waiterApi';
import type { PaymentApi } from '../payment/PaymentScreen';
import type { OrderIntent } from '../tables/TablesScreen';
import { CategoryRail } from './CategoryRail';
import { FullTicketScreen } from './FullTicketScreen';
import { ModifierSheet, type ModifierChoice } from './ModifierSheet';
import { IconArrowLeft, IconSearch } from '../../../ui/Icon';
import { ProductGrid } from './ProductGrid';
import { TicketPanel, type TicketPricing } from './TicketPanel';
import {
    buildRail,
    minutesSince,
    normalizeModifierGroups,
    normalizeProducts,
    normalizeServerLines,
    productsFor,
    promoLabels,
    sumQuantity,
    type ModifierGroup,
    type Product,
    type RailEntry,
    type ServerLine,
} from './orderModel';
import { useOrderDraft } from './useOrderDraft';
import { printOut, type PrintOut } from '../../print/printOut';
import { issueAndPrintBill, printFailureMessage } from '../../print/billPrint';
import { BillConfirm } from '../tables/BillConfirm';
import { ComandaSheet } from './ComandaSheet';
import type { OrderTicketLine } from '@web/printing/escpos/templates';
import { foreignTable, tableSeatCount, useSeatAccounts } from './seats';
import './order.css';
import './ticket.css';
import '../tables/sheets.css';

export type OrderApi = Pick<
    WaiterApi,
    'menu' | 'menuItem' | 'categories' | 'topSellers' | 'promotions' | 'orderDetail' | 'activeOrders' | 'addItem' | 'sendToKitchen' | 'createOrder' | 'updateItem' | 'removeItem' | 'deliverItems' | 'pricing' | 'authorizeDiscount' | 'supervisors' | 'discountLimit' | 'validateCoupon' | 'settings'
> &
    // Cuentas por silla: without them the order screen simply has no seats.
    Partial<Pick<WaiterApi, 'resolvedSettings' | 'floorPlan' | 'setItemsSeat'>> &
    // Imprimir cuenta from the order: without it the order screen only prints the order ticket.
    Partial<Pick<WaiterApi, 'preinvoice'>> &
    PaymentApi;

export interface OrderScreenProps {
    /** The customer survey after payment (locked screen); absent: no "Pedir opinión". */
    onSurvey?: (info: { orderId: number; waiterName: string }) => void;
    session: Session;
    api: OrderApi;
    drafts: Drafts;
    /** In-progress payment plans (keys of attempted legs); without it a plan only lives while the payment screen is open. */
    plans?: PaymentPlans;
    /** Loads the cash data layer: lets a cashier without a shift open one from the payment screen. */
    loadCash?: () => Promise<CashApi>;
    /** Opens Caja (to close a shift from another day / branch that blocks cash here). */
    onOpenCash?: (view?: 'openShifts') => void;
    realtime: Pick<Realtime, 'subscribe'>;
    queue: OfflineQueue | null;
    orderId: OrderRef;
    /** Needed for an order that exists only in the offline queue; otherwise read from the order. */
    tableId?: number;
    /** Label of the table ("5"): an order that only exists in the queue has no server order to read it from. */
    tableNumber?: string;
    intent?: OrderIntent;
    /** Other orders of this session that are ready: a small badge in the header, tapping it goes back to the tables. */
    readyCount?: number;
    invalidate?: () => Promise<void>;
    onBack: () => void;
    onPay?: () => void;
    onSplit?: () => void;
    onDiscount?: () => void;
    onMore?: () => void;
    /** Branch shown on the printed order ticket. */
    branchName?: string | null;
    /** Bluetooth printing; the print actions only exist when this tablet has a printer configured. */
    printer?: Partial<Pick<PrintOut, 'configured' | 'printComanda' | 'printInvoice'>>;
}

const LIVE_EVENTS = ['ORDER_UPDATE', 'ORDER_READY', 'KITCHEN_NOTIFICATION', 'TABLE_STATUS_CHANGED'] as const;
const REFETCH_DEBOUNCE_MS = 300;
const CLOCK_TICK_MS = 30_000;
const PRINT_MESSAGE_MS = 5_000;

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Json = Record<string, any>;
const isTemp = (id: OrderRef) => typeof id === 'string' && !/^\d+$/.test(id);

// Discount UI (sheet, keypad, supervisor screen) is only needed when the button is tapped.
const DiscountSheet = lazy(() => import('../discount/DiscountSheet').then((m) => ({ default: m.DiscountSheet })));

// Payment (three modes, keypad, split cards) is only needed when the cashier taps Cobrar.
const PaymentScreen = lazy(() => import('../payment/PaymentScreen'));

type SheetState = { product: Product; groups: ModifierGroup[] } | null;

// Cuentas por silla: the seat new products go to, per order, so it survives leaving the screen and coming back.
// Keyed by the order (never the table: the next party must start on Mesa) and by who is signed in: on a shared tablet
// another waiter must not inherit the seat. Only seats are kept; Mesa is the default.
// One entry per order: once an order created offline has its real id, the entry lives under the real id only.
const activeSeats = new Map<string, number>();
const seatMemoryKey = (owner: string | null, order: OrderRef) => `${owner ?? ''}|${order}`;
const recallSeat = (owner: string | null, order: OrderRef) => activeSeats.get(seatMemoryKey(owner, order)) ?? null;
const rememberSeat = (owner: string | null, order: OrderRef, seat: number | null) => {
    if (seat == null) activeSeats.delete(seatMemoryKey(owner, order));
    else activeSeats.set(seatMemoryKey(owner, order), seat);
};
/** Temp ids (orders created offline) this owner still has a seat remembered for. */
const rememberedTempOrders = (owner: string | null): string[] => {
    const prefix = seatMemoryKey(owner, '');
    return [...activeSeats.keys()].filter((k) => k.startsWith(prefix)).map((k) => k.slice(prefix.length)).filter(isTemp);
};

/** Test hook: forget the active seat of every order. */
export const clearActiveSeatMemory = () => activeSeats.clear();

const NO_TABLES = new Map<number, string>();

/**
 * Table id → number from the floor plan: names the seats that came from another table (the server stamps
 * `originTableId` on a join and on a partial transfer). A table without a number, or with a blank one, is left out:
 * its seats read "Otra mesa".
 */
function tableNumbersOf(plan: unknown): Map<number, string> {
    const tables = (plan as { tables?: Array<{ id?: unknown; number?: unknown }> } | null)?.tables;
    if (!Array.isArray(tables)) return NO_TABLES;
    const out = new Map<number, string>();
    for (const t of tables) {
        const number = String(t?.number ?? '').trim();
        if (number && t?.id != null && Number.isFinite(Number(t.id))) out.set(Number(t.id), number);
    }
    return out;
}

export function OrderScreen(props: OrderScreenProps) {
    const { session, api, drafts, realtime, queue, intent, onBack, onPay, onSplit, onDiscount, onMore, printer = printOut } = props;
    const user = session.user;
    const branchId = user.branchId;
    const ownerKey = ownerKeyOf(session);

    const [products, setProducts] = useState<Product[]>([]);
    const [categories, setCategories] = useState<unknown>([]);
    const [topIds, setTopIds] = useState<number[]>([]);
    const [promos, setPromos] = useState<unknown>([]);
    const [menuError, setMenuError] = useState<string | null>(null);
    const [order, setOrder] = useState<Json | null>(null);
    const [serverLines, setServerLines] = useState<ServerLine[]>([]);
    const [selected, setSelected] = useState<RailEntry['id'] | null>(null);
    const [search, setSearch] = useState('');
    const [sheet, setSheet] = useState<SheetState>(null);
    const [now, setNow] = useState(() => Date.now());
    const [notice, setNotice] = useState<string | null>(null);
    // The order on screen came from the saved active list, not from the server.
    const [savedData, setSavedData] = useState(false);
    const [queuedLines, setQueuedLines] = useState<QueuedLine[]>([]);
    const orderLoaded = useRef(false);

    const alive = useRef(true);
    const seq = useRef(0);
    const payHandled = useRef(false);
    const busyRef = useRef(false);
    const loadingIds = useRef(new Set<number>());
    const [loadingId, setLoadingId] = useState<number | null>(null);
    const [busy, setBusy] = useState(false);
    const [full, setFull] = useState(false);
    const [discountOpen, setDiscountOpen] = useState(false);
    const [payment, setPayment] = useState<'single' | 'split' | null>(null);

    // An order created offline carries a temp id until its create syncs; then the real order takes over.
    const [resolvedId, setResolvedId] = useState<number | null>(null);
    const orderId: OrderRef = resolvedId ?? props.orderId;
    const orderTableId: number | null = typeof order?.tableId === 'number' ? order.tableId : typeof order?.table?.id === 'number' ? order.table.id : null;
    // The table the screen was opened from: scopes the draft and counts the seats.
    const tableId = props.tableId ?? orderTableId;
    // The table the order sits on, as payment, the printed ticket and the kitchen read it: in a group of tables the
    // order may be on another member than the one the route names. The route's only stands in until the order loads.
    const seatTableId = order ? orderTableId : (props.tableId ?? null);
    const canEdit = can(user, 'orders.edit');
    const canDeliver = can(user, 'orders.deliver');

    useEffect(() => {
        const temp = props.orderId;
        if (!queue || !isTemp(temp)) return undefined;
        let live = true;
        const check = async () => {
            const real = await queue.resolveTemp(String(temp));
            if (live && real != null && /^\d+$/.test(String(real))) setResolvedId(Number(real));
        };
        void check();
        const off = queue.onSynced(() => void check());
        return () => {
            live = false;
            off();
        };
    }, [queue, props.orderId]);

    // Lines sent while offline are not on the server yet: the ticket still has to show them.
    useEffect(() => {
        if (!queue?.queuedLines) return undefined;
        let live = true;
        const refresh = () => {
            queue.queuedLines(orderId).then(
                (lines) => live && setQueuedLines(lines),
                () => undefined,
            );
        };
        refresh();
        const off = queue.subscribe(refresh);
        const offSynced = queue.onSynced?.((item) => {
            refresh();
            if (item.operationType !== 'CREATE_ORDER') void loadOrderRef.current();
        });
        return () => {
            live = false;
            off();
            offSynced?.();
        };
    }, [queue, orderId]);

    // ---- order ----
    const loadOrder = useCallback(async (): Promise<boolean | undefined> => {
        if (isTemp(orderId)) return undefined; // created offline and not synced yet: nothing on the server to read
        const mine = ++seq.current;
        // The active list is cached (TTL) and carries modifiers; it is also the offline fallback for the order itself.
        const readActive = async (): Promise<Json[] | null> => {
            if (branchId == null) return null;
            try {
                return (await api.activeOrders(branchId)).data as Json[];
            } catch {
                return null;
            }
        };
        try {
            const detail = await api.orderDetail(Number(orderId));
            let lines = normalizeServerLines(detail);
            // GET /orders/:id omits modifiers.
            if (lines.length > 0) {
                const active = await readActive();
                const names = new Map<number, string[]>(normalizeServerLines(active?.find((o) => o.id === detail.id)).map((l) => [l.id, l.modifiers]));
                lines = lines.map((l) => (l.modifiers.length === 0 && names.get(l.id)?.length ? { ...l, modifiers: names.get(l.id)! } : l));
            }
            if (!alive.current || mine !== seq.current) return;
            orderLoaded.current = true;
            setOrder(detail);
            setServerLines(lines);
            setSavedData(false);
            setNow(Date.now());
            setNotice(null);
            return true;
        } catch (cause) {
            // Only the very first load may fall back to the saved active list; an order already on screen is never
            // replaced by an older snapshot (it would hide lines that were just added).
            const fallback = orderLoaded.current ? undefined : (await readActive())?.find((o) => o.id === Number(orderId));
            if (!alive.current || mine !== seq.current) return;
            if (fallback) {
                orderLoaded.current = true;
                setOrder(fallback);
                setServerLines(normalizeServerLines(fallback));
                setSavedData(true);
            } else {
                setNotice(getApiErrorMessage(cause));
            }
            return false;
        }
    }, [api, orderId, branchId]);

    const loadOrderRef = useRef(loadOrder);
    loadOrderRef.current = loadOrder;

    useEffect(() => {
        alive.current = true;
        void loadOrder();
        return () => {
            alive.current = false;
        };
    }, [loadOrder]);

    useEffect(() => {
        let timer: ReturnType<typeof setTimeout> | null = null;
        const onEvent = (payload: unknown) => {
            const p = (payload ?? {}) as { orderId?: unknown };
            if (typeof p.orderId === 'number' && p.orderId !== Number(orderId)) return; // another table
            if (timer) clearTimeout(timer);
            timer = setTimeout(() => {
                timer = null;
                void loadOrder();
            }, REFETCH_DEBOUNCE_MS);
        };
        const unsubs = LIVE_EVENTS.map((type) => realtime.subscribe(type, onEvent));
        return () => {
            if (timer) clearTimeout(timer);
            unsubs.forEach((u) => u?.());
        };
    }, [realtime, loadOrder, orderId]);

    useEffect(() => {
        const id = setInterval(() => setNow(Date.now()), CLOCK_TICK_MS);
        return () => clearInterval(id);
    }, []);

    // ---- catalog (cache first; refreshed in the background) ----
    // Company tax rate (percent), loaded once: prices unsent lines like the server will. Failure keeps the "antes de IVA" fallback.
    const [companyRate, setCompanyRate] = useState<number | null>(null);
    useEffect(() => {
        let live = true;
        Promise.resolve(api.settings?.()).then(
            (s) => {
                const raw = s?.taxRate ?? s?.tax_rate;
                const n = raw == null || raw === '' ? NaN : Number(raw);
                if (live && Number.isFinite(n)) setCompanyRate(n);
            },
            () => undefined,
        );
        return () => {
            live = false;
        };
    }, [api]);
    useEffect(() => {
        if (branchId == null) return undefined;
        let live = true;
        api.menu(branchId, (d) => live && setProducts(normalizeProducts(d))).then(
            (res) => live && setProducts(normalizeProducts(res.data)),
            (cause) => live && setMenuError(getApiErrorMessage(cause)),
        );
        // Optional pieces: the menu works without them.
        api.categories().then((r) => live && setCategories(r.data), () => undefined);
        api.topSellers(branchId, { limit: 12 }).then(
            (r) => live && setTopIds((r.data ?? []).map((t: Json) => t.menuItemId).filter((id: unknown): id is number => typeof id === 'number')),
            () => undefined,
        );
        api.promotions(branchId).then((r) => live && setPromos(r.data), () => undefined);
        return () => {
            live = false;
        };
    }, [api, branchId]);

    const promoMap = useMemo(() => promoLabels(promos, products, branchId), [promos, products, branchId]);
    const promoIds = useMemo(() => new Set(promoMap.keys()), [promoMap]);
    const rail = useMemo(() => buildRail({ categories, products, topIds, promoIds }), [categories, products, topIds, promoIds]);
    const current = rail.find((r) => r.id === selected)?.id ?? rail[0]?.id ?? null;

    const needle = search.trim().toLowerCase();
    const shown = useMemo(() => {
        if (needle) return products.filter((p) => p.name.toLowerCase().includes(needle));
        return current == null ? [] : productsFor(current, products, topIds, promoIds);
    }, [needle, products, current, topIds, promoIds]);

    // ---- draft ----
    const unsentOnServer = serverLines.filter((l) => l.state === 'new');
    const draft = useOrderDraft({
        drafts,
        api,
        ownerKey,
        tableId,
        orderId,
        // the draft belongs to this order only if it was written after the order opened
        orderCreatedAt: order?.createdAt ? Date.parse(String(order.createdAt)) || null : undefined,
        guests: typeof order?.guests === 'number' ? order.guests : undefined,
        serverUnsent: sumQuantity(unsentOnServer),
        onSent: () => void loadOrder(),
        onChanged: () => void loadOrder(), // a failed send may have left lines on the server
    });

    // ---- cuentas por silla ----
    const seatsOn = useSeatAccounts(api.resolvedSettings, branchId);
    // The raw choice is what is remembered: the clamp below (seatNow) is 0 seats until the floor plan loads.
    const [activeSeat, setActiveSeat] = useState<number | null>(() => recallSeat(ownerKey, props.orderId));
    /** A choice made on this visit is never replaced by a remembered one that arrives later. */
    const seatPicked = useRef(false);
    const pickSeat = (seat: number | null) => {
        seatPicked.current = true;
        setActiveSeat(seat);
        rememberSeat(ownerKey, orderId, seat);
        if (orderId !== props.orderId) rememberSeat(ownerKey, props.orderId, null); // opened by its temp id, already synced
    };
    // The order created offline just got its real id: the choice follows it and leaves the temp id.
    useEffect(() => {
        if (resolvedId == null) return;
        const known = recallSeat(ownerKey, resolvedId);
        rememberSeat(ownerKey, props.orderId, null);
        if (seatPicked.current || activeSeat != null) rememberSeat(ownerKey, resolvedId, activeSeat);
        else if (known != null) setActiveSeat(known); // reopened by a temp id that had already synced
        // eslint-disable-next-line react-hooks/exhaustive-deps -- only when the id resolves; later changes go through pickSeat
    }, [resolvedId]);
    // It synced while this screen was closed: nobody was there to move the choice, so an order opened by its real id
    // asks the queue whether one of the temp orders with a remembered seat became this one.
    useEffect(() => {
        if (!queue || isTemp(props.orderId) || activeSeats.has(seatMemoryKey(ownerKey, props.orderId))) return undefined;
        const temps = rememberedTempOrders(ownerKey);
        if (temps.length === 0) return undefined;
        let live = true;
        void (async () => {
            for (const temp of temps) {
                const real = await queue.resolveTemp(temp).catch(() => null);
                if (real == null || String(real) !== String(props.orderId)) continue;
                // The memory moves even if the screen closed meanwhile; only a choice made on this visit stops it.
                const moved = recallSeat(ownerKey, temp);
                rememberSeat(ownerKey, temp, null);
                if (seatPicked.current) return;
                if (moved != null && !activeSeats.has(seatMemoryKey(ownerKey, props.orderId))) rememberSeat(ownerKey, props.orderId, moved);
                const seat = recallSeat(ownerKey, props.orderId);
                if (live && seat != null) setActiveSeat(seat);
                return;
            }
        })();
        return () => {
            live = false;
        };
    }, [queue, ownerKey, props.orderId]);
    // Floor plan: counts the seats (only with the setting on) and names the tables other seats came from. Those lines
    // exist whatever the setting says now, so one of them is enough to ask for the plan. One request serves both.
    const hasForeignLine = useMemo(() => serverLines.some((l) => l.seat != null && foreignTable(l, seatTableId) != null), [serverLines, seatTableId]);
    const needPlan = (seatsOn && tableId != null) || hasForeignLine;
    const [plan, setPlan] = useState<unknown>(null);
    useEffect(() => {
        if (!needPlan || branchId == null || !api.floorPlan) {
            setPlan(null);
            return undefined;
        }
        let live = true;
        const apply = (next: unknown) => {
            if (live) setPlan(next);
        };
        api.floorPlan(branchId, apply).then((r) => apply(r.data), () => undefined);
        return () => {
            live = false;
        };
    }, [api, needPlan, branchId]);
    const seatCount = useMemo(() => (seatsOn && tableId != null ? tableSeatCount(plan, tableId) : 0), [seatsOn, plan, tableId]);
    const tableNumbers = useMemo(() => tableNumbersOf(plan), [plan]);
    const dineIn = !order?.orderType || order.orderType === 'DINE_IN';
    const seatMode = seatsOn && tableId != null && seatCount > 1 && dineIn;
    // A seat beyond the table (capacity lowered, tables split) falls back to the table.
    const seatNow = seatMode && activeSeat != null && activeSeat <= seatCount ? activeSeat : null;
    // Seats are fixed once the order is invoiced or a payment went in (the server refuses it too).
    const seatsEditable = canEdit && !order?.invoiceNumber && (!order?.financialStatus || order.financialStatus === 'UNPAID');
    const addOpts = seatNow != null ? { seat: seatNow } : undefined;

    const quantities = useMemo(() => {
        const map = new Map<number, number>();
        for (const l of draft.lines) map.set(l.menuItemId, (map.get(l.menuItemId) ?? 0) + l.quantity);
        // Only what is still to send marks a product: once it went to the kitchen the highlight clears.
        for (const l of serverLines) if (l.state === 'new') map.set(l.menuItemId, (map.get(l.menuItemId) ?? 0) + l.quantity);
        return map;
    }, [draft.lines, serverLines]);

    // ---- product actions ----
    /** null = the groups could not be loaded: a product that may require a modifier is never added blind. */
    const groupsFor = async (product: Product): Promise<ModifierGroup[] | null> => {
        if (product.modifierGroups === 0) return [];
        try {
            return normalizeModifierGroups((await api.menuItem(product.id)).data);
        } catch (cause) {
            setNotice(`No se pudieron cargar las opciones de ${product.name}. ${getApiErrorMessage(cause)}`);
            return null;
        }
    };

    /** One lookup per product at a time: a double tap neither refetches nor stacks two sheets. */
    const withGroups = async (product: Product, then: (groups: ModifierGroup[]) => void) => {
        if (!draft.loaded || loadingIds.current.has(product.id)) return;
        loadingIds.current.add(product.id);
        setLoadingId(product.id);
        try {
            const groups = await groupsFor(product);
            if (groups) then(groups);
        } finally {
            loadingIds.current.delete(product.id);
            setLoadingId(null);
        }
    };
    const tap = async (product: Product) => {
        if (product.modifierGroups === 0) {
            if (draft.loaded) draft.add(product, addOpts);
            return;
        }
        await withGroups(product, (groups) => {
            if (groups.some((g) => g.minSelect >= 1)) setSheet({ product, groups });
            else draft.add(product, addOpts);
        });
    };
    const hold = (product: Product) => withGroups(product, (groups) => setSheet({ product, groups }));
    const confirmSheet = (choice: ModifierChoice) => {
        if (sheet) draft.add(sheet.product, { ...choice, ...addOpts });
        setSheet(null);
    };

    /**
     * Payment is taken by the cashier (payments.process + invoices.issue; a waiter never sees Cobrar) and needs the live,
     * synced order: no connection, an order still in the offline queue, unsent products or an empty order never open it.
     */
    const canPay = can(user, 'payments.process') && can(user, 'invoices.issue');
    const openPayment = (mode: 'single' | 'split') => {
        if (!canPay) return;
        if (isTemp(orderId)) setNotice('Sincronizando pedido… cobrar requiere conexión.');
        else if (!isOnline()) setNotice('Cobrar requiere conexión.');
        else if (draft.count > 0 || unsentOnServer.length > 0) setNotice('Envía a cocina los productos nuevos antes de cobrar.');
        else if (serverLines.length === 0) setNotice('No hay productos para cobrar.');
        else {
            setNotice(null);
            setPayment(mode);
        }
    };
    const paymentClosed = () => {
        setPayment(null);
        void loadOrder(); // legs confirmed before leaving show in the ticket
    };
    const paymentFinished = async () => {
        // Paid in full: the order is over, nothing to remember for it.
        rememberSeat(ownerKey, orderId, null);
        rememberSeat(ownerKey, props.orderId, null);
        await props.invalidate?.(); // the server already freed the table on full payment: only the saved lists are stale
        onBack();
    };

    const paymentSurvey = props.onSurvey ? async (info: { orderId: number; waiterName: string }) => {
        try {
            await props.invalidate?.(); // the table is already free: the lists are stale when the waiter returns
        } catch {
            /* a stale list must not stop the customer's survey */
        }
        props.onSurvey!(info);
    } : undefined;

    // intent 'pay': go straight to the payment once the order and the draft are on screen
    useEffect(() => {
        if (intent === 'pay' && order && draft.loaded && !payHandled.current && canPay) {
            payHandled.current = true;
            if (onPay) onPay();
            else openPayment('single');
        }
        // eslint-disable-next-line react-hooks/exhaustive-deps -- runs once, when the order first shows
    }, [intent, order, draft.loaded, canPay]);

    /**
     * One server mutation at a time (deliver, edit an unsent server line): a double tap never repeats it.
     * Resolves true once the action itself succeeded (false when busy, offline or it failed).
     */
    const run = async (action: () => Promise<string | void>, needsConnection: string): Promise<boolean> => {
        if (busyRef.current) return false;
        if (!isOnline()) {
            setNotice(needsConnection);
            return false;
        }
        busyRef.current = true;
        setBusy(true);
        setNotice(null);
        let done = false;
        try {
            const message = await action();
            done = true;
            await loadOrder();
            if (message) setNotice(message);
        } catch (cause) {
            const notSynced = cause instanceof Error && cause.name === 'OrderNotSyncedError';
            setNotice(notSynced ? `${needsConnection} El pedido aún se está sincronizando.` : getApiErrorMessage(cause));
        } finally {
            busyRef.current = false;
            setBusy(false);
        }
        return done;
    };
    const deliver = (ids: number[]) =>
        void run(async () => {
            const res = await api.deliverItems(orderId, ids);
            const skipped = (res as { skipped?: number[] } | null)?.skipped?.length ?? 0;
            return skipped > 0 ? `${skipped} no estaban listos.` : undefined;
        }, 'Entregar requiere conexión.');
    const editConn = 'Editar el pedido requiere conexión.';
    const serverQuantity = (l: ServerLine, q: number) => void run(async () => void (await (q <= 0 ? api.removeItem(l.id) : api.updateItem(l.id, { quantity: q }))), editConn);
    /** Resolves false when the note was not saved (busy, offline, error): the sheet then stays open with the text. */
    const serverNote = (l: ServerLine, note: string) => run(async () => void (await api.updateItem(l.id, { notes: cleanNote(note) })), editConn);
    /** Note of a line still in the offline queue: only while it was never sent (the queue refuses otherwise). */
    const queuedNote = async (id: number, note: string): Promise<boolean> => {
        if (!queue?.setQueuedNote) return false;
        try {
            if (!(await queue.setQueuedNote(id, note))) setNotice('Ese producto ya se está enviando: su nota ya no se puede cambiar.');
            return true; // saved, or refused for good: nothing to keep open
        } catch (cause) {
            setNotice(getApiErrorMessage(cause));
            return false;
        }
    };
    const serverRemove = (l: ServerLine) => void run(async () => void (await api.removeItem(l.id)), editConn);
    const serverSeat = (l: ServerLine, seat: number | null) => void run(async () => void (await api.setItemsSeat?.(orderId, [l.id], seat)), editConn);
    const seats = seatMode
        ? { count: seatCount, active: seatNow, onActive: pickSeat, editable: seatsEditable, onDraftSeat: draft.setSeat, onServerSeat: serverSeat }
        : undefined;
    // Apart from `seats`: lines that already carry a seat are labelled even while seat mode is off (plan not loaded, offline).
    const seatTables = useMemo(() => ({ tableId: seatTableId, tableNumbers }), [seatTableId, tableNumbers]);

    /** Discounts need the live order: an unsynced temp order or no connection never opens the sheet. */
    const openDiscount = () => {
        if (isTemp(orderId)) setNotice('Sincronizando pedido… los descuentos requieren conexión.');
        else if (!isOnline()) setNotice('Requiere conexión para aplicar descuentos.');
        else setDiscountOpen(true);
    };
    const discountApplied = async () => {
        if ((await loadOrder()) === false) setNotice('Descuento aplicado, pero no se pudo actualizar el pedido. Revisa el total.');
    };

    // ---- printing (only with a Bluetooth printer configured on this tablet) ----
    const [hasPrinter, setHasPrinter] = useState(false);
    useEffect(() => {
        let live = true;
        Promise.resolve(printer.configured?.()).then(
            (ok) => live && setHasPrinter(!!ok),
            () => undefined,
        );
        return () => {
            live = false;
        };
    }, [printer]);
    const [printing, setPrinting] = useState(false);
    const printingRef = useRef(false);
    const [printMessage, setPrintMessage] = useState<string | null>(null);
    useEffect(() => {
        if (!printMessage) return undefined;
        const id = setTimeout(() => setPrintMessage(null), PRINT_MESSAGE_MS);
        return () => clearTimeout(id);
    }, [printMessage]);
    const [confirmBill, setConfirmBill] = useState(false);
    // Kept apart from `notice`: an order reload (any realtime event) clears the notice, and a failed print, possibly
    // after the pre-invoice was issued, must stay readable until the next print.
    const [printError, setPrintError] = useState<string | null>(null);
    /** One print at a time; a failure says why in the alert line. */
    const printWith = async (action: () => Promise<string>, what: string) => {
        if (printingRef.current) return;
        printingRef.current = true;
        setPrinting(true);
        setNotice(null);
        setPrintMessage(null);
        setPrintError(null);
        try {
            setPrintMessage(await action());
        } catch (cause) {
            setPrintError(printFailureMessage(cause, what));
        } finally {
            printingRef.current = false;
            setPrinting(false);
        }
    };

    /**
     * "Imprimir comanda": what is saved on the order, without any money. Saved lines not sent to the kitchen yet print
     * marked "(sin enviar)"; local drafts and lines still in the offline queue are not on the order yet: they never print.
     * A sheet asks first for an optional print-only comment.
     */
    const [comandaOpen, setComandaOpen] = useState(false);
    const openComanda = () => {
        if (!printer.printComanda) return;
        if (serverLines.length === 0) {
            setNotice('No hay productos guardados en el pedido para imprimir.');
            return;
        }
        setComandaOpen(true);
    };
    const printComanda = (comment: string) => {
        setComandaOpen(false);
        if (!printer.printComanda) return;
        const left = draft.count + queuedLines.reduce((n, l) => n + l.quantity, 0);
        const marked = sumQuantity(unsentOnServer);
        const items: OrderTicketLine[] = serverLines.map((l) => {
            const origin = foreignTable(l, seatTableId);
            return {
                quantity: l.quantity,
                name: l.name,
                modifiers: l.modifiers,
                notes: l.notes?.trim() || null,
                seat: l.seat ?? null,
                // An unknown origin table only reads "Otra mesa" next to a seat (as on screen); a line without seat prints nothing.
                originTableNumber: origin == null ? null : (tableNumbers.get(origin) ?? (l.seat != null ? 'Otra mesa' : null)),
                unsent: l.state === 'new',
            };
        });
        const data = {
            branchName: props.branchName ?? null,
            table: tableLabel,
            orderNumber: isTemp(orderId) ? null : String(orderId),
            date: new Date().toISOString(),
            waiter: typeof order?.user?.name === 'string' ? order.user.name : user.name,
            guests,
            comment: comment.trim() || null,
            items,
        };
        void printWith(async () => {
            await printer.printComanda!(data);
            const notes = [
                marked > 0 ? `${plural(marked, 'producto marcado', 'productos marcados')} (sin enviar)` : null,
                left > 0 ? `no incluye ${plural(left, 'producto nuevo', 'productos nuevos')} del ticket` : null,
            ].filter(Boolean);
            return notes.length ? `Comanda impresa: ${notes.join('; ')}.` : 'Comanda impresa.';
        }, 'la comanda');
    };

    const canPrintBill = hasPrinter && !!api.preinvoice && !!printer.printInvoice && can(user, 'invoices.issue') && !order?.invoiceNumber;
    const runPrintBill = () =>
        void printWith(async () => {
            try {
                await issueAndPrintBill(api, printer, Number(orderId));
            } finally {
                // The pre-invoice may have been issued even when the paper failed: show the frozen order either way
                // (awaited, so its refresh never clears the print error shown after it).
                await loadOrder();
                void props.invalidate?.().catch(() => undefined);
            }
            return 'Cuenta impresa.';
        }, 'la cuenta');
    /** "Imprimir cuenta": the same pre-invoice flow as the tables sheet; it freezes the order, so everything must be sent first. */
    const printBill = () => {
        if (!canPrintBill) return;
        if (isTemp(orderId)) setNotice('Sincronizando pedido… imprimir la cuenta requiere conexión.');
        else if (!isOnline()) setNotice('Imprimir la cuenta requiere conexión.');
        else if (draft.count > 0 || unsentOnServer.length > 0 || queuedLines.length > 0) setNotice('Envía a cocina los productos nuevos antes de imprimir la cuenta.');
        else if (serverLines.length === 0) setNotice('No hay productos para la cuenta.');
        else if (order?.preInvoicedAt) runPrintBill();
        else setConfirmBill(true);
    };

    const actions = {
        canPay,
        canSplit: canPay && can(user, 'bills.split'), // Dividir ends in payments the waiter cannot take
        // Every discount route requires orders.edit; orders.discount.apply only decides direct vs supervisor-authorized.
        canDiscount: can(user, 'orders.edit'),
        onPay: onPay ?? (() => openPayment('single')),
        onSplit: onSplit ?? (() => openPayment('split')),
        onDiscount: onDiscount ?? openDiscount,
        onMore,
        onPrintComanda: hasPrinter && printer.printComanda ? openComanda : undefined,
        onPrintBill: canPrintBill ? printBill : undefined,
        printing,
    };
    const productCount = sumQuantity(serverLines) + draft.count + queuedLines.reduce((n, l) => n + l.quantity, 0);
    const sentTotal = Number(order?.total) || 0;
    const orderDiscount = Number(order?.discount) || 0;
    const pricing: TicketPricing = {
        subtotal: serverLines.reduce((n, l) => n + l.subtotal, 0),
        discount: orderDiscount,
        tax: order?.tax != null ? Number(order.tax) || 0 : null,
        tip: Number(order?.tipAmount) || 0,
        companyRate,
        label: orderDiscount > 0 ? (order?.discountCode ? `Cupón ${String(order.discountCode)}` : String(order?.discountReason || 'Manual')) : null,
    };
    const elapsed = order?.createdAt ? `${minutesSince(order.createdAt, now)} min` : '';
    const tableLabel = order?.table?.number ? `Mesa ${order.table.number}` : props.tableNumber ? `Mesa ${props.tableNumber}` : 'Mesa';
    const guests = typeof order?.guests === 'number' ? order.guests : null;
    const initials = user.name
        .split(/\s+/)
        .slice(0, 2)
        .map((w) => w[0]?.toUpperCase() ?? '')
        .join('');

    return (
        <main className="pos" data-testid="pos-screen" data-order-id={String(orderId)}>
            <header className="pos-bar">
                <button type="button" className="pos-back" aria-label="Volver a mesas" onClick={onBack}>
                    <IconArrowLeft size={22} stroke={1.5} aria-hidden />
                </button>
                <strong className="pos-table">{tableLabel}</strong>
                <span className="muted pos-meta">{[guests != null ? `${guests} personas` : '', elapsed].filter(Boolean).join(' · ')}</span>
                {isTemp(orderId) && <span className="muted">Sincronizando…</span>}
                <label className="pos-search">
                    <IconSearch size={18} stroke={1.5} aria-hidden />
                    <input type="search" aria-label="Buscar producto" placeholder="Buscar" value={search} onChange={(e) => setSearch(e.target.value)} />
                </label>
                <OfflineIndicator queue={queue} />
                {(props.readyCount ?? 0) > 0 && (
                    <button type="button" className="pos-ready" aria-label={`Pedidos listos: ${props.readyCount}`} onClick={onBack}>
                        <span className="ready-dot" aria-hidden="true" />
                        {props.readyCount}
                    </button>
                )}
                <span className="pos-avatar" title={user.name} aria-label={`Usuario ${user.name}`}>
                    {initials}
                </span>
            </header>
            {savedData && !notice && <p className="muted pos-notice">Sin conexión · datos guardados</p>}
            {(printing || printMessage) && !notice && !menuError && !printError && (
                <p className="muted pos-notice" role="status">
                    {printing ? 'Imprimiendo…' : printMessage}
                </p>
            )}
            {(menuError || notice || printError) && (
                <p className="error pos-notice" role="alert">
                    {menuError ?? notice ?? printError}
                </p>
            )}
            <div className="pos-body">
                <CategoryRail entries={rail} selected={current} onSelect={(id) => { setSelected(id); setSearch(''); }} />
                <ProductGrid products={shown} quantities={quantities} promos={promoMap} disabled={!canEdit || !draft.loaded || draft.sending} busyId={loadingId} onTap={(p) => void tap(p)} onHold={(p) => void hold(p)} />
                <TicketPanel
                    title="Ticket"
                    subtitle={`${tableLabel}${guests != null ? ` · ${guests} pers` : ''} · ${plural(productCount, 'producto', 'productos')}`}
                    drafts={draft.lines}
                    highlightKey={draft.highlightKey}
                    serverLines={serverLines}
                    queued={queuedLines}
                    now={now}
                    total={sentTotal}
                    pricing={pricing}
                    unsentTotal={draft.total}
                    highlightSeq={draft.highlightSeq}
                    sendCount={draft.sendCount}
                    sending={draft.sending}
                    error={draft.error}
                    canEdit={canEdit}
                    canDeliver={canDeliver}
                    busy={busy}
                    onQuantity={draft.setQuantity}
                    onDraftNote={draft.setNote}
                    onServerQuantity={serverQuantity}
                    onServerNote={serverNote}
                    onQueuedNote={queue?.setQueuedNote ? queuedNote : undefined}
                    onServerRemove={serverRemove}
                    onDeliver={deliver}
                    onSend={() => void draft.send()}
                    onOpenFull={() => setFull(true)}
                    actions={actions}
                    seats={seats}
                    seatTables={seatTables}
                />
            </div>
            {full && (
                <FullTicketScreen
                    title={tableLabel}
                    subtitle={guests != null ? `${guests} personas` : undefined}
                    total={sentTotal}
                    drafts={draft.lines}
                    serverLines={serverLines}
                    queued={queuedLines}
                    canEdit={canEdit}
                    canDeliver={canDeliver}
                    busy={busy}
                    sendCount={draft.sendCount}
                    sending={draft.sending}
                    error={draft.error ?? notice ?? printError}
                    status={printing ? 'Imprimiendo…' : printMessage}
                    actions={actions}
                    onDeliver={deliver}
                    onSend={() => void draft.send()}
                    onBack={() => setFull(false)}
                    onDraftNote={canEdit ? draft.setNote : undefined}
                    onServerNote={canEdit ? serverNote : undefined}
                    onQueuedNote={canEdit && queue?.setQueuedNote ? queuedNote : undefined}
                    seats={seats}
                    seatTables={seatTables}
                />
            )}
            {discountOpen && (
                <Suspense fallback={null}>
                    <DiscountSheet
                        api={api}
                        user={user}
                        orderId={orderId}
                        branchId={branchId ?? null}
                        order={order}
                        lines={serverLines}
                        promotions={promos}
                        onClose={() => setDiscountOpen(false)}
                        onApplied={discountApplied}
                    />
                </Suspense>
            )}
            {payment && (
                <Suspense fallback={<main className="pay" data-testid="payment-screen"><p className="muted pay-notice">Cargando cobro…</p></main>}>
                    <PaymentScreen api={api} user={user} orderId={orderId} plans={props.plans} loadCash={props.loadCash} onOpenCash={props.onOpenCash} ownerKey={ownerKey} initialMode={payment} onClose={paymentClosed} onFinished={paymentFinished} onSurvey={paymentSurvey} />
                </Suspense>
            )}
            {comandaOpen && <ComandaSheet onCancel={() => setComandaOpen(false)} onPrint={printComanda} />}
            {confirmBill && (
                <BillConfirm
                    onCancel={() => setConfirmBill(false)}
                    onConfirm={() => {
                        setConfirmBill(false);
                        runPrintBill();
                    }}
                />
            )}
            {sheet && <ModifierSheet product={sheet.product} groups={sheet.groups} onConfirm={confirmSheet} onClose={() => setSheet(null)} />}
        </main>
    );
}
