import {
    type CSSProperties,
    useCallback,
    useEffect,
    useMemo,
    useRef,
    useState,
} from 'react';
import {
    Banknote,
    CreditCard,
    Layers3,
    Plus,
    Smartphone,
    Trash2,
    Users,
} from 'lucide-react';
import { paymentsAPI, splitBillAPI } from '../services/api';
import type { Order, PaymentMethodType, SplitPlanInput } from '../types';
import { invoiceTicket } from '../printing/escpos/templates';
import { printWithFallback, salonPrinterReady } from '../printing/salonPrint';
import { isCashPaymentMethodType } from '../utils/paymentAccess';
import { newIdempotencyKey } from '../utils/idempotency';
import {
    centsToMoney,
    canUsePaymentMethodInMixed,
    calculateAutomaticPaymentRemainder,
    formatMoneyAmount,
    formatMoneyInput,
    hasUniqueNormalizedPayerNames,
    moneyToCents,
    normalizePayerName,
    parseMoneyInput,
    splitTotalEvenly,
    summarizePaymentAllocation,
} from '../utils/payment';
import { AppSelect, Button, Field, FullScreenModal, IconButton, Input, SegmentedControl, Spinner } from '@/ui';
import {
    renderInvoiceHtml,
    renderInvoiceLoadingHtml,
    renderInvoicesHtml,
    type PrintableInvoiceSnapshot,
} from '../utils/invoicePrint';
import InvoiceDetailsPanel from './payment/InvoiceDetailsPanel';
import {
    EMPTY_INVOICE_DETAILS,
    buildSplitPlanPayers,
    countOwnedUnits,
    draftFromOrder,
    draftFromPlanPayer,
    invoiceDetailsError,
    ownersFromPlan,
    pendingCentsByPayer,
    releaseUnit,
    takeUnit,
    toInvoiceOptions,
    unitsForPayer,
    type ActivePaymentRow,
    type InvoiceDetailsDraft,
    type InvoiceOptionsPayload,
} from './payment/invoiceDetails';
import { buildSeatSplitPlan } from '../utils/seatAccounts';
import './PaymentModal.css';
import './payment/payment-invoice-split.css';

type PaymentMode = 'single' | 'mixed' | 'split';
type SplitStrategy = 'evenly' | 'by-items' | 'by-amount';
type MethodOption = { value: number; label: string };

interface PaymentMethodRow {
    id: number;
    name: string;
    type: PaymentMethodType;
}

interface PaymentLeg {
    id: string;
    paymentMethodId: number | null;
    amount: string;
    reference: string;
    received: string;
}

interface SplitLeg extends PaymentLeg {
    payerName: string;
}

interface ApiEnvelope {
    _offline?: boolean;
    fiscalInvoice?: PrintableInvoiceSnapshot | null;
    /** Facturas de comensal (cuenta dividida); en ese caso fiscalInvoice llega null. */
    fiscalInvoices?: PrintableInvoiceSnapshot[];
    fiscalInvoiceError?: string | null;
}

interface PaymentCompletion {
    status: 'confirmed' | 'queued';
    fiscalInvoice?: PrintableInvoiceSnapshot | null;
    fiscalInvoices?: PrintableInvoiceSnapshot[];
    fiscalInvoiceError?: string | null;
}

interface PaymentModalProps {
    isOpen: boolean;
    onClose: () => void;
    orderTotal: number;
    orderId: number | null;
    order?: Order | null;
    onPaymentSuccess: (data?: {
        offlineQueued?: boolean;
        fiscalInvoice?: PrintableInvoiceSnapshot | null;
        fiscalInvoices?: PrintableInvoiceSnapshot[];
        fiscalInvoiceError?: string | null;
        invoicePrinted?: boolean;
    }) => void;
    currencySymbol?: string;
    hasUsableCashShift?: boolean;
    /** Why cash is unavailable for a waiter without own shift; replaces the generic cashier notices. */
    cashShiftNotice?: string | null;
    initialMode?: 'single' | 'split';
    /** Cuentas por silla: ofrece "Cada silla paga lo suyo" con la división por productos ya llenada. */
    seatMode?: boolean;
    currentTableId?: number | null;
    tableNumberById?: Map<number, string>;
}

function apiErrorMessage(error: unknown, fallback: string): string {
    if (typeof error === 'object' && error !== null && 'response' in error) {
        const message = (error as { response?: { data?: { message?: string } } }).response?.data?.message;
        if (message) return message;
    }
    return error instanceof Error && error.message ? error.message : fallback;
}

function createLeg(methodId: number | null, amount = 0): PaymentLeg {
    const formatted = formatMoneyInput(amount.toFixed(2));
    return {
        id: newIdempotencyKey(),
        paymentMethodId: methodId,
        amount: formatted,
        reference: '',
        received: formatted,
    };
}

function methodIcon(type?: PaymentMethodType) {
    if (type === 'CASH') return Banknote;
    if (type === 'CARD') return CreditCard;
    return Smartphone;
}

/** Facturas ya enviadas a la impresora de salón en esta sesión: cada factura se imprime sola una vez. */
const autoPrintedInvoices = new Set<string>();

function reserveInvoiceWindow(orderId: number): Window | null {
    // Con impresora de salón no se abre ventana: la factura va por Web Serial.
    if (salonPrinterReady()) return null;
    const invoiceWindow = window.open('', '_blank');
    if (!invoiceWindow) return null;
    try {
        invoiceWindow.document.write(renderInvoiceLoadingHtml(orderId));
        invoiceWindow.document.close();
        return invoiceWindow;
    } catch {
        invoiceWindow.close();
        return null;
    }
}

function concatBytes(parts: Uint8Array[]): Uint8Array {
    const out = new Uint8Array(parts.reduce((n, part) => n + part.length, 0));
    let offset = 0;
    for (const part of parts) {
        out.set(part, offset);
        offset += part.length;
    }
    return out;
}

function completionInvoices(completion: PaymentCompletion): PrintableInvoiceSnapshot[] {
    if (completion.fiscalInvoices && completion.fiscalInvoices.length > 0) return completion.fiscalInvoices;
    return completion.fiscalInvoice ? [completion.fiscalInvoice] : [];
}

/**
 * Las páginas sólo leen `fiscalInvoice.invoiceNumber` para el aviso. En cuenta dividida
 * fiscalInvoice llega null: se expone la primera de comensal con todos los números unidos.
 */
function completionHeadlineInvoice(completion: PaymentCompletion | null): PrintableInvoiceSnapshot | null | undefined {
    if (!completion || completion.fiscalInvoice) return completion?.fiscalInvoice;
    const invoices = completion.fiscalInvoices ?? [];
    if (invoices.length === 0) return completion.fiscalInvoice;
    return { ...invoices[0], invoiceNumber: invoices.map((invoice) => invoice.invoiceNumber).join(', ') };
}

function presentFiscalInvoice(
    invoiceWindow: Window | null,
    completion: PaymentCompletion,
): boolean {
    const invoices = completionInvoices(completion);
    if (invoices.length > 0 && !invoiceWindow && salonPrinterReady()) {
        // El cobro ya está hecho: no se espera ni se bloquea; un fallo deja un aviso con Reintentar / Usar método anterior.
        // Cuenta dividida: todas las facturas de comensal van en UN solo trabajo (un ticket cortado por factura),
        // igual que la única ventana del método anterior; así un fallo deja un solo aviso que las cubre todas.
        const pending = invoices.filter((invoice) => !autoPrintedInvoices.has(String(invoice.invoiceNumber)));
        if (pending.length > 0) {
            pending.forEach((invoice) => autoPrintedInvoices.add(String(invoice.invoiceNumber)));
            void printWithFallback({
                label: pending.length > 1 ? 'las facturas' : 'la factura',
                build: (cfg) => concatBytes(pending.map((invoice) => invoiceTicket(invoice, 'factura', cfg))),
                legacyHtml: () => (pending.length > 1 ? renderInvoicesHtml(pending) : renderInvoiceHtml(pending[0])),
            });
        }
        return true;
    }
    if (invoices.length === 0 || !invoiceWindow || invoiceWindow.closed) {
        if (invoiceWindow && !invoiceWindow.closed) invoiceWindow.close();
        return false;
    }
    try {
        invoiceWindow.document.open();
        // Todas las facturas de comensal van en la MISMA ventana pre-abierta (sin N popups).
        invoiceWindow.document.write(completion.fiscalInvoices && completion.fiscalInvoices.length > 0
            ? renderInvoicesHtml(invoices)
            : renderInvoiceHtml(completion.fiscalInvoice));
        invoiceWindow.document.close();
        invoiceWindow.focus();
        window.setTimeout(() => {
            if (!invoiceWindow.closed) invoiceWindow.print();
        }, 250);
        return true;
    } catch {
        if (!invoiceWindow.closed) invoiceWindow.close();
        return false;
    }
}

