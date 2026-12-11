import { lazy, Suspense, useCallback, useEffect, useRef, useState } from 'react';
import { getApiErrorMessage } from '@web/utils/apiError';
import { hasUsableCashShift } from '@web/utils/paymentAccess';
import { moneyToCents } from '@web/utils/payment';
import { can, canSuperviseShifts, isCashier } from '../../../core/permissions';
import type { CashApi } from '../../../data/cashApi';
import type { LoginUser } from '../../../core/session';
import type { PaymentPlans } from '../../../data/paymentPlans';
import { isOnline } from '../../../data/useOnline';
import { dinerInvoicesOf, type Json, type OrderRef, type WaiterApi } from '../../../data/waiterApi';
import { money, normalizeServerLines, type ServerLine } from '../order/orderModel';
import { useSeatAccounts } from '../order/seats';
import { IconArrowLeft } from '../../../ui/Icon';
import { MixedPayment } from './MixedPayment';
import type { PrintableInvoiceSnapshot } from '@web/utils/invoicePrint';
import { PaymentDone, type DoneData } from './PaymentDone';
import { createPaymentFlow, LegError, matchPaidLegs, payerIdentity, webPlanOf, type WebPlan, type ChargeFn, type ChargeMeta, type FiscalCustomer, type FlowApi, type FlowState, type Method, type ModeCtx, type PaymentFlow } from './paymentFlow';
import { PaymentSummary } from './PaymentSummary';
import { SinglePayment } from './SinglePayment';
import { SplitPayment } from './SplitPayment';
import './payment.css';

// "Abrir turno" from the payment: the cash chunk loads only when a cashier without a shift taps it.
const OpenShiftFlow = lazy(() => import('../../cash/OpenShiftFlow'));

export type PaymentApi = FlowApi & Pick<WaiterApi, 'orderDetail' | 'paymentMethods' | 'cashShiftStatus' | 'settings' | 'splitEvenly' | 'splitByItems' | 'splitByAmount' | 'invoicePdf' | 'splitInvoices' | 'splitInvoicePdf' | 'getSplitPlan'> &
    Partial<Pick<WaiterApi, 'floorPlan' | 'resolvedSettings' | 'invoiceData'>>;
export type PaymentMode = 'single' | 'mixed' | 'split';

export interface PaymentScreenProps {
    api: PaymentApi;
    user: LoginUser;
    /** A server id: the order screen never opens payment for an order that exists only in the offline queue. */
    orderId: OrderRef;
    initialMode?: 'single' | 'split';
    /** Where the in-progress plan (mode, split, leg keys) is kept so leaving the screen never loses it. Optional: memory only without it. */
    plans?: PaymentPlans;
    ownerKey?: string | null;
    /** Back to the order (nothing is lost: confirmed legs stay on the server). */
    onClose: () => void;
    /** "Liberar mesa y volver": the server already freed the table on full payment; refresh the lists and leave. */
    onFinished: () => void;
    /** "Pedir opinión": hand the tablet to the customer. Absent: the button is not offered. */
    onSurvey?: (info: { orderId: number; waiterName: string }) => void;
    /** Loads the cash data layer. With it, a cashier without an open shift can open one here and come back to the payment. */
    loadCash?: () => Promise<CashApi>;
    /** Opens Caja, to close the shift that blocks cash. */
    onOpenCash?: (view?: 'openShifts') => void;
}

interface Loaded {
    order: Json;
    lines: ServerLine[];
    methods: Method[];
    shiftOk: boolean;
    /** Why a cashier who has a shift cannot take cash with it (null: no problem, or no shift at all). */
    shiftBlock: { kind: 'close' | 'branch' | 'unknown' | 'central'; text: string } | null;
    tipRate: number | null;
    remaining: number;
    /** The per-diner plan saved on the web, reduced to who still owes (null: none, unreadable or no longer fitting). */
    webPlan: WebPlan | null;
}

const MODES: { id: PaymentMode; label: string }[] = [
    { id: 'single', label: 'Un pago' },
    { id: 'mixed', label: 'Varios métodos' },
    { id: 'split', label: 'Dividir' },
];

const num = (v: unknown) => Number(v) || 0;
const round2 = (n: number) => Math.round(n * 100) / 100;
/** A cashier whose shift exists but cannot take cash here must hear why: opening another shift would only be refused (ALREADY_OPEN). */
function shiftBlockOf(status: Json | null, cashier: boolean, branchId: number | undefined): Loaded['shiftBlock'] {
    if (status === null) return { kind: 'unknown', text: 'No se pudo verificar tu turno de caja. Revisa la conexión e inténtalo de nuevo.' };
    if (status.hasActiveShift !== true) {
        if (cashier) return null; // no shift: "Abrir turno" is the right path
        // A waiter has no shift to open: cash needs the branch's central shift.
        const central = status.centralShift as Json | null | undefined;
        if (central && central.branchId === branchId && central.requiresClose === true) return { kind: 'central', text: `La caja abierta de ${String(central.userName)} es de otro día: pídele que la cierre y abra una nueva.` };
        return { kind: 'central', text: 'No hay caja abierta en esta sucursal: pide al cajero que abra turno.' };
    }
    if (status.requiresClose === true) return { kind: 'close', text: typeof status.message === 'string' && status.message ? status.message : 'Tienes un turno abierto de otro día: ciérralo para cobrar en efectivo.' };
    return { kind: 'branch', text: 'Tu turno abierto es de otra sucursal: ciérralo en Caja y abre uno en esta sucursal para cobrar en efectivo.' };
}
const NOT_SYNCED = 'El pedido aún se está sincronizando; cobrar requiere conexión.';

type Meta = Pick<ChargeMeta, 'allIds' | 'changeOf' | 'methodOf' | 'plan'> & { mode: PaymentMode; payable: number };