export default function PaymentModal({
    isOpen,
    onClose,
    orderTotal,
    orderId,
    order,
    onPaymentSuccess,
    currencySymbol = '$',
    hasUsableCashShift = true,
    cashShiftNotice = null,
    initialMode = 'single',
    seatMode = false,
    currentTableId = null,
    tableNumberById,
}: PaymentModalProps) {
    const scrollAreaRef = useRef<HTMLDivElement>(null);
    const [mode, setMode] = useState<PaymentMode>(initialMode);
    const [methods, setMethods] = useState<PaymentMethodRow[]>([]);
    const [methodsLoading, setMethodsLoading] = useState(false);
    const [methodsError, setMethodsError] = useState('');
    const [balance, setBalance] = useState(orderTotal);
    const [balanceLoading, setBalanceLoading] = useState(false);
    const [balanceError, setBalanceError] = useState('');
    const [loading, setLoading] = useState(false);
    const [error, setError] = useState('');
    const [notice, setNotice] = useState('');
    const [queuedPayment, setQueuedPayment] = useState(false);

    const [singleMethodId, setSingleMethodId] = useState<number | null>(null);
    const [singleReference, setSingleReference] = useState('');
    const [singleReceived, setSingleReceived] = useState(formatMoneyInput(orderTotal.toFixed(2)));
    const singleKeyRef = useRef(newIdempotencyKey());

    const [mixedLegs, setMixedLegs] = useState<PaymentLeg[]>([]);
    const [mixedSucceeded, setMixedSucceeded] = useState<string[]>([]);
    const [mixedAttempted, setMixedAttempted] = useState(false);
    const mixedKeysRef = useRef<Record<string, string>>({});

    const [splitStrategy, setSplitStrategy] = useState<SplitStrategy>('by-items');
    const [splitLegs, setSplitLegs] = useState<SplitLeg[]>([]);
    const [itemUnitOwners, setItemUnitOwners] = useState<Record<number, Array<number | null>>>({});
    const [splitSucceeded, setSplitSucceeded] = useState<string[]>([]);
    const [splitAttempted, setSplitAttempted] = useState(false);
    const [previewLoading, setPreviewLoading] = useState(false);
    const splitKeysRef = useRef<Record<string, string>>({});
    // Datos de factura: uno para la orden (único/mixto) y uno por comensal (por leg.id, fuera de SplitLeg
    // para que buildSplitLegs/rebuildSplitPreview no los pisen).
    const [orderInvoiceDetails, setOrderInvoiceDetails] = useState<InvoiceDetailsDraft>(EMPTY_INVOICE_DETAILS);
    const [splitInvoiceDetails, setSplitInvoiceDetails] = useState<Record<string, InvoiceDetailsDraft>>({});
    const previewSequenceRef = useRef(0);
    const lastItemPreviewSignatureRef = useRef('');
    // Cobro dividido sobre una orden que ya tiene pagos:
    // - storedPlan: plan guardado cuyos pagos coinciden → se retoma (los comensales ya cobrados no se repiten).
    // - singleInvoiceSplit: hay pagos que no son de un plan → se puede dividir el saldo, pero con UNA factura.
    const [storedPlan, setStoredPlan] = useState<{ plan: SplitPlanInput; pendingCents: number[] } | null>(null);
    const [singleInvoiceSplit, setSingleInvoiceSplit] = useState(false);
    const [settledLegIds, setSettledLegIds] = useState<string[]>([]);
    const [resumeEditable, setResumeEditable] = useState(false);
    // Candado síncrono: `loading` no evita que un doble clic abra dos ventanas de factura.
    const submittingRef = useRef(false);
    const resumeAppliedRef = useRef(false);

    const close = useCallback(() => {
        if (!loading) onClose();
    }, [loading, onClose]);

    const methodById = useMemo(
        () => new Map(methods.map((method) => [method.id, method])),
        [methods],
    );
    const methodOptions = useMemo<MethodOption[]>(
        () => methods.map((method) => ({ value: method.id, label: method.name })),
        [methods],
    );
    const usableMethodOptions = useMemo(
        () => methodOptions.filter((option) => {
            const method = methodById.get(option.value);
            return hasUsableCashShift || !isCashPaymentMethodType(method?.type);
        }),
        [hasUsableCashShift, methodById, methodOptions],
    );
    const mixedMethodOptions = useMemo(
        () => usableMethodOptions.filter((option) => {
            const type = methodById.get(option.value)?.type;
            return canUsePaymentMethodInMixed(type, hasUsableCashShift);
        }),
        [hasUsableCashShift, methodById, usableMethodOptions],
    );

    const orderItems = useMemo(() => order?.items || [], [order]);
    const orderRef = useRef(order);
    orderRef.current = order;
    const totalCents = moneyToCents(balance);

    const isCash = useCallback(
        (methodId: number | null) => Boolean(methodId && isCashPaymentMethodType(methodById.get(methodId)?.type)),
        [methodById],
    );

    const formatField = (value: string) => formatMoneyInput(value || '0');
    const parseField = (value: string) => parseMoneyInput(value);
    const displayMoney = (value: number) => formatMoneyAmount(value, currencySymbol);

    useEffect(() => {
        if (!isOpen) return;
        let cancelled = false;
        setMethods([]);
        setSingleMethodId(null);
        setMethodsLoading(true);
        setMethodsError('');
        paymentsAPI.getPaymentMethods()
            .then((response) => {
                if (cancelled) return;
                const rows = (response.data?.data || []) as Array<PaymentMethodRow & { active?: boolean }>;
                const active = rows.filter((row) => row.active !== false);
                setMethods(active);
                if (active.length === 0) setMethodsError('No hay métodos de pago activos configurados.');
            })
            .catch((requestError: unknown) => {
                if (!cancelled) {
                    setMethods([]);
                    setSingleMethodId(null);
                    setMethodsError(apiErrorMessage(requestError, 'No se pudieron cargar los métodos de pago.'));
                }
            })
            .finally(() => {
                if (!cancelled) setMethodsLoading(false);
            });
        return () => { cancelled = true; };
    }, [isOpen]);

    useEffect(() => {
        if (!isOpen) return;
        setMode(initialMode);
        setBalance(orderTotal);
        setBalanceError('');
        setError('');
        setNotice('');
        setQueuedPayment(false);
        setSingleReference('');
        setSingleReceived(formatMoneyInput(orderTotal.toFixed(2)));
        setMixedLegs([]);
        setMixedSucceeded([]);
        setMixedAttempted(false);
        setSplitStrategy('by-items');
        setSplitLegs([]);
        setItemUnitOwners({});
        setSplitSucceeded([]);
        setSplitAttempted(false);
        setPreviewLoading(false);
        // El panel parte del cliente fiscal ya capturado en la orden (POS), para editarlo y no pisarlo a medias.
        setOrderInvoiceDetails(draftFromOrder(orderRef.current));
        setSplitInvoiceDetails({});
        setStoredPlan(null);
        setSingleInvoiceSplit(false);
        setSettledLegIds([]);
        setResumeEditable(false);
        resumeAppliedRef.current = false;
        singleKeyRef.current = newIdempotencyKey();
        mixedKeysRef.current = {};
        splitKeysRef.current = {};
        lastItemPreviewSignatureRef.current = '';
    }, [initialMode, isOpen, orderTotal]);

    useEffect(() => {
        if (!isOpen || !orderId) return;
        let cancelled = false;
        setBalanceLoading(true);
        paymentsAPI.getSummary(orderId)
            .then((response) => {
                if (cancelled) return;
                const remaining = Number(response.data?.data?.remaining);
                if (!Number.isFinite(remaining) || remaining < 0) throw new Error('Saldo pendiente inválido.');
                const normalized = centsToMoney(moneyToCents(remaining));
                setBalance(normalized);
                setSingleReceived(formatMoneyInput(normalized.toFixed(2)));
                if (normalized <= 0) setBalanceError('La orden ya no tiene saldo pendiente.');
                const payments = (Array.isArray(response.data?.data?.payments) ? response.data.data.payments : []) as ActivePaymentRow[];
                if (payments.length === 0 || normalized <= 0) return;
                // Con pagos previos sólo se factura por comensal si son los de un plan guardado.
                return splitBillAPI.getPlan(orderId)
                    .then((planResponse) => planResponse.data?.data as SplitPlanInput | null)
                    .catch(() => null)
                    .then((plan) => {
                        if (cancelled) return;
                        const pendingCents = plan && Array.isArray(plan.payers) ? pendingCentsByPayer(plan.payers, payments) : null;
                        if (plan && pendingCents) setStoredPlan({ plan, pendingCents });
                        else setSingleInvoiceSplit(true);
                    });
            })
            .catch((requestError: unknown) => {
                if (!cancelled) setBalanceError(apiErrorMessage(requestError, 'No se pudo validar el saldo pendiente.'));
            })
            .finally(() => {
                if (!cancelled) setBalanceLoading(false);
            });
        return () => { cancelled = true; };
    }, [isOpen, orderId]);

    useEffect(() => {
        if (!isOpen || methods.length === 0) return;
        const firstUsable = usableMethodOptions[0]?.value ?? null;
        setSingleMethodId((current) => current && usableMethodOptions.some((option) => option.value === current)
            ? current
            : firstUsable);
    }, [isOpen, methods.length, usableMethodOptions]);

    // Retoma un cobro dividido a medias: mismos comensales, montos, unidades y datos de factura del plan
    // guardado; los que ya pagaron quedan confirmados y sólo se cobra a los pendientes.
    useEffect(() => {
        if (!isOpen || !storedPlan || usableMethodOptions.length === 0 || resumeAppliedRef.current) return;
        resumeAppliedRef.current = true;
        // Invalida una vista previa en curso (p. ej. la propuesta por sillas) para que no pise el plan retomado.
        previewSequenceRef.current += 1;
        const { plan, pendingCents } = storedPlan;
        const defaultMethodId = usableMethodOptions[0]?.value ?? null;
        const legs: SplitLeg[] = plan.payers.map((payer, index) => ({
            ...createLeg(defaultMethodId, centsToMoney(pendingCents[index] > 0 ? pendingCents[index] : moneyToCents(payer.amount))),
            payerName: payer.payerName,
        }));
        const settled = legs.filter((_, index) => pendingCents[index] === 0).map((leg) => leg.id);
        setMode('split');
        setSplitStrategy(plan.strategy);
        setSplitLegs(legs);
        setItemUnitOwners(plan.strategy === 'by-items' ? ownersFromPlan(orderItems, plan.payers) : {});
        setSplitInvoiceDetails(Object.fromEntries(legs.map((leg, index) => [leg.id, draftFromPlanPayer(plan.payers[index])])));
        setSettledLegIds(settled);
        setSplitSucceeded(settled);
        setSplitAttempted(true);
        setResumeEditable(true);
        setNotice(`Se retomó la división guardada: ${settled.length} de ${legs.length} comensales ya pagaron. Cobra sólo a los pendientes.`);
    }, [isOpen, orderItems, storedPlan, usableMethodOptions]);

    const buildMixedLegs = useCallback((count = 2) => {
        const selected = mixedMethodOptions.slice(0, count);
        const amounts = splitTotalEvenly(balance, count);
        return selected.map((option, index) => createLeg(option.value, amounts[index]));
    }, [balance, mixedMethodOptions]);

    const rebalanceMixedLegs = useCallback((legs: PaymentLeg[]) => {
        if (legs.length < 2) return legs;
        const lastIndex = legs.length - 1;
        const last = legs[lastIndex];
        const previousAmount = parseMoneyInput(last.amount);
        const previousReceived = parseMoneyInput(last.received);
        const remainder = calculateAutomaticPaymentRemainder(
            balance,
            legs.slice(0, lastIndex).map((leg) => parseMoneyInput(leg.amount)),
        ).amount;
        const formatted = formatMoneyInput(remainder.toFixed(2));
        const preserveTendered = isCash(last.paymentMethodId)
            && previousReceived !== null
            && previousAmount !== null
            && moneyToCents(previousReceived) !== moneyToCents(previousAmount);
        return legs.map((leg, index) => index === lastIndex
            ? {
                ...leg,
                amount: formatted,
                received: preserveTendered ? leg.received : formatted,
            }
            : leg);
    }, [balance, isCash]);

    // Un plan guardado se retoma tal cual: la propuesta por sillas solo aplica cuando no hay uno.
    const seatPlan = useMemo(() => (seatMode && currentTableId && !storedPlan
        ? buildSeatSplitPlan(
            orderItems.map((item) => ({ id: item.id, quantity: Number(item.quantity), seat: item.seat, originTableId: item.originTableId })),
            currentTableId,
            tableNumberById ?? new Map(),
        )
        : null), [currentTableId, orderItems, seatMode, storedPlan, tableNumberById]);
    const sharedLineIds = useMemo(() => new Set(seatPlan?.sharedLineIds ?? []), [seatPlan]);

    const buildSplitLegs = useCallback((count: number, previous: SplitLeg[] = []) => {
        const amounts = splitTotalEvenly(balance, count);
        const defaultMethodId = usableMethodOptions[0]?.value ?? null;
        return Array.from({ length: count }, (_, index) => {
            const existing = previous[index];
            const amount = amounts[index] ?? 0;
            return {
                ...createLeg(existing?.paymentMethodId ?? defaultMethodId, amount),
                id: existing?.id ?? newIdempotencyKey(),
                payerName: existing?.payerName ?? `Comensal ${index + 1}`,
                reference: existing?.reference ?? '',
                received: existing?.received && parseMoneyInput(existing.received) !== parseMoneyInput(existing.amount)
                    ? existing.received
                    : formatMoneyInput(amount.toFixed(2)),
            };
        });
    }, [balance, usableMethodOptions]);

    useEffect(() => {
        if (mode !== 'mixed') return;
        setMixedLegs((current) => current.length >= 2 ? rebalanceMixedLegs(current) : current);
    }, [mode, rebalanceMixedLegs]);

    useEffect(() => {
        if (mode === 'mixed' && mixedLegs.length === 0 && mixedMethodOptions.length >= 2) {
            setMixedLegs(buildMixedLegs(2));
        }
        // Con un plan guardado por retomar, los comensales salen del plan (efecto de arriba), no de cero.
        if (mode === 'split' && splitLegs.length === 0 && usableMethodOptions.length > 0 && !storedPlan) {
            setSplitLegs(buildSplitLegs(2));
            if (splitStrategy === 'by-items') {
                lastItemPreviewSignatureRef.current = '';
                setItemUnitOwners(Object.fromEntries(
                    orderItems.map((item) => [item.id, Array<number | null>(item.quantity).fill(null)]),
                ));
            }
        }
    }, [buildMixedLegs, buildSplitLegs, mixedLegs.length, mixedMethodOptions.length, mode, orderItems, splitLegs.length, splitStrategy, storedPlan, usableMethodOptions.length]);

    const singleMethod = singleMethodId ? methodById.get(singleMethodId) : undefined;
    const singleIsCash = isCash(singleMethodId);
    const singleTendered = parseField(singleReceived);
    const singleChange = singleIsCash && singleTendered !== null
        ? Math.max(0, singleTendered - balance)
        : 0;

    const mixedAmounts = mixedLegs.map((leg) => parseField(leg.amount));
    const mixedAllocation = summarizePaymentAllocation(balance, mixedAmounts);
    const mixedLeadingRemainder = calculateAutomaticPaymentRemainder(
        balance,
        mixedAmounts.slice(0, -1),
    );
    const mixedMethodIds = mixedLegs.map((leg) => leg.paymentMethodId).filter((id): id is number => id !== null);
    const mixedMethodsUnique = new Set(mixedMethodIds).size === mixedMethodIds.length;
    const mixedCashValid = mixedLegs.every((leg) => {
        if (!isCash(leg.paymentMethodId)) return true;
        const amount = parseField(leg.amount);
        const received = parseField(leg.received);
        return hasUsableCashShift && amount !== null && received !== null && moneyToCents(received) >= moneyToCents(amount);
    });
    const mixedValid = mixedLegs.length >= 2
        && mixedLegs.length <= 3
        && mixedLegs.every((leg) => leg.paymentMethodId !== null && (parseField(leg.amount) ?? 0) > 0)
        && mixedMethodsUnique
        && mixedCashValid
        && mixedAllocation.exact;

    const splitPayerNamesUnique = useMemo(
        () => hasUniqueNormalizedPayerNames(splitLegs.map((leg) => leg.payerName)),
        [splitLegs],
    );

    const initializeEmptyAssignments = useCallback(() => {
        lastItemPreviewSignatureRef.current = '';
        setItemUnitOwners(Object.fromEntries(
            orderItems.map((item) => [item.id, Array<number | null>(item.quantity).fill(null)]),
        ));
    }, [orderItems]);

    const unitAssignmentsComplete = useMemo(() => (
        orderItems.length > 0
        && orderItems.every((item) => {
            const owners = itemUnitOwners[item.id] || [];
            return owners.length === item.quantity
                && owners.every((owner) => owner !== null && owner >= 0 && owner < splitLegs.length);
        })
        && splitLegs.every((_, payerIndex) => orderItems.some((item) => itemUnitOwners[item.id]?.includes(payerIndex)))
    ), [itemUnitOwners, orderItems, splitLegs]);
    const itemAssignmentsComplete = splitStrategy !== 'by-items'
        || (unitAssignmentsComplete && splitPayerNamesUnique);

    const assignItemUnit = useCallback((itemId: number, unitIndex: number, payerIndex: number) => {
        lastItemPreviewSignatureRef.current = '';
        setItemUnitOwners((current) => {
            const item = orderItems.find((candidate) => candidate.id === itemId);
            if (!item) return current;
            const nextOwners = [...(current[itemId] ?? Array<number | null>(item.quantity).fill(null))];
            nextOwners[unitIndex] = payerIndex;
            return { ...current, [itemId]: nextOwners };
        });
    }, [orderItems]);

    const changeItemUnits = useCallback((itemId: number, payerIndex: number, delta: 1 | -1) => {
        lastItemPreviewSignatureRef.current = '';
        setItemUnitOwners((current) => {
            const item = orderItems.find((candidate) => candidate.id === itemId);
            if (!item) return current;
            const owners = current[itemId] ?? Array<number | null>(item.quantity).fill(null);
            const nextOwners = delta > 0 ? takeUnit(owners, payerIndex) : releaseUnit(owners, payerIndex);
            return nextOwners === owners ? current : { ...current, [itemId]: nextOwners };
        });
    }, [orderItems]);

    /** Reasigna dueños de unidades cuando cambia la lista de comensales (sin borrar lo ya asignado). */
    const remapUnitOwners = useCallback((remap: (owner: number) => number | null) => {
        lastItemPreviewSignatureRef.current = '';
        setItemUnitOwners((current) => Object.fromEntries(
            orderItems.map((item) => [
                item.id,
                (current[item.id] ?? Array<number | null>(item.quantity).fill(null))
                    .map((owner) => owner === null ? null : remap(owner)),
            ]),
        ));
    }, [orderItems]);

    const resizeSplitPayers = (count: number) => {
        setSplitLegs(buildSplitLegs(count, splitLegs));
        if (splitStrategy === 'by-items') remapUnitOwners((owner) => owner < count ? owner : null);
    };

    const removeSplitPayer = (payerIndex: number) => {
        const next = splitLegs.filter((_, index) => index !== payerIndex);
        setSplitLegs(buildSplitLegs(next.length, next));
        if (splitStrategy === 'by-items') {
            remapUnitOwners((owner) => owner === payerIndex ? null : owner > payerIndex ? owner - 1 : owner);
        }
    };

    const splitUnitsTotal = orderItems.reduce((sum, item) => sum + item.quantity, 0);
    const splitUnitsAssigned = orderItems.reduce(
        (sum, item) => sum + (itemUnitOwners[item.id] || []).filter((owner) => owner !== null).length,
        0,
    );

    const updateSplitInvoiceDetails = (legId: string, patch: Partial<InvoiceDetailsDraft>) => {
        setSplitInvoiceDetails((current) => ({
            ...current,
            [legId]: { ...(current[legId] ?? EMPTY_INVOICE_DETAILS), ...patch },
        }));
    };

    const rebuildSplitPreview = useCallback(async (): Promise<SplitLeg[] | null> => {
        if (!orderId || splitLegs.length === 0) return splitLegs;
        if (splitStrategy === 'by-items' && !itemAssignmentsComplete) return null;
        const sequence = ++previewSequenceRef.current;
        const stale = () => sequence !== previewSequenceRef.current;
        setPreviewLoading(true);
        setError('');
        try {
            let amounts: number[];
            if (splitStrategy === 'evenly') {
                const response = await splitBillAPI.splitEvenly(orderId, splitLegs.length);
                amounts = response.data.data.splits.map((split: { amount: number }) => Number(split.amount));
            } else if (splitStrategy === 'by-items') {
                const assignments = splitLegs.map((leg, payerIndex) => ({
                    personName: normalizePayerName(leg.payerName),
                    items: unitsForPayer(orderItems, itemUnitOwners, payerIndex),
                }));
                const response = await splitBillAPI.splitByItems(orderId, assignments);
                const amountByName = new Map<string, number>(
                    response.data.data.splits.map((split: { personName: string; total: number }) => [split.personName, Number(split.total)]),
                );
                amounts = splitLegs.map((leg) => amountByName.get(normalizePayerName(leg.payerName)) ?? 0);
            } else {
                const response = await splitBillAPI.splitByAmount(orderId, splitLegs.map((leg) => ({
                    personName: leg.payerName,
                    amount: parseField(leg.amount) ?? 0,
                })));
                if (response.data.data.valid === false) throw new Error(response.data.data.error);
                amounts = response.data.data.splits.map((split: { amount: number }) => Number(split.amount));
            }
            const previewAllocation = summarizePaymentAllocation(balance, amounts);
            if (amounts.length !== splitLegs.length || !previewAllocation.exact) {
                throw new Error('La vista previa no reconcilia exactamente con el saldo pendiente.');
            }
            if (stale()) return null;
            const next = splitLegs.map((leg, index) => {
                const amount = amounts[index] ?? 0;
                const preserveTendered = isCash(leg.paymentMethodId)
                    && parseField(leg.received) !== parseField(leg.amount);
                return {
                    ...leg,
                    amount: formatMoneyInput(amount.toFixed(2)),
                    received: preserveTendered ? leg.received : formatMoneyInput(amount.toFixed(2)),
                };
            });
            setSplitLegs(next);
            return next;
        } catch (requestError: unknown) {
            if (!stale()) {
                if (splitStrategy === 'by-items') lastItemPreviewSignatureRef.current = '';
                setError(apiErrorMessage(requestError, 'No se pudo recalcular la división.'));
            }
            return null;
        } finally {
            if (!stale()) setPreviewLoading(false);
        }
    }, [balance, isCash, itemAssignmentsComplete, itemUnitOwners, orderId, orderItems, splitLegs, splitStrategy]);

    const splitItemAssignmentSignature = useMemo(() => JSON.stringify({
        payers: splitLegs.map((leg) => ({ id: leg.id, name: leg.payerName.trim() })),
        items: orderItems.map((item) => ({ id: item.id, owners: itemUnitOwners[item.id] || [] })),
    }), [itemUnitOwners, orderItems, splitLegs]);

    const itemPreviewReady = splitStrategy !== 'by-items'
        || storedPlan !== null
        || (itemAssignmentsComplete
            && !previewLoading
            && lastItemPreviewSignatureRef.current === splitItemAssignmentSignature);

    useEffect(() => {
        if (!isOpen
            || mode !== 'split'
            || splitStrategy !== 'by-items'
            || splitAttempted
            || !itemAssignmentsComplete
            || !orderId
            || lastItemPreviewSignatureRef.current === splitItemAssignmentSignature) return;

        lastItemPreviewSignatureRef.current = splitItemAssignmentSignature;
        setPreviewLoading(true);
        const timeout = window.setTimeout(() => { void rebuildSplitPreview(); }, 180);
        return () => {
            window.clearTimeout(timeout);
            setPreviewLoading(false);
        };
    }, [isOpen, itemAssignmentsComplete, mode, orderId, rebuildSplitPreview, splitAttempted, splitItemAssignmentSignature, splitStrategy]);

    // El saldo se reparte entre los comensales que aún no habían pagado al abrir el modal.
    const unsettledLegs = useCallback(
        (legs: SplitLeg[]) => legs.filter((leg) => !settledLegIds.includes(leg.id)),
        [settledLegIds],
    );
    const splitAllocation = summarizePaymentAllocation(balance, unsettledLegs(splitLegs).map((leg) => parseField(leg.amount)));
    const splitLegsArePayable = useCallback((legs: SplitLeg[]) => {
        const pending = unsettledLegs(legs);
        const allocation = summarizePaymentAllocation(balance, pending.map((leg) => parseField(leg.amount)));
        return legs.length >= 2
            && pending.every((leg) => {
                const amount = parseField(leg.amount);
                const received = parseField(leg.received);
                const cashValid = !isCash(leg.paymentMethodId)
                    || (hasUsableCashShift && amount !== null && received !== null && moneyToCents(received) >= moneyToCents(amount));
                return Boolean(leg.payerName.trim())
                    && leg.paymentMethodId !== null
                    && amount !== null
                    && amount > 0
                    && cashValid;
            })
            && allocation.exact;
    }, [balance, hasUsableCashShift, isCash, unsettledLegs]);
    const splitValid = splitPayerNamesUnique && itemAssignmentsComplete && itemPreviewReady && splitLegsArePayable(splitLegs);
    // Con una sola factura (pagos previos sin plan) no hay datos de factura por comensal.
    const splitDetailsProblem = singleInvoiceSplit
        ? null
        : splitLegs
            .map((leg) => {
                const problem = invoiceDetailsError(splitInvoiceDetails[leg.id] ?? EMPTY_INVOICE_DETAILS);
                return problem ? `${leg.payerName || 'Comensal'}: ${problem}` : null;
            })
            .find(Boolean) ?? null;

    const submitPayment = async (
        leg: PaymentLeg,
        idempotencyKey: string,
        payerName?: string,
        invoiceOptions?: InvoiceOptionsPayload,
    ): Promise<PaymentCompletion> => {
        if (!orderId || !leg.paymentMethodId) throw new Error('La orden o el método de pago no están disponibles.');
        const amount = parseField(leg.amount);
        if (amount === null || amount <= 0) throw new Error('El monto del pago es inválido.');
        const payload = {
            orderId,
            paymentMethodId: leg.paymentMethodId,
            amount,
            reference: leg.reference.trim() || undefined,
            payerName,
            // Datos de factura de la orden (único/mixto o división con una sola factura). Por comensal van en el plan.
            ...(invoiceOptions ? { invoiceOptions } : {}),
        };
        const response = await paymentsAPI.create(payload, {
            operationType: 'CREATE_PAYMENT',
            entityTempId: `payment-${orderId}-${leg.id}`,
        }, idempotencyKey);
        const envelope = response.data as ApiEnvelope;
        return {
            status: envelope._offline ? 'queued' : 'confirmed',
            fiscalInvoice: envelope.fiscalInvoice,
            fiscalInvoices: envelope.fiscalInvoices,
            fiscalInvoiceError: envelope.fiscalInvoiceError,
        };
    };

    const orderInvoiceOptions = toInvoiceOptions(orderInvoiceDetails, order);
    const orderDetailsProblem = invoiceDetailsError(orderInvoiceDetails);
    /** Ejecuta un cobro a la vez: el segundo clic se descarta antes de reservar otra ventana. */
    const runExclusive = async (handler: () => Promise<unknown>) => {
        if (submittingRef.current) return;
        submittingRef.current = true;
        try {
            await handler();
        } finally {
            submittingRef.current = false;
        }
    };
    const reportSuccess = (invoiceWindow: Window | null, result: PaymentCompletion | null) => {
        const completion = result ?? { status: 'confirmed' as const };
        const invoicePrinted = presentFiscalInvoice(invoiceWindow, completion);
        onPaymentSuccess({
            offlineQueued: false,
            fiscalInvoice: completionHeadlineInvoice(result),
            fiscalInvoices: result?.fiscalInvoices,
            fiscalInvoiceError: result?.fiscalInvoiceError,
            invoicePrinted,
        });
        onClose();
    };

    const handleSinglePayment = async () => {
        if (!singleMethodId || !orderId) return setError('Selecciona un método de pago válido.');
        if (singleIsCash && !hasUsableCashShift) return setError(cashShiftNotice ?? 'Abre un turno de caja vigente para cobrar en efectivo.');
        if (singleIsCash && (singleTendered === null || moneyToCents(singleTendered) < totalCents)) {
            return setError('El efectivo recibido es menor que el saldo.');
        }
        if (orderDetailsProblem) return setError(orderDetailsProblem);
        setLoading(true);
        setError('');
        setNotice('');
        const invoiceWindow = reserveInvoiceWindow(orderId);
        try {
            const result = await submitPayment({
                ...createLeg(singleMethodId, balance),
                reference: singleReference,
            }, singleKeyRef.current, undefined, orderInvoiceOptions);
            if (result.status === 'queued') {
                if (invoiceWindow && !invoiceWindow.closed) invoiceWindow.close();
                setQueuedPayment(true);
                setNotice('Sin conexión: el pago quedó en cola. La orden permanecerá abierta hasta su confirmación.');
                return;
            }
            reportSuccess(invoiceWindow, result);
        } catch (requestError: unknown) {
            if (invoiceWindow && !invoiceWindow.closed) invoiceWindow.close();
            setError(apiErrorMessage(requestError, 'No se pudo procesar el pago.'));
        } finally {
            setLoading(false);
        }
    };

    const handleMixedPayment = async () => {
        if (!mixedValid) return setError('Distribuye el saldo exacto entre 2 o 3 métodos distintos.');
        if (!orderId) return setError('La orden no está disponible para el cobro.');
        if (orderDetailsProblem) return setError(orderDetailsProblem);
        setLoading(true);
        setError('');
        setNotice('');
        setMixedAttempted(true);
        const succeeded = [...mixedSucceeded];
        const invoiceWindow = reserveInvoiceWindow(orderId);
        try {
            const pendingLegs = mixedLegs.filter((leg) => !succeeded.includes(leg.id));
            let finalResult: PaymentCompletion | null = null;
            for (const leg of pendingLegs) {
                // Se envía en cada tramo: la factura la emite el tramo que completa la orden.
                const result = await submitPayment(
                    leg,
                    mixedKeysRef.current[leg.id] ||= newIdempotencyKey(),
                    undefined,
                    orderInvoiceOptions,
                );
                finalResult = result;
                if (result.status === 'queued') {
                    if (invoiceWindow && !invoiceWindow.closed) invoiceWindow.close();
                    setQueuedPayment(true);
                    setMixedSucceeded(succeeded);
                    setNotice('Un tramo del pago mixto quedó en cola sin conexión. No se procesarán más tramos hasta confirmar la sincronización.');
                    return;
                }
                succeeded.push(leg.id);
                setMixedSucceeded([...succeeded]);
            }
            reportSuccess(invoiceWindow, finalResult);
        } catch (requestError: unknown) {
            if (invoiceWindow && !invoiceWindow.closed) invoiceWindow.close();
            setMixedSucceeded(succeeded);
            setError(`${apiErrorMessage(requestError, 'Falló un tramo del pago mixto.')} Los tramos confirmados no se repetirán; vuelve a confirmar para reintentar solo los pendientes.`);
        } finally {
            setLoading(false);
        }
    };

    const handleSplitPayment = async () => {
        if (!itemAssignmentsComplete) return setError('Asigna todas las unidades y al menos una a cada comensal.');
        if (!orderId) return setError('La orden no está disponible para el cobro.');
        const detailsProblem = singleInvoiceSplit ? orderDetailsProblem : splitDetailsProblem;
        if (detailsProblem) return setError(detailsProblem);
        // La ventana se reserva antes de cualquier await para que el navegador no la bloquee.
        const invoiceWindow = reserveInvoiceWindow(orderId);
        const abandonWindow = () => { if (invoiceWindow && !invoiceWindow.closed) invoiceWindow.close(); };
        const effective = splitAttempted ? splitLegs : await rebuildSplitPreview();
        if (!effective) return abandonWindow();
        if (!splitLegsArePayable(effective)) {
            abandonWindow();
            return setError('Revisa métodos, importes y efectivo recibido; la suma debe coincidir exactamente con el saldo.');
        }
        setLoading(true);
        setError('');
        setNotice('');
        const succeeded = [...splitSucceeded];
        // El plan (comensales, montos, datos de factura y unidades) se guarda ANTES de cobrar los legs y sólo
        // en el primer intento: el server no acepta cambiarlo con pagos registrados. Un cobro retomado ya lo
        // tiene guardado, y con pagos previos ajenos a un plan no hay plan (una sola factura).
        // splitAttempted pasa a true sólo tras un savePlan exitoso.
        if (!splitAttempted && !singleInvoiceSplit) {
            try {
                await splitBillAPI.savePlan(orderId, {
                    strategy: splitStrategy,
                    payers: buildSplitPlanPayers({
                        strategy: splitStrategy,
                        details: splitInvoiceDetails,
                        payers: effective.map((leg, payerIndex) => ({
                            id: leg.id,
                            payerName: normalizePayerName(leg.payerName),
                            amount: parseField(leg.amount) ?? 0,
                            units: unitsForPayer(orderItems, itemUnitOwners, payerIndex),
                        })),
                    }),
                });
            } catch (requestError: unknown) {
                // Sin legs cobrados: el formulario queda editable para corregir (p. ej. un RUC inválido).
                abandonWindow();
                setError(apiErrorMessage(requestError, 'No se pudo guardar la división de la cuenta.'));
                setLoading(false);
                return;
            }
        }
        setSplitAttempted(true);
        // Desde el primer envío cada tramo conserva su clave de idempotencia: método y montos quedan fijos.
        setResumeEditable(false);
        try {
            const pendingLegs = effective.filter((leg) => !succeeded.includes(leg.id));
            let finalResult: PaymentCompletion | null = null;
            for (const leg of pendingLegs) {
                const result = await submitPayment(
                    leg,
                    splitKeysRef.current[leg.id] ||= newIdempotencyKey(),
                    normalizePayerName(leg.payerName),
                    singleInvoiceSplit ? orderInvoiceOptions : undefined,
                );
                finalResult = result;
                if (result.status === 'queued') {
                    if (invoiceWindow && !invoiceWindow.closed) invoiceWindow.close();
                    setQueuedPayment(true);
                    setSplitSucceeded(succeeded);
                    setNotice(`El pago de ${leg.payerName} quedó en cola sin conexión. La cuenta sigue abierta.`);
                    return;
                }
                succeeded.push(leg.id);
                setSplitSucceeded([...succeeded]);
            }
            reportSuccess(invoiceWindow, finalResult);
        } catch (requestError: unknown) {
            if (invoiceWindow && !invoiceWindow.closed) invoiceWindow.close();
            setSplitSucceeded(succeeded);
            setError(`${apiErrorMessage(requestError, 'Falló un pago de la cuenta dividida.')} Los pagos confirmados no se repetirán.`);
        } finally {
            setLoading(false);
        }
    };

    const updateMixedLeg = (id: string, patch: Partial<PaymentLeg>) => {
        setMixedLegs((current) => rebalanceMixedLegs(
            current.map((leg) => leg.id === id ? { ...leg, ...patch } : leg)
        ));
    };
    const updateSplitLeg = (id: string, patch: Partial<SplitLeg>) => {
        if (patch.payerName !== undefined) lastItemPreviewSignatureRef.current = '';
        setSplitLegs((current) => current.map((leg) => leg.id === id ? { ...leg, ...patch } : leg));
    };

    const applySeatPlan = () => {
        if (!seatPlan || mixedAttempted || splitAttempted || queuedPayment) return;
        setMode('split');
        setSplitStrategy('by-items');
        lastItemPreviewSignatureRef.current = '';
        setSplitLegs(buildSplitLegs(seatPlan.payers.length).map((leg, index) => ({ ...leg, payerName: seatPlan.payers[index].payerName })));
        setItemUnitOwners(seatPlan.owners);
        setError('');
        setNotice('');
    };

    const changeMode = (nextMode: PaymentMode) => {
        if (mixedAttempted || splitAttempted || queuedPayment) return;
        setMode(nextMode);
        setError('');
        setNotice('');
        requestAnimationFrame(() => scrollAreaRef.current?.closest('.ui-fsm__body')?.scrollTo({ top: 0 }));
    };

    if (!isOpen) return null;

    const busy = loading || previewLoading || balanceLoading;
    const modeHelp = mode === 'single'
        ? { step: 'Cobro directo', title: 'Un solo método', detail: 'Registra el saldo completo y confirma el cambio antes de cobrar.' }
        : mode === 'mixed'
            ? { step: 'Cobro combinado', title: 'Dos o tres métodos', detail: 'Distribuye una misma deuda entre efectivo, tarjeta o transferencia.' }
            : { step: 'Cobro por persona', title: 'Cuenta entre comensales', detail: 'Asigna el consumo en partes iguales, por unidades o por monto.' };
    const renderMethodSelect = (
        inputId: string,
        value: number | null,
        options: MethodOption[],
        onChange: (value: number | null) => void,
        disabled = false,
    ) => (
        <AppSelect<number>
            inputId={inputId}
            value={value}
            options={options}
            onChange={onChange}
            isDisabled={disabled}
            placeholder="Selecciona método"
            noOptionsText="Sin métodos disponibles"
        />
    );

    const renderMoneyInput = (
        id: string,
        value: string,
        onChange: (value: string) => void,
        disabled = false,
        label = 'Monto',
    ) => (
        <Field label={label} htmlFor={id}>
            <Input
                id={id}
                className="payment-money-input"
                prefix={currencySymbol}
                type="text"
                inputMode="decimal"
                value={value}
                onChange={(event) => onChange(event.target.value)}
                onBlur={() => onChange(formatField(value))}
                disabled={disabled}
                autoComplete="off"
            />
        </Field>
    );

    const renderTextField = (
        id: string,
        label: string,
        value: string,
        onChange: (value: string) => void,
        disabled = false,
        placeholder?: string,
    ) => (
        <Field label={label} htmlFor={id}>
            <Input
                id={id}
                value={value}
                onChange={(event) => onChange(event.target.value)}
                disabled={disabled}
                maxLength={191}
                placeholder={placeholder}
            />
        </Field>
    );

    const renderMethodField = (
        inputId: string,
        value: number | null,
        options: MethodOption[],
        onChange: (value: number | null) => void,
        disabled = false,
        label = 'Método',
    ) => (
        <Field label={label} htmlFor={inputId}>
            {renderMethodSelect(inputId, value, options, onChange, disabled)}
        </Field>
    );

    const modeLocked = mixedAttempted || splitAttempted || queuedPayment;

    return (
        <FullScreenModal
            isOpen={isOpen}
            onClose={close}
            title="Procesar pago"
            subtitle="Cobro de orden"
            footerStart={(
                <>
                    {(error || balanceError) && <div className="payment-alert error" role="alert">{error || balanceError}</div>}
                    {notice && <div className="payment-alert warning" role="status">{notice}</div>}
                    {!hasUsableCashShift && methods.some((method) => isCashPaymentMethodType(method.type)) && <div className="payment-cash-note"><Banknote size={16} /> {cashShiftNotice ?? 'Efectivo oculto: no hay turno vigente en la sucursal.'}</div>}
                </>
            )}
            footer={({ requestClose }) => (
                <>
                    <Button variant="secondary" onClick={requestClose} disabled={busy}>Cancelar</Button>
                    <Button variant="primary" loading={loading} onClick={() => void runExclusive(mode === 'single' ? handleSinglePayment : mode === 'mixed' ? handleMixedPayment : handleSplitPayment)} disabled={busy || queuedPayment || Boolean(methodsError) || Boolean(balanceError) || balance <= 0 || (mode === 'single' && (!singleMethodId || (singleIsCash && (singleTendered === null || moneyToCents(singleTendered) < totalCents)))) || (mode === 'mixed' && !mixedValid) || (mode === 'split' && !splitValid)}>
                        {loading ? 'Procesando…' : previewLoading ? 'Calculando…' : mode === 'single' ? 'Confirmar pago' : mode === 'mixed' ? `Confirmar ${mixedLegs.length} tramos` : `Confirmar ${splitLegs.length - splitSucceeded.length} pagos`}
                    </Button>
                </>
            )}
        >
            <div className={`payment-dialog payment-dialog-${mode}`}>
                <div className="payment-workspace">
                    <aside className="payment-context" aria-label="Resumen y tipo de cobro">
                        <section className="payment-total-card" aria-label="Saldo pendiente">
                            <span>Saldo pendiente</span>
                            <strong>{displayMoney(balance)}</strong>
                            {order?.invoiceNumber && <small>Factura {order.invoiceNumber}</small>}
                        </section>

                        {/* Solo con el saldo y los métodos cargados: antes, un plan guardado aún puede llegar y pisarse. */}
                        {seatPlan && !balanceLoading && !methodsLoading && usableMethodOptions.length > 0 && (
                            <div className="payment-seat-actions" role="group" aria-label="Cuentas por silla">
                                <Button variant="secondary" disabled={modeLocked} onClick={() => changeMode('single')}>Cobrar toda la mesa</Button>
                                <Button variant="primary" disabled={modeLocked} onClick={applySeatPlan}>Cada silla paga lo suyo</Button>
                            </div>
                        )}
                        <fieldset className="payment-mode-tabs" disabled={modeLocked}>
                            <SegmentedControl<PaymentMode>
                                ariaLabel="Tipo de pago"
                                value={mode}
                                onChange={changeMode}
                                options={[
                                    { value: 'single', label: 'Pago único', icon: CreditCard },
                                    { value: 'mixed', label: 'Pago mixto', icon: Layers3 },
                                    { value: 'split', label: 'Dividir cuenta', icon: Users },
                                ]}
                            />
                        </fieldset>

                        <div className="payment-context-help">
                            <span>{modeHelp.step}</span>
                            <strong>{modeHelp.title}</strong>
                            <p>{modeHelp.detail}</p>
                        </div>
                    </aside>

                    <div ref={scrollAreaRef} className="payment-scroll-area">

                    {methodsLoading && <div className="payment-state"><Spinner size={16} label="Cargando métodos de pago" /> Cargando métodos de pago…</div>}
                    {methodsError && <div className="payment-alert error" role="alert">{methodsError}</div>}
                    {!methodsLoading && !methodsError && mode === 'single' && (
                        <div className="payment-panel single-panel">
                            <div className="payment-section-heading">
                                <div><h3>Un método</h3><p>Registra el saldo completo en una sola forma de pago.</p></div>
                                {singleMethod && (() => { const Icon = methodIcon(singleMethod.type); return <Icon size={26} />; })()}
                            </div>
                            {renderMethodField('single-payment-method', singleMethodId, usableMethodOptions, setSingleMethodId, busy, 'Método de pago')}
                            {!singleIsCash && renderTextField('single-reference', 'Referencia del método (opcional)', singleReference, setSingleReference, false, 'Autorización, voucher o transferencia')}
                            {singleIsCash && (
                                <>
                                    {renderMoneyInput('single-received', singleReceived, setSingleReceived, busy, 'Efectivo recibido')}
                                    <div className={`payment-change ${singleTendered !== null && singleTendered >= balance ? 'positive' : ''}`}>
                                        <span>Cambio</span><strong>{displayMoney(singleChange)}</strong>
                                    </div>
                                </>
                            )}
                            <InvoiceDetailsPanel
                                idPrefix="single"
                                value={orderInvoiceDetails}
                                onChange={(patch) => setOrderInvoiceDetails((current) => ({ ...current, ...patch }))}
                                disabled={busy}
                            />
                        </div>
                    )}

                    {!methodsLoading && !methodsError && mode === 'mixed' && (
                        <div className="payment-panel">
                            <div className="payment-section-heading payment-section-heading-with-actions">
                                <div><h3>Pago mixto</h3><p>Una deuda, distribuida entre 2 o 3 métodos distintos.</p></div>
                                <div className="payment-heading-tools">
                                    {!mixedAttempted && mixedLegs.length < 3 && mixedMethodOptions.length > mixedLegs.length && <Button icon={Plus} className="payment-add-leg" onClick={() => {
                                        const nextMethod = mixedMethodOptions.find((option) => !mixedMethodIds.includes(option.value));
                                        if (nextMethod) {
                                            setMixedLegs((current) => {
                                                const previousLast = current[current.length - 1];
                                                const previousAmount = parseMoneyInput(previousLast?.amount ?? '') ?? 0;
                                                const previousReceived = parseMoneyInput(previousLast?.received ?? '');
                                                const preserveTendered = Boolean(
                                                    previousLast
                                                    && isCash(previousLast.paymentMethodId)
                                                    && previousReceived !== null
                                                    && moneyToCents(previousReceived) !== moneyToCents(previousAmount)
                                                );
                                                const divided = splitTotalEvenly(previousAmount, 2);
                                                const expanded = current.map((leg, index) => index === current.length - 1
                                                    ? {
                                                        ...leg,
                                                        amount: formatMoneyInput((divided[0] ?? 0).toFixed(2)),
                                                        received: preserveTendered
                                                            ? leg.received
                                                            : formatMoneyInput((divided[0] ?? 0).toFixed(2)),
                                                    }
                                                    : leg);
                                                return rebalanceMixedLegs([
                                                    ...expanded,
                                                    createLeg(nextMethod.value, divided[1] ?? 0),
                                                ]);
                                            });
                                        }
                                    }}>Agregar método</Button>}
                                    <AllocationStatus summary={mixedAllocation} currencySymbol={currencySymbol} valid={mixedValid} compact />
                                </div>
                            </div>
                            {mixedMethodOptions.length < 2 ? (
                                <div className="payment-alert error">Configura al menos dos métodos entre efectivo, tarjeta y transferencia.</div>
                            ) : (
                                <>
                                    <div className="payment-leg-list">
                                        {mixedLegs.map((leg, index) => {
                                            const cash = isCash(leg.paymentMethodId);
                                            const amount = parseField(leg.amount) ?? 0;
                                            const received = parseField(leg.received) ?? 0;
                                            const automaticRemainder = index === mixedLegs.length - 1;
                                            const options = mixedMethodOptions.filter((option) => option.value === leg.paymentMethodId || !mixedMethodIds.includes(option.value));
                                            return (
                                                <article className={`payment-leg ${mixedSucceeded.includes(leg.id) ? 'completed' : ''}`} key={leg.id}>
                                                    <div className="payment-leg-title"><span>Tramo {index + 1}</span>{mixedSucceeded.includes(leg.id) && <b>Confirmado</b>}</div>
                                                    <div className="payment-leg-grid">
                                                        {renderMethodField(`mixed-method-${leg.id}`, leg.paymentMethodId, options, (value) => updateMixedLeg(leg.id, { paymentMethodId: value, reference: '', received: leg.amount }), mixedAttempted)}
                                                        {renderMoneyInput(
                                                            `mixed-amount-${leg.id}`,
                                                            leg.amount,
                                                            (value) => updateMixedLeg(leg.id, {
                                                                amount: value,
                                                                received: cash && parseField(leg.received) === parseField(leg.amount)
                                                                    ? value
                                                                    : leg.received,
                                                            }),
                                                            mixedAttempted || automaticRemainder,
                                                            automaticRemainder ? 'Diferencia automática' : 'Monto',
                                                        )}
                                                        {cash
                                                            ? renderMoneyInput(`mixed-received-${leg.id}`, leg.received, (value) => updateMixedLeg(leg.id, { received: value }), mixedAttempted, 'Efectivo recibido')
                                                            : renderTextField(`mixed-reference-${leg.id}`, 'Referencia (opcional)', leg.reference, (value) => updateMixedLeg(leg.id, { reference: value }), mixedAttempted, 'Voucher o transferencia')}
                                                    </div>
                                                    {cash && <div className="leg-change">Cambio de este tramo: <b>{displayMoney(Math.max(0, received - amount))}</b></div>}
                                                    {mixedLegs.length > 2 && !mixedAttempted && <Button size="sm" variant="ghost" icon={Trash2} className="leg-remove" onClick={() => setMixedLegs((current) => rebalanceMixedLegs(current.filter((item) => item.id !== leg.id)))}>Eliminar tramo</Button>}
                                                </article>
                                            );
                                        })}
                                    </div>
                                    {!mixedMethodsUnique && <div className="payment-alert error">Cada tramo debe usar un método distinto.</div>}
                                    {mixedLeadingRemainder.excess > 0 && (
                                        <div className="payment-alert error">
                                            Los tramos anteriores exceden el saldo por {displayMoney(mixedLeadingRemainder.excess)}. Si el excedente es efectivo, regístralo en “Efectivo recibido” para mostrar el cambio, no como monto aplicado.
                                        </div>
                                    )}
                                    <InvoiceDetailsPanel
                                        idPrefix="mixed"
                                        value={orderInvoiceDetails}
                                        onChange={(patch) => setOrderInvoiceDetails((current) => ({ ...current, ...patch }))}
                                        disabled={busy || mixedSucceeded.length > 0}
                                    />
                                </>
                            )}
                        </div>
                    )}

                    {!methodsLoading && !methodsError && mode === 'split' && (
                        <div className="payment-panel split-panel">
                            <div className="payment-section-heading payment-section-heading-with-actions">
                                <div>
                                    <h3>{splitStrategy === 'by-items' ? '¿Quién paga cada plato?' : 'Dividir cuenta'}</h3>
                                    <p>{singleInvoiceSplit
                                        ? 'Reparte el saldo pendiente entre los comensales. La orden lleva una sola factura.'
                                        : splitStrategy === 'by-items' ? 'Reparte las unidades de cada producto y cobra a cada comensal con su propia factura.' : 'Cobra a cada comensal por partes iguales o por monto; cada uno recibe su factura.'}</p>
                                </div>
                                <div className="payment-heading-tools">
                                    {splitStrategy !== 'by-items' && <Button className="payment-recalculate" loading={previewLoading} disabled={splitAttempted || previewLoading || !itemAssignmentsComplete} onClick={() => void rebuildSplitPreview()}>{previewLoading ? 'Calculando…' : 'Recalcular importes'}</Button>}
                                </div>
                            </div>
                            {singleInvoiceSplit && (
                                <div className="payment-alert warning" role="status">
                                    Esta orden ya tiene pagos registrados: puedes cobrar el saldo dividido, pero se emitirá una sola factura para toda la orden.
                                </div>
                            )}
                            <div className="split-strategies" role="group" aria-label="Forma de dividir">
                                {([
                                    ['evenly', 'Equitativa'],
                                    ['by-items', 'Por unidades'],
                                    ['by-amount', 'Por monto'],
                                ] as Array<[SplitStrategy, string]>).map(([value, label]) => (
                                    <Button key={value} variant={splitStrategy === value ? 'primary' : 'secondary'} aria-pressed={splitStrategy === value} disabled={splitAttempted} onClick={() => {
                                        setSplitStrategy(value);
                                        if (value === 'by-items') initializeEmptyAssignments();
                                    }}>{label}</Button>
                                ))}
                            </div>
                            <div className="split-count-row">
                                <span>Comensales</span>
                                {[2, 3, 4].map((count) => <Button key={count} variant={splitLegs.length === count ? 'primary' : 'secondary'} aria-pressed={splitLegs.length === count} disabled={splitAttempted} onClick={() => resizeSplitPayers(count)}>{count}</Button>)}
                                <IconButton icon={Plus} label="Agregar comensal" disabled={splitAttempted} onClick={() => resizeSplitPayers(splitLegs.length + 1)} />
                            </div>
                            {splitStrategy === 'by-items' && (
                                <section className="unit-allocation" aria-label="Asignación por producto">
                                    <div className="split-step-title">
                                        <h4>1. Asigna los platos</h4>
                                        <span>{splitUnitsAssigned} de {splitUnitsTotal} unidades asignadas</span>
                                    </div>
                                    {orderItems.some((item) => sharedLineIds.has(item.id) && (itemUnitOwners[item.id] ?? []).some((owner) => owner === null)) && (
                                        <div className="payment-alert warning">Asigna los productos de la mesa</div>
                                    )}
                                    {orderItems.length === 0 ? <div className="payment-alert error">La orden no tiene unidades disponibles para dividir.</div> : (
                                        <div className="split-matrix">
                                            <div className="split-matrix__grid" role="table" aria-label="Unidades por comensal" style={{ '--split-payers': splitLegs.length } as CSSProperties}>
                                                <div role="row" style={{ display: 'contents' }}>
                                                    <div className="split-matrix__cell split-matrix__head split-matrix__product" role="columnheader">Producto</div>
                                                    {splitLegs.map((leg, payerIndex) => (
                                                        <div className="split-matrix__cell split-matrix__head" role="columnheader" key={leg.id}><span>{leg.payerName || `Comensal ${payerIndex + 1}`}</span></div>
                                                    ))}
                                                    <div className="split-matrix__cell split-matrix__head" role="columnheader">Pendiente</div>
                                                </div>
                                                {orderItems.map((item) => {
                                                    const owners = itemUnitOwners[item.id] ?? Array<number | null>(item.quantity).fill(null);
                                                    const pending = owners.filter((owner) => owner === null).length;
                                                    const name = item.menuItem?.name || 'Producto';
                                                    return (
                                                        <div className="split-matrix__row" role="row" key={item.id} style={{ display: 'contents' }}>
                                                            <div className={`split-matrix__cell split-matrix__product${sharedLineIds.has(item.id) && pending > 0 ? ' is-shared' : ''}`} role="rowheader">
                                                                <strong title={name}>{name}</strong>
                                                                <small>{item.quantity} u · {displayMoney(Number(item.subtotal))}</small>
                                                            </div>
                                                            {splitLegs.map((leg, payerIndex) => {
                                                                const payerLabel = leg.payerName || `Comensal ${payerIndex + 1}`;
                                                                const owned = countOwnedUnits(owners, payerIndex);
                                                                return (
                                                                    <div className="split-matrix__cell unit-payer-options" role="cell" key={leg.id}>
                                                                        {item.quantity === 1 ? (
                                                                            <button
                                                                                type="button"
                                                                                className="split-chip"
                                                                                aria-pressed={owners[0] === payerIndex}
                                                                                aria-label={`${name}: lo paga ${payerLabel}`}
                                                                                disabled={splitAttempted}
                                                                                onClick={() => assignItemUnit(item.id, 0, payerIndex)}
                                                                            >{owners[0] === payerIndex ? 'Asignado' : 'Asignar'}</button>
                                                                        ) : (
                                                                            <div className={`split-stepper ${owned > 0 ? 'has-units' : ''}`} role="group" aria-label={`${name}: unidades de ${payerLabel}`}>
                                                                                <button type="button" aria-label={`Quitar una unidad a ${payerLabel}`} disabled={splitAttempted || owned === 0} onClick={() => changeItemUnits(item.id, payerIndex, -1)}>−</button>
                                                                                <output aria-live="polite">{owned}</output>
                                                                                <button type="button" aria-label={`Dar una unidad a ${payerLabel}`} disabled={splitAttempted || pending === 0} onClick={() => changeItemUnits(item.id, payerIndex, 1)}>+</button>
                                                                            </div>
                                                                        )}
                                                                    </div>
                                                                );
                                                            })}
                                                            <div className="split-matrix__cell" role="cell">
                                                                <span className={`split-matrix__pending ${pending === 0 ? 'complete' : 'pending'}`}>{pending === 0 ? 'Listo' : `${pending} sin asignar`}</span>
                                                            </div>
                                                        </div>
                                                    );
                                                })}
                                            </div>
                                        </div>
                                    )}
                                </section>
                            )}

                            <div className={`split-summary ${splitValid ? 'valid' : 'invalid'}`} role="status" aria-label="Resumen de la división">
                                <div><span>Saldo pendiente</span><strong>{displayMoney(balance)}</strong></div>
                                <div><span>Asignado a comensales</span><strong>{itemPreviewReady ? displayMoney(centsToMoney(splitAllocation.allocatedCents)) : 'Pendiente'}</strong></div>
                                <div>
                                    <span>Diferencia</span>
                                    <strong className={itemPreviewReady && splitAllocation.exact ? 'is-ok' : 'is-off'}>
                                        {!itemPreviewReady
                                            ? 'Asigna todo para calcular'
                                            : splitAllocation.exact
                                                ? 'Suma exacta'
                                                : `${splitAllocation.differenceCents > 0 ? 'Falta' : 'Excede'} ${displayMoney(centsToMoney(Math.abs(splitAllocation.differenceCents)))}`}
                                    </strong>
                                </div>
                                {splitStrategy === 'by-items' && <div><span>Unidades</span><strong className={splitUnitsAssigned === splitUnitsTotal ? 'is-ok' : 'is-off'}>{splitUnitsAssigned} / {splitUnitsTotal}</strong></div>}
                            </div>

                            <div className="split-step-title">
                                <h4>{splitStrategy === 'by-items' ? '2. Cobra a cada comensal' : 'Cobro por comensal'}</h4>
                                <span>{singleInvoiceSplit ? 'Una sola factura para la orden' : 'Cada comensal recibe su propia factura'}</span>
                            </div>
                            {/* Lista, no tabla: cada fila mezcla controles y el panel de factura; cada control lleva su nombre accesible. */}
                            <div className="split-payer-totals" role="list" aria-label="Totales exactos por comensal">
                                <div className="split-payer-head" aria-hidden="true">
                                    <span>#</span>
                                    <span>Comensal</span>
                                    <span className="num">Total</span>
                                    <span>Método</span>
                                    <span>Recibido / referencia</span>
                                    <span className="num">Cambio</span>
                                    <span />
                                </div>
                                {splitLegs.map((leg, index) => {
                                    const cash = isCash(leg.paymentMethodId);
                                    const amount = parseField(leg.amount) ?? 0;
                                    const received = parseField(leg.received) ?? 0;
                                    const confirmed = splitSucceeded.includes(leg.id);
                                    const payerLabel = leg.payerName || `Comensal ${index + 1}`;
                                    const change = Math.max(0, received - amount);
                                    // Tras el primer envío el tramo queda fijo; al retomar un plan, los pendientes aún eligen método.
                                    const payLocked = confirmed || (splitAttempted && !resumeEditable);
                                    return (
                                        <div className={`split-payer-row ${confirmed ? 'completed' : ''}`} role="listitem" aria-label={payerLabel} key={leg.id}>
                                            <div className="split-payer-row__main">
                                                <span className="split-payer-row__index" aria-hidden="true">{index + 1}</span>
                                                <div className="split-payer-row__cell">
                                                    <label className="split-payer-row__label" htmlFor={`payer-${leg.id}`}>Comensal</label>
                                                    <Input id={`payer-${leg.id}`} aria-label={`Nombre del comensal ${index + 1}`} value={leg.payerName} onChange={(event) => updateSplitLeg(leg.id, { payerName: event.target.value })} disabled={splitAttempted} maxLength={191} autoComplete="off" />
                                                    {confirmed && <span className="split-payer-confirmed">Pago confirmado</span>}
                                                </div>
                                                <div className="split-payer-row__cell num">
                                                    <span className="split-payer-row__label">Total</span>
                                                    {splitStrategy === 'by-amount' ? (
                                                        <Input
                                                            id={`split-amount-${leg.id}`}
                                                            aria-label={`Monto de ${payerLabel}`}
                                                            className="payment-money-input"
                                                            prefix={currencySymbol}
                                                            inputMode="decimal"
                                                            value={leg.amount}
                                                            onChange={(event) => updateSplitLeg(leg.id, { amount: event.target.value, received: cash && parseField(leg.received) === parseField(leg.amount) ? event.target.value : leg.received })}
                                                            onBlur={() => updateSplitLeg(leg.id, { amount: formatField(leg.amount) })}
                                                            disabled={splitAttempted}
                                                            autoComplete="off"
                                                        />
                                                    ) : (
                                                        <strong className="split-payer-row__total" aria-label={`Total de ${payerLabel}`}>{itemPreviewReady ? displayMoney(amount) : 'Pendiente'}</strong>
                                                    )}
                                                </div>
                                                <div className="split-payer-row__cell">
                                                    <span className="split-payer-row__label">Método</span>
                                                    <AppSelect<number>
                                                        inputId={`split-method-${leg.id}`}
                                                        aria-label={`Método de pago de ${payerLabel}`}
                                                        value={leg.paymentMethodId}
                                                        options={usableMethodOptions}
                                                        onChange={(value) => updateSplitLeg(leg.id, { paymentMethodId: value, reference: '', received: leg.amount })}
                                                        isDisabled={payLocked}
                                                        placeholder="Selecciona método"
                                                        noOptionsText="Sin métodos disponibles"
                                                    />
                                                </div>
                                                <div className="split-payer-row__cell">
                                                    <span className="split-payer-row__label">{cash ? 'Efectivo recibido' : 'Referencia'}</span>
                                                    {cash ? (
                                                        <Input
                                                            id={`split-received-${leg.id}`}
                                                            aria-label={`Efectivo recibido de ${payerLabel}`}
                                                            className="payment-money-input"
                                                            prefix={currencySymbol}
                                                            inputMode="decimal"
                                                            value={leg.received}
                                                            onChange={(event) => updateSplitLeg(leg.id, { received: event.target.value })}
                                                            onBlur={() => updateSplitLeg(leg.id, { received: formatField(leg.received) })}
                                                            disabled={payLocked}
                                                            autoComplete="off"
                                                        />
                                                    ) : (
                                                        <Input
                                                            id={`split-reference-${leg.id}`}
                                                            aria-label={`Referencia del pago de ${payerLabel}`}
                                                            value={leg.reference}
                                                            onChange={(event) => updateSplitLeg(leg.id, { reference: event.target.value })}
                                                            disabled={payLocked}
                                                            maxLength={191}
                                                            placeholder="Opcional"
                                                            autoComplete="off"
                                                        />
                                                    )}
                                                </div>
                                                <div className="split-payer-row__cell num">
                                                    <span className="split-payer-row__label">Cambio</span>
                                                    {cash
                                                        ? <span className={`split-payer-row__change ${change > 0 ? 'positive' : ''}`} aria-label={`Cambio de ${payerLabel}`}>{displayMoney(change)}</span>
                                                        : <span className="split-payer-row__muted">—</span>}
                                                </div>
                                                <div className="split-payer-row__cell">
                                                    {splitLegs.length > 2 && !splitAttempted && (
                                                        <IconButton icon={Trash2} label={`Quitar a ${payerLabel}`} onClick={() => removeSplitPayer(index)} />
                                                    )}
                                                </div>
                                            </div>
                                            {!singleInvoiceSplit && <div className="split-payer-row__invoice">
                                                <InvoiceDetailsPanel
                                                    idPrefix={`split-${leg.id}`}
                                                    compact
                                                    title={`Factura de ${payerLabel}`}
                                                    value={splitInvoiceDetails[leg.id] ?? EMPTY_INVOICE_DETAILS}
                                                    onChange={(patch) => updateSplitInvoiceDetails(leg.id, patch)}
                                                    disabled={splitAttempted}
                                                    summaryLocked={splitStrategy !== 'by-items'}
                                                />
                                            </div>}
                                        </div>
                                    );
                                })}
                            </div>
                            {singleInvoiceSplit && (
                                <InvoiceDetailsPanel
                                    idPrefix="split-order"
                                    value={orderInvoiceDetails}
                                    onChange={(patch) => setOrderInvoiceDetails((current) => ({ ...current, ...patch }))}
                                    disabled={busy || splitAttempted}
                                />
                            )}
                            {!splitPayerNamesUnique && <div className="payment-alert error">Cada comensal necesita un nombre único.</div>}
                            {splitStrategy === 'by-items' && !unitAssignmentsComplete && <div className="payment-alert warning">Asigna todos los platos y verifica que cada comensal tenga al menos uno.</div>}
                        </div>
                    )}
                    </div>
                </div>
            </div>
        </FullScreenModal>
    );
}

function AllocationStatus({
    summary,
    currencySymbol,
    valid,
    compact = false,
}: {
    summary: ReturnType<typeof summarizePaymentAllocation>;
    currencySymbol: string;
    valid: boolean;
    compact?: boolean;
}) {
    const difference = centsToMoney(Math.abs(summary.differenceCents));
    return (
        <div className={`allocation-status ${compact ? 'compact' : ''} ${valid ? 'valid' : 'invalid'}`} role="status">
            <div><span>Total asignado</span><strong>{formatMoneyAmount(centsToMoney(summary.allocatedCents), currencySymbol)}</strong></div>
            <b>{summary.exact ? 'Suma exacta' : summary.differenceCents > 0 ? `Falta ${formatMoneyAmount(difference, currencySymbol)}` : `Excede ${formatMoneyAmount(difference, currencySymbol)}`}</b>
        </div>
    );
}