/** The cashier's payment screen (spec 7.3.1). Only the cashier (payments.process + invoices.issue) gets here. */
export default function PaymentScreen({ api, user, orderId, initialMode = 'single', plans, ownerKey = null, onClose, onFinished, onSurvey, loadCash, onOpenCash }: PaymentScreenProps) {
    const canSplit = can(user, 'bills.split');
    const [loaded, setLoaded] = useState<Loaded | null>(null);
    const [loadError, setLoadError] = useState<string | null>(null);
    /** Bumped by «Reintentar» on a failed load: the load runs again. */
    const [loadAttempt, setLoadAttempt] = useState(0);
    const [mode, setMode] = useState<PaymentMode>(initialMode === 'split' && !canSplit ? 'single' : initialMode);
    const [payable, setPayable] = useState(0);
    const [paid, setPaid] = useState<string[]>([]);
    const [pending, setPending] = useState<string[]>([]);
    const [attempted, setAttempted] = useState(false);
    const [resumed, setResumed] = useState<{ mode: PaymentMode; plan: unknown } | null>(null);
    const [epoch, setEpoch] = useState(0);
    const [frozen, setFrozen] = useState(false);
    const [customer, setCustomer] = useState<FiscalCustomer | null>(null);
    const [error, setError] = useState<string | null>(null);
    const [busy, setBusy] = useState(false);
    const [done, setDone] = useState<DoneData | null>(null);
    const [openingShift, setOpeningShift] = useState(false);
    const flowRef = useRef<PaymentFlow | null>(null);
    const busyRef = useRef(false);
    const alive = useRef(true);
    const metaRef = useRef<Meta | null>(null);
    const initialTip = useRef(0);
    const id = Number(orderId);

    const allowed = can(user, 'payments.process') && can(user, 'invoices.issue');

    /** Fresh order, payment methods, cash shift, tip setting and what is still owed. */
    const fetchAll = useCallback(async (): Promise<Loaded> => {
        const [order, methodRows, summary, settings, splitPlan] = await Promise.all([
            api.orderDetail(id),
            api.paymentMethods(),
            api.paymentSummary(id),
            api.settings().catch(() => null),
            // No plan, 403 or 404 keep the tablet's own split. Any other failure (network, timeout, 5xx) stops the load: charging
            // «Persona N» legs would silently turn the caja's per-diner invoices into one invoice for the order.
            canSplit ? api.getSplitPlan(id).catch((cause: unknown) => {
                const status = (cause as { response?: { status?: number } } | null)?.response?.status;
                if (status === 403 || status === 404) return null;
                throw cause;
            }) : null,
        ]);
        const methods = (methodRows as Json[]).filter((m) => m.active !== false).map((m) => ({ id: Number(m.id), name: String(m.name), type: String(m.type) }));
        const branchId = typeof order.branchId === 'number' ? order.branchId : (order.branch?.id ?? user.branchId);
        // The central shift is resolved for the order's branch, so the status is asked once the order is known.
        const shift = await api.cashShiftStatus(branchId).catch(() => null);
        const tipEnabled = settings?.tipEnabled === true || settings?.tipEnabled === 'true';
        const tipRate = tipEnabled ? num(settings?.tipRate) : null;
        const shiftOk = hasUsableCashShift(shift, branchId);
        return { order, lines: normalizeServerLines(order), methods, shiftOk, shiftBlock: shiftOk ? null : shiftBlockOf(shift, isCashier(user), branchId), tipRate, remaining: num((summary as Json).remaining), webPlan: webPlanOf(splitPlan, order.payments as Json[] | undefined, num((summary as Json).remaining)) };
    }, [api, id, user.branchId, canSplit]);

    /** Every key change goes to the store together with the mode screen's own state, before the request leaves. */
    const persist = useCallback(
        async (state: FlowState) => {
            const meta = metaRef.current;
            if (!plans || !ownerKey || !meta) return;
            await plans.save(ownerKey, { orderId: id, mode: meta.mode, payable: meta.payable, plan: meta.plan, allIds: meta.allIds, changeOf: meta.changeOf, methodOf: meta.methodOf, legs: state.legs, confirmed: state.confirmed });
        },
        [plans, ownerKey, id],
    );

    const receiptOf = (order: Json, outcome: { fiscalInvoice?: Json | null; fiscalInvoices?: Json[] | null; fiscalInvoiceError?: string | null } | null, meta: Pick<Meta, 'allIds' | 'changeOf' | 'methodOf'>): DoneData => ({
        tableLabel: order.table?.number ? `Mesa ${order.table.number}` : 'Mesa',
        invoiceNumber: outcome?.fiscalInvoice?.invoiceNumber ? String(outcome.fiscalInvoice.invoiceNumber) : order.invoiceNumber ? String(order.invoiceNumber) : null,
        invoiceError: outcome?.fiscalInvoiceError ?? null,
        dinerInvoices: dinerInvoicesOf(outcome?.fiscalInvoices),
        snapshot: (outcome?.fiscalInvoice as PrintableInvoiceSnapshot | null | undefined) ?? null,
        methods: [...new Set(meta.allIds.map((leg) => meta.methodOf[leg]).filter(Boolean))].join(' + '),
        change: meta.allIds.reduce((n, leg) => n + (meta.changeOf[leg] ?? 0), 0),
    });

    /**
     * An order settled per diner has no order invoice: when the answer did not bring the diner invoices (plan resumed, answer
     * lost) they are read from the server. Best effort: the payment is committed, so a failure only leaves them out.
     */
    const withDiners = async (receipt: DoneData, order: Json): Promise<DoneData> => {
        if (receipt.invoiceNumber || receipt.invoiceError || (receipt.dinerInvoices?.length ?? 0) > 0) return receipt;
        if (order.invoiceFiscalStatus !== 'SPLIT' || !can(user, 'invoices.view')) return receipt;
        try {
            return { ...receipt, dinerInvoices: dinerInvoicesOf(await api.splitInvoices(id)) };
        } catch {
            return receipt;
        }
    };

    useEffect(() => {
        alive.current = true;
        if (!allowed) return undefined;
        (async () => {
            const data = await fetchAll();
            const row = plans && ownerKey ? await plans.load(ownerKey, id) : null;
            if (!alive.current) return;
            const preinvoiced = !!(data.order.preInvoicedAt || data.order.invoiceNumber);
            const flow = createPaymentFlow({ api, orderId: id, ownerKey, preinvoiced, resume: row ? { legs: row.legs, confirmed: row.confirmed } : undefined, persist });
            flowRef.current = flow;
            initialTip.current = num(data.order.tipAmount);
            setFrozen(preinvoiced);
            setPayable(data.remaining);
            if (row) {
                metaRef.current = { mode: row.mode, payable: row.payable, plan: row.plan, allIds: row.allIds, changeOf: row.changeOf, methodOf: row.methodOf };
                // Legs sent before whose answer was lost: only payments that carry the leg's own key prove it was applied.
                // Everything else stays pending and replays with its key.
                await flow.markConfirmed(matchPaidLegs(row.legs, (data.order.payments as Json[]) ?? []));
                const settled = moneyToCents(data.remaining) === 0; // the server owes nothing: the order IS paid
                const planDone = row.allIds.every((leg) => flow.isConfirmed(leg));
                // A device plan whose pending legs charge someone who is not a diner of the caja's plan («Persona N») would turn
                // the per-diner invoices into one: it is discarded (as «Descartar plan» does) and the web plan is used instead.
                // Confirmed legs are on the server already and stay; a device plan that names the plan's diners resumes as today.
                const diners = new Set((data.webPlan?.names ?? []).map(payerIdentity));
                const conflict = !!data.webPlan && pendingOf(flow).some((leg) => !diners.has(payerIdentity(row.legs[leg]?.spec?.payerName)));
                if (!settled && !planDone && conflict) {
                    await plans!.clear(ownerKey!, id);
                    flowRef.current = createPaymentFlow({ api, orderId: id, ownerKey, preinvoiced, persist });
                    metaRef.current = null;
                    setMode('split');
                } else if (settled || planDone) {
                    await plans!.clear(ownerKey!, id);
                    if (settled) {
                        const receipt = await withDiners(receiptOf(data.order, null, row), data.order);
                        if (!alive.current) return;
                        setDone(receipt);
                    }
                    else {
                        // every leg of the plan is confirmed but the server still owes: that plan is over, start from what is left
                        flowRef.current = createPaymentFlow({ api, orderId: id, ownerKey, preinvoiced, persist });
                        metaRef.current = null;
                    }
                } else {
                    setMode(row.mode);
                    setPayable(row.payable);
                    setPaid(flow.confirmedIds());
                    setPending(pendingOf(flow));
                    setAttempted(true);
                    setResumed({ mode: row.mode, plan: row.plan });
                }
            } else if (data.webPlan && moneyToCents(data.remaining) > 0) {
                setMode('split'); // the caja already split this bill: the tablet charges each diner
            } else if (moneyToCents(data.remaining) === 0 && data.order.invoiceFiscalStatus === 'SPLIT') {
                // Reopened after it was settled per diner (no plan left on this device): show its diner invoices, not a C$ 0 form.
                const receipt = await withDiners(receiptOf(data.order, null, { allIds: [], changeOf: {}, methodOf: {} }), data.order);
                if (!alive.current) return;
                setDone(receipt);
            }
            setLoaded(data);
        })().catch((cause) => alive.current && setLoadError(getApiErrorMessage(cause)));
        return () => {
            alive.current = false;
        };
        // eslint-disable-next-line react-hooks/exhaustive-deps -- loads once per order
    }, [allowed, fetchAll, api, id, plans, ownerKey, loadAttempt]);

    // "Cuentas por silla" of the order's branch (as the web caja reads it). Not asked until the order is known.
    const seatBranch = !allowed || !loaded ? null : typeof loaded.order.branchId === 'number' ? loaded.order.branchId : user.branchId;
    const seatAccounts = useSeatAccounts(api.resolvedSettings, seatBranch);

    if (!allowed) return null; // defence in depth: the entry points already hide Cobrar

    const pendingOf = (flow: PaymentFlow) => Object.keys(flow.state().legs).filter((leg) => !flow.isConfirmed(leg));

    /** One server operation at a time: a double tap on Cobrar (or on the tip) never repeats it. */
    async function exclusive(action: () => Promise<void>): Promise<void> {
        if (busyRef.current) return;
        if (!isOnline()) {
            setError('Cobrar requiere conexión.');
            return;
        }
        busyRef.current = true;
        setBusy(true);
        setError(null);
        try {
            await action();
        } catch (cause) {
            if (!alive.current) return;
            if (cause instanceof Error && cause.name === 'OrderNotSyncedError') setError(NOT_SYNCED);
            else if (cause instanceof LegError) {
                const confirmed = flowRef.current?.confirmedIds().length ?? 0;
                const hint = confirmed > 0 ? ' Los tramos confirmados no se repetirán; toca Cobrar para reintentar solo los pendientes.' : ' Si el cobro llegó a registrarse, no se duplicará al reintentar.';
                setError(`${getApiErrorMessage(cause.cause)}${hint}`);
            } else setError(getApiErrorMessage(cause));
        } finally {
            busyRef.current = false;
            if (alive.current) setBusy(false);
        }
    }

    const refresh = async (force = false) => {
        const data = await fetchAll();
        if (!alive.current) return;
        setLoaded(data);
        if (force || (paid.length === 0 && !attempted)) setPayable(data.remaining);
    };

    const toggleTip = (data: Loaded) =>
        void exclusive(async () => {
            const flow = flowRef.current!;
            const base = data.lines.reduce((n, l) => n + l.subtotal, 0) - num(data.order.discount);
            const on = num(data.order.tipAmount) > 0;
            await flow.setTip(on ? 0 : round2((base * (data.tipRate ?? 0)) / 100));
            await refresh();
        });

    const charge: ChargeFn = (legs, meta) =>
        exclusive(async () => {
            const flow = flowRef.current!;
            const legIds = legs.map((l) => l.id);
            metaRef.current = { mode, payable, plan: meta.plan, allIds: meta.allIds, changeOf: meta.changeOf, methodOf: meta.methodOf };
            await flow.prepare({ customer });
            setFrozen(true);
            // A leg already sent once is replayed first, with its own key and body: if the server applied it, the answer is the
            // receipt, and the remaining balance is no longer the plan's total. The guard is only for legs never attempted.
            if (!flow.hasPending(legIds) && flow.confirmedIds().length === 0) {
                const remaining = await flow.remaining();
                if (moneyToCents(remaining) !== moneyToCents(meta.expected)) {
                    setPayable(remaining);
                    throw new Error(`El total cambió a ${money(remaining)}. Revisa los montos y vuelve a cobrar.`);
                }
            }
            setAttempted(true);
            let outcome;
            try {
                outcome = await flow.pay(legs);
            } finally {
                if (alive.current) {
                    setPaid(flow.confirmedIds());
                    const stillPending = pendingOf(flow);
                    setPending(stillPending);
                    // a definitive rejection leaves nothing behind: the plan can be edited again
                    if (flow.confirmedIds().length === 0 && stillPending.length === 0) setAttempted(false);
                }
            }
            if (alive.current && meta.allIds.every((leg) => flow.isConfirmed(leg))) {
                if (plans && ownerKey) await plans.clear(ownerKey, id);
                // The order read before paying is stale: when this answer brought no invoice (the last leg was confirmed on an
                // earlier attempt), read it again so an order invoice or a per-diner settlement still shows.
                const noInvoice = !outcome?.fiscalInvoice && !outcome?.fiscalInvoiceError && !(outcome?.fiscalInvoices?.length);
                const order = noInvoice ? await fetchAll().then((d) => d.order, () => loaded!.order) : loaded!.order;
                const receipt = await withDiners(receiptOf(order, outcome, meta), order);
                if (alive.current) setDone(receipt);
            }
        });

    /** Starts over from what the server says is left; the keys of the discarded plan are dropped. */
    const discard = () =>
        void exclusive(async () => {
            if (plans && ownerKey) await plans.clear(ownerKey, id);
            const old = flowRef.current;
            flowRef.current = createPaymentFlow({ api, orderId: id, ownerKey, preinvoiced: old?.isPrepared() ?? false, persist });
            metaRef.current = null;
            setPaid([]);
            setPending([]);
            setAttempted(false);
            setResumed(null);
            setEpoch((n) => n + 1);
            await refresh(true);
        });

    /** Leaving before any leg was attempted gives the tip back as it was (the toggle wrote it to the order). */
    const leave = async () => {
        const flow = flowRef.current;
        if (flow && loaded && !busyRef.current && !attempted && !flow.isPrepared() && num(loaded.order.tipAmount) !== initialTip.current && isOnline()) {
            busyRef.current = true;
            setBusy(true);
            try {
                await flow.setTip(initialTip.current);
            } catch {
                /* the tip stays; the ticket shows it */
            } finally {
                busyRef.current = false;
            }
        }
        onClose();
    };

    if (loadError) {
        return (
            <main className="pay" data-testid="payment-screen">
                <header className="pay-bar-top">
                    <button type="button" className="pay-back" aria-label="Volver" onClick={onClose}>
                        <IconArrowLeft size={22} stroke={1.5} aria-hidden />
                    </button>
                    <strong>Cobrar</strong>
                </header>
                <p className="error pay-notice" role="alert">
                    {loadError}{' '}
                    <button
                        type="button"
                        className="btn"
                        onClick={() => {
                            setLoadError(null);
                            setLoadAttempt((n) => n + 1);
                        }}
                    >
                        Reintentar
                    </button>
                </p>
            </main>
        );
    }
    if (!loaded) {
        return (
            <main className="pay" data-testid="payment-screen">
                <p className="muted pay-notice">Cargando cobro…</p>
            </main>
        );
    }
    if (done) {
        // The PDF route needs invoices.view (server invoice.routes); without it, or without a fiscal invoice, there is nothing to share.
        // The factura this payment issued prints from the payment answer itself (no `invoices.view` needed): whoever charged
        // can always print it. The PDF, and a reload of a factura not in the answer, still need `invoices.view`.
        const mayView = can(user, 'invoices.view');
        const snapshot = done.snapshot;
        const loadSnapshot = snapshot ? () => Promise.resolve(snapshot) : mayView && api.invoiceData ? () => api.invoiceData!(id) : undefined;
        const invoice = done.invoiceNumber && !done.invoiceError && (mayView || loadSnapshot) ? { load: mayView ? () => api.invoicePdf(id) : undefined, fileName: `factura-${done.invoiceNumber}.pdf`, loadSnapshot } : undefined;
        // Diner invoices (order settled per diner): one PDF each, same permission.
        const dinerInvoice = !done.invoiceNumber && !done.invoiceError && (done.dinerInvoices?.length ?? 0) > 0 && can(user, 'invoices.view') ? { load: (splitInvoiceId: number) => api.splitInvoicePdf(splitInvoiceId) } : undefined;
        return <PaymentDone data={done} onFinish={onFinished} onSurvey={onSurvey ? () => onSurvey({ orderId: id, waiterName: typeof loaded.order.user?.name === 'string' ? loaded.order.user.name : '' }) : undefined} invoice={invoice} dinerInvoice={dinerInvoice} />;
    }

    const { order, lines, methods, shiftOk, shiftBlock, tipRate } = loaded;
    const subtotal = lines.reduce((n, l) => n + l.subtotal, 0);
    const tableLabel = order.table?.number ? `Mesa ${order.table.number}` : 'Mesa';
    const orderTableId = typeof order.tableId === 'number' ? order.tableId : typeof order.table?.id === 'number' ? order.table.id : null;
    const tableNumbers = async () => {
        const branch = typeof order.branchId === 'number' ? order.branchId : user.branchId;
        if (!api.floorPlan || branch == null) return new Map<number, string>();
        const tables = ((await api.floorPlan(branch)).data?.tables ?? []) as Json[];
        // a table without a number is left out: the split names it "Otra mesa", never by its database id
        return new Map(tables.filter((t) => typeof t?.id === 'number' && t.number != null && String(t.number).trim() !== '').map((t) => [t.id as number, String(t.number)]));
    };
    const ctx: ModeCtx = { tableId: orderTableId, tableNumbers, seatAccounts, webPlan: loaded.webPlan, methods, shiftOk, payable, charge, busy, locked: attempted, restored: resumed?.mode === mode ? resumed.plan : null, paid, pending, orderId: id, api, lines, onError: setError, onOpenShift: loadCash && isCashier(user) && !shiftBlock ? () => setOpeningShift(true) : undefined,
        shiftIssue: shiftBlock && (isCashier(user) || shiftBlock.kind === 'central' || shiftBlock.kind === 'unknown') ? (shiftBlock.kind === 'unknown' ? { text: shiftBlock.text, actionLabel: 'Reintentar', onAction: () => void refresh().catch(() => undefined) } : { text: shiftBlock.text, ...(onOpenCash && shiftBlock.kind !== 'central' ? { actionLabel: 'Ir a Caja', onAction: onOpenCash } : {}) }) : null,
    };
    const customerName = customer?.customerName || (typeof order.customerName === 'string' && order.customerName ? order.customerName : 'Consumidor final');
    const locked = attempted || busy;

    // The shift flow is an overlay: the payment stays mounted underneath, so the method the cashier picked survives.
    const openShiftOverlay =
        openingShift && loadCash ? (
            <Suspense fallback={<main className="cash"><p className="muted cash-notice">Cargando caja…</p></main>}>
                <OpenShiftFlow
                    loadCash={loadCash}
                    currentUserId={user.id}
                    onSupervise={onOpenCash && canSuperviseShifts(user) ? () => onOpenCash('openShifts') : undefined}
                    onBack={() => setOpeningShift(false)}
                    onOpened={() => {
                        setOpeningShift(false);
                        void refresh().catch(() => undefined); // the shift is open now: cash unlocks
                    }}
                />
            </Suspense>
        ) : null;

    return (
        <>
        <main className="pay" data-testid="payment-screen" data-mode={mode}>
            <header className="pay-bar-top" data-fixed={48}>
                <button type="button" className="pay-back" aria-label="Volver" disabled={busy} onClick={() => void leave()}>
                    <IconArrowLeft size={22} stroke={1.5} aria-hidden />
                </button>
                <strong className="pay-title">{`Cobrar · ${tableLabel}`}</strong>
                <div className="seg pay-modes" role="group" aria-label="Modo de cobro">
                    {MODES.filter((m) => m.id !== 'split' || canSplit).map((m) => (
                        <button key={m.id} type="button" className="seg-item" aria-pressed={mode === m.id} disabled={locked && mode !== m.id} onClick={() => setMode(m.id)}>
                            {m.label}
                        </button>
                    ))}
                </div>
            </header>
            {resumed && (
                <p className="muted pay-notice pay-resumed" role="status">
                    Cobro en curso retomado.{' '}
                    <button type="button" className="btn" disabled={busy} onClick={discard}>
                        Descartar plan
                    </button>
                </p>
            )}
            {error && (
                <p className="error pay-notice" role="alert">
                    {error}
                </p>
            )}
            <div className="pay-body" data-mode={mode}>
                <PaymentSummary
                    lines={lines}
                    subtotal={subtotal}
                    discount={num(order.discount)}
                    tax={num(order.tax)}
                    tip={num(order.tipAmount)}
                    total={payable}
                    customerName={customerName}
                    frozen={frozen}
                    tipRate={tipRate}
                    tipOn={num(order.tipAmount) > 0}
                    busy={busy}
                    onToggleTip={() => toggleTip(loaded)}
                    onCustomer={setCustomer}
                />
                {mode === 'single' && <SinglePayment key={`single-${epoch}`} ctx={ctx} />}
                {mode === 'mixed' && <MixedPayment key={`mixed-${epoch}`} ctx={ctx} />}
                {mode === 'split' && <SplitPayment key={`split-${epoch}`} ctx={ctx} />}
            </div>
        </main>
        {openShiftOverlay}
        </>
    );
}
