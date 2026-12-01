import { Prisma } from '@prisma/client';
import { jsPDF } from 'jspdf';
import autoTable from 'jspdf-autotable';
import prisma from '../utils/prisma';
import { DEFAULT_COMPANY_SETTINGS, SettingService, validateConfiguredFiscalTaxId } from './setting.service';
import { reconcileTableGroupForTable } from './table-group.service';
import { transactionWithP2034Retry } from '../utils/transaction-retry';
import { releasePromotionReservationForOrder, reservePromotionUsageForOrder } from './promotion.service';
import {
    allocateSplitInvoices,
    normalizeDisplayMode,
    normalizePayerIdentity,
    parseStoredSplitPlan,
    splitPlanMatchesPayments,
    SUMMARY_LINE_LABEL,
    type InvoiceDisplayMode,
    type SplitPlanInput,
} from './split-bill.service';

export interface InvoiceListFilters {
    branchId?: number;
    startDate?: Date;
    endDate?: Date;
    search?: string;
    page?: number;
    limit?: number;
}

export interface InvoiceData {
    orderId: number;
    customerName?: string;
    customerRuc?: string;
    customerTaxIdType?: string;
    customerFiscalAddress?: string;
    customerEmail?: string;
    customerPhone?: string;
    /**
     * `discount` (optional) = part of the invoice discount attributed to the
     * line by a per-item / combo / happy-hour promotion. Credit notes return
     * it with the line; any unattributed remainder is allocated proportionally.
     */
    items: Array<{ orderItemId?: number; name: string; quantity: number; price: number; subtotal: number; discount?: number }>;
    grossSubtotal: number;
    discount: number;
    subtotal: number;
    tax: number;
    tipAmount: number;
    tipRatePercent: number;
    total: number;
    branchName: string;
    branchAddress?: string;
    branchPhone?: string;
    companyName: string;
    companyRuc?: string;
    date: Date;
    invoiceNumber: string;
    taxRatePercent: number;
    currencySymbol: string;
    /** Absent = DETAILED. SUMMARY renders one "Consumo de restaurante" line for grossSubtotal; `items` keeps the real lines. */
    displayMode?: InvoiceDisplayMode;
    summaryLabel?: string;
    /** ACTIVE payments applied to this invoice (cash = applied amount, not tendered). */
    payments?: InvoicePaymentLine[];
    /** Per-diner invoices only. */
    splitInvoiceId?: number;
    payerName?: string;
    splitIndex?: number;
    splitCount?: number;
}

export interface InvoicePaymentLine {
    methodName: string;
    methodType: string;
    amount: number;
    payerName?: string;
}

export interface InvoiceDetailsInput {
    customerName?: unknown;
    customerTaxId?: unknown;
    customerTaxIdType?: unknown;
    displayMode?: unknown;
}

export class InvoiceDetailsError extends Error {
    readonly statusCode: number;
    constructor(message: string, statusCode = 400) {
        super(message);
        this.statusCode = statusCode;
    }
}

export const SPLIT_ORDER_BLOCK_MESSAGE = 'La orden tiene facturas por comensal; anule la factura del comensal';

const invoiceOrderInclude = {
    branch: { include: { company: true } },
    items: { include: { menuItem: true } },
} satisfies Prisma.OrderInclude;

type InvoiceOrder = Prisma.OrderGetPayload<{ include: typeof invoiceOrderInclude }>;

function finiteNumber(value: unknown, field: string): number {
    if (value == null) {
        throw new Error(`Invoice snapshot is invalid: ${field}`);
    }
    const number = Number(value);
    if (!Number.isFinite(number)) {
        throw new Error(`Invoice snapshot is invalid: ${field}`);
    }
    return number;
}

function requiredString(value: unknown, field: string): string {
    if (typeof value !== 'string' || !value.trim()) {
        throw new Error(`Invoice snapshot is invalid: ${field}`);
    }
    return value;
}

function optionalString(value: unknown): string | undefined {
    return typeof value === 'string' && value.length > 0 ? value : undefined;
}

function moneyCents(value: number): number {
    return Math.round(value * 100);
}

function assertInvoiceReconciles(data: InvoiceData, label: string): void {
    const amounts = [
        data.grossSubtotal,
        data.discount,
        data.subtotal,
        data.tax,
        data.tipAmount,
        data.total,
    ];
    if (amounts.some((amount) => !Number.isFinite(amount) || amount < 0)) {
        throw new Error(`${label} totals do not reconcile`);
    }
    for (const item of data.items) {
        if (
            (item.orderItemId !== undefined && (!Number.isInteger(item.orderItemId) || item.orderItemId <= 0))
            || !Number.isInteger(item.quantity) || item.quantity <= 0 || item.price < 0 || item.subtotal < 0
        ) {
            throw new Error(`${label} totals do not reconcile`);
        }
        if (moneyCents(item.price * item.quantity) !== moneyCents(item.subtotal)) {
            throw new Error(`${label} totals do not reconcile`);
        }
        if (item.discount !== undefined && (!Number.isFinite(item.discount) || item.discount < 0 || moneyCents(item.discount) > moneyCents(item.subtotal))) {
            throw new Error(`${label} totals do not reconcile`);
        }
    }
    const attributedDiscount = data.items.reduce((sum, item) => sum + moneyCents(item.discount ?? 0), 0);
    if (attributedDiscount > moneyCents(data.discount)) {
        throw new Error(`${label} totals do not reconcile`);
    }
    const grossSubtotal = data.items.reduce((sum, item) => sum + item.subtotal, 0);
    const netSubtotal = Math.max(0, data.grossSubtotal - data.discount);
    if (
        moneyCents(grossSubtotal) !== moneyCents(data.grossSubtotal)
        || data.discount > data.grossSubtotal
        || moneyCents(netSubtotal) !== moneyCents(data.subtotal)
        || moneyCents(data.subtotal + data.tax + data.tipAmount) !== moneyCents(data.total)
    ) {
        throw new Error(`${label} totals do not reconcile`);
    }
}

/** Strictly restores a persisted invoice without consulting mutable master data. */
export function deserializeInvoiceSnapshot(snapshot: Prisma.JsonValue): InvoiceData {
    if (!snapshot || typeof snapshot !== 'object' || Array.isArray(snapshot)) {
        throw new Error('Invoice snapshot is invalid');
    }
    const raw = snapshot as Record<string, Prisma.JsonValue>;
    if (!Array.isArray(raw.items) || raw.items.length === 0) {
        throw new Error('Invoice snapshot is invalid: items');
    }
    const date = new Date(requiredString(raw.date, 'date'));
    if (Number.isNaN(date.getTime())) throw new Error('Invoice snapshot is invalid: date');

    const data: InvoiceData = {
        orderId: finiteNumber(raw.orderId, 'orderId'),
        customerName: optionalString(raw.customerName),
        customerRuc: optionalString(raw.customerRuc),
        customerTaxIdType: optionalString(raw.customerTaxIdType),
        customerFiscalAddress: optionalString(raw.customerFiscalAddress),
        customerEmail: optionalString(raw.customerEmail),
        customerPhone: optionalString(raw.customerPhone),
        items: raw.items.map((entry, index) => {
            if (!entry || typeof entry !== 'object' || Array.isArray(entry)) {
                throw new Error(`Invoice snapshot is invalid: items[${index}]`);
            }
            const item = entry as Record<string, Prisma.JsonValue>;
            return {
                orderItemId: item.orderItemId == null
                    ? undefined
                    : finiteNumber(item.orderItemId, `items[${index}].orderItemId`),
                name: requiredString(item.name, `items[${index}].name`),
                quantity: finiteNumber(item.quantity, `items[${index}].quantity`),
                price: finiteNumber(item.price, `items[${index}].price`),
                subtotal: finiteNumber(item.subtotal, `items[${index}].subtotal`),
                ...(item.discount == null ? {} : { discount: finiteNumber(item.discount, `items[${index}].discount`) }),
            };
        }),
        grossSubtotal: finiteNumber(raw.grossSubtotal, 'grossSubtotal'),
        discount: finiteNumber(raw.discount, 'discount'),
        subtotal: finiteNumber(raw.subtotal, 'subtotal'),
        tax: finiteNumber(raw.tax, 'tax'),
        tipAmount: finiteNumber(raw.tipAmount, 'tipAmount'),
        tipRatePercent: finiteNumber(raw.tipRatePercent, 'tipRatePercent'),
        total: finiteNumber(raw.total, 'total'),
        branchName: requiredString(raw.branchName, 'branchName'),
        branchAddress: optionalString(raw.branchAddress),
        branchPhone: optionalString(raw.branchPhone),
        companyName: requiredString(raw.companyName, 'companyName'),
        companyRuc: optionalString(raw.companyRuc),
        date,
        invoiceNumber: requiredString(raw.invoiceNumber, 'invoiceNumber'),
        taxRatePercent: finiteNumber(raw.taxRatePercent, 'taxRatePercent'),
        currencySymbol: requiredString(raw.currencySymbol, 'currencySymbol'),
    };
    if (raw.displayMode != null) {
        if (raw.displayMode !== 'DETAILED' && raw.displayMode !== 'SUMMARY') {
            throw new Error('Invoice snapshot is invalid: displayMode');
        }
        data.displayMode = raw.displayMode;
    }
    const summaryLabel = optionalString(raw.summaryLabel);
    if (summaryLabel) data.summaryLabel = summaryLabel;
    if (raw.payments != null) {
        if (!Array.isArray(raw.payments)) throw new Error('Invoice snapshot is invalid: payments');
        data.payments = raw.payments.map((entry, index) => {
            if (!entry || typeof entry !== 'object' || Array.isArray(entry)) {
                throw new Error(`Invoice snapshot is invalid: payments[${index}]`);
            }
            const payment = entry as Record<string, Prisma.JsonValue>;
            const payerName = optionalString(payment.payerName);
            return {
                methodName: requiredString(payment.methodName, `payments[${index}].methodName`),
                methodType: requiredString(payment.methodType, `payments[${index}].methodType`),
                amount: finiteNumber(payment.amount, `payments[${index}].amount`),
                ...(payerName ? { payerName } : {}),
            };
        });
    }
    if (raw.splitInvoiceId != null) data.splitInvoiceId = finiteNumber(raw.splitInvoiceId, 'splitInvoiceId');
    const payerName = optionalString(raw.payerName);
    if (payerName) data.payerName = payerName;
    if (raw.splitIndex != null) data.splitIndex = finiteNumber(raw.splitIndex, 'splitIndex');
    if (raw.splitCount != null) data.splitCount = finiteNumber(raw.splitCount, 'splitCount');
    assertInvoiceReconciles(data, 'Invoice snapshot');
    return data;
}

function serializeInvoiceSnapshot(data: InvoiceData): Prisma.InputJsonValue {
    return JSON.parse(JSON.stringify({
        ...data,
        date: data.date.toISOString(),
    })) as Prisma.InputJsonValue;
}

function buildInvoiceData(
    order: InvoiceOrder,
    invoiceNumber: string,
    issuedAt: Date,
    settings: Record<string, string>,
    options: { displayMode?: string | null; payments?: InvoicePaymentLine[] } = {},
): InvoiceData {
    if (order.customerTaxId) {
        validateConfiguredFiscalTaxId(order.customerTaxId, settings, 'La identificación tributaria del cliente');
    }
    const itemSubtotal = order.items.reduce(
        (sum, item, index) => sum + finiteNumber(item.subtotal, `items[${index}].subtotal`),
        0
    );
    const discount = finiteNumber(order.discount, 'discount');
    const subtotal = Math.max(0, itemSubtotal - discount);
    const tax = finiteNumber(order.tax, 'tax');
    const tipAmount = finiteNumber(order.tipAmount, 'tipAmount');
    const configuredTaxRate = Number.parseFloat(settings.tax_rate || settings.taxRate || '');
    const defaultTaxRate = Number(DEFAULT_COMPANY_SETTINGS.tax_rate);
    const configuredTipRate = Number.parseFloat(settings.tipRate || '0');

    const data: InvoiceData = {
        orderId: order.id,
        customerName: order.customerName || 'Consumidor Final',
        customerRuc: order.customerTaxId || undefined,
        customerTaxIdType: order.customerTaxIdType || undefined,
        customerFiscalAddress: order.customerFiscalAddress || undefined,
        customerEmail: order.customerEmail || undefined,
        customerPhone: order.customerPhone || undefined,
        // Kitchen-voided rows stay on the order with quantity 0 for audit and
        // KDS display only; fiscal documents list billable lines.
        items: order.items.filter((item) => item.quantity > 0).map((item) => ({
            orderItemId: item.id,
            name: item.menuItem.name,
            quantity: item.quantity,
            price: finiteNumber(item.price, 'item.price'),
            subtotal: finiteNumber(item.subtotal, 'item.subtotal'),
            ...(moneyCents(Number(item.promotionDiscount ?? 0)) > 0
                ? { discount: finiteNumber(item.promotionDiscount, 'item.promotionDiscount') }
                : {}),
        })),
        grossSubtotal: itemSubtotal,
        discount,
        subtotal,
        tax,
        tipAmount,
        tipRatePercent: tipAmount > 0 && subtotal > 0
            ? Math.round((tipAmount / subtotal) * 10000) / 100
            : (Number.isFinite(configuredTipRate) ? configuredTipRate : 0),
        total: finiteNumber(order.total, 'total'),
        branchName: order.branch.name,
        branchAddress: order.branch.address ?? undefined,
        branchPhone: order.branch.phone ?? undefined,
        companyName: order.branch.company.name,
        companyRuc: order.branch.company.ruc ?? undefined,
        date: issuedAt,
        invoiceNumber,
        taxRatePercent: subtotal > 0
            ? Math.round((tax / subtotal) * 10000) / 100
            : (Number.isFinite(configuredTaxRate) && configuredTaxRate >= 0
                ? configuredTaxRate
                : defaultTaxRate),
        currencySymbol: settings.currency_symbol?.trim() || DEFAULT_COMPANY_SETTINGS.currency_symbol,
    };
    if (options.displayMode === 'SUMMARY') {
        data.displayMode = 'SUMMARY';
        data.summaryLabel = SUMMARY_LINE_LABEL;
    }
    if (options.payments) data.payments = options.payments;
    assertInvoiceReconciles(data, 'Order fiscal');
    return data;
}

type PaymentForInvoice = {
    amount: unknown;
    methodType: string;
    payerName: string | null;
    paymentMethod?: { name: string } | null;
};

function toInvoicePayments(payments: PaymentForInvoice[] | undefined): InvoicePaymentLine[] {
    return (payments || []).map((payment) => ({
        methodName: payment.paymentMethod?.name || payment.methodType,
        methodType: payment.methodType,
        amount: Math.round(Number(payment.amount) * 100) / 100,
        ...(payment.payerName?.trim() ? { payerName: payment.payerName.trim() } : {}),
    }));
}

const issueOrderInclude = {
    ...invoiceOrderInclude,
    payments: {
        where: { status: 'ACTIVE' },
        orderBy: { id: 'asc' },
        include: { paymentMethod: { select: { name: true } } },
    },
    splitPlan: { select: { id: true, strategy: true, payers: true } },
} satisfies Prisma.OrderInclude;

type IssueOrder = Prisma.OrderGetPayload<{ include: typeof issueOrderInclude }>;

/** Per-diner invoice payload built from an allocation slice of the order. */
export function buildSplitInvoiceData(
    order: IssueOrder,
    plan: SplitPlanInput,
    index: number,
    invoiceNumber: string,
    issuedAt: Date,
    settings: Record<string, string>,
    splitInvoiceId?: number,
): InvoiceData {
    // The order-level payload validates the order and supplies the issuer
    // header and nominal tax/tip rates; it is never persisted for split orders.
    const orderInvoice = buildInvoiceData({ ...order, customerTaxId: null }, invoiceNumber, issuedAt, settings);
    const allocation = allocateSplitInvoices({
        total: Number(order.total),
        discount: Number(order.discount),
        tax: Number(order.tax),
        tipAmount: Number(order.tipAmount),
        items: order.items.filter((item) => item.quantity > 0).map((item) => ({
            id: item.id,
            name: item.menuItem.name,
            quantity: item.quantity,
            price: Number(item.price),
            subtotal: Number(item.subtotal),
            promotionDiscount: Number(item.promotionDiscount ?? 0),
        })),
    }, plan)[index];
    const payer = plan.payers[index];
    if (payer.customerTaxId) {
        validateConfiguredFiscalTaxId(payer.customerTaxId, settings, 'La identificación tributaria del comensal');
    }
    const identity = normalizePayerIdentity(payer.payerName);
    const displayMode: InvoiceDisplayMode = allocation.synthetic ? 'SUMMARY' : (payer.displayMode || 'DETAILED');
    const data: InvoiceData = {
        orderId: order.id,
        customerName: payer.customerName || payer.payerName,
        customerRuc: payer.customerTaxId || undefined,
        customerTaxIdType: payer.customerTaxId ? payer.customerTaxIdType || undefined : undefined,
        items: allocation.items,
        grossSubtotal: allocation.grossSubtotal,
        discount: allocation.discount,
        subtotal: allocation.subtotal,
        tax: allocation.tax,
        tipAmount: allocation.tipAmount,
        // Nominal rates are the order's; per-diner amounts are allocations.
        tipRatePercent: orderInvoice.tipRatePercent,
        total: allocation.total,
        branchName: orderInvoice.branchName,
        branchAddress: orderInvoice.branchAddress,
        branchPhone: orderInvoice.branchPhone,
        companyName: orderInvoice.companyName,
        companyRuc: orderInvoice.companyRuc,
        date: issuedAt,
        invoiceNumber,
        taxRatePercent: orderInvoice.taxRatePercent,
        currencySymbol: orderInvoice.currencySymbol,
        ...(displayMode === 'SUMMARY' ? { displayMode, summaryLabel: SUMMARY_LINE_LABEL } : { displayMode }),
        payments: toInvoicePayments(order.payments.filter((payment) => normalizePayerIdentity(payment.payerName) === identity)),
        ...(splitInvoiceId !== undefined ? { splitInvoiceId } : {}),
        payerName: payer.payerName,
        splitIndex: index + 1,
        splitCount: plan.payers.length,
    };
    assertInvoiceReconciles(data, 'Split invoice');
    return data;
}

async function nextInvoiceNumber(tx: Prisma.TransactionClient, companyId: number, branchId: number): Promise<string> {
    await tx.invoiceSequence.upsert({
        where: { companyId_branchId: { companyId, branchId } },
        update: {},
        create: { companyId, branchId, lastNumber: 0 },
    });
    const sequence = await tx.invoiceSequence.update({
        where: { companyId_branchId: { companyId, branchId } },
        data: { lastNumber: { increment: 1 } },
    });
    return `FAC-${branchId}-${sequence.lastNumber.toString().padStart(6, '0')}`;
}

/** Normalizes the editable invoice header fields. `undefined` = unchanged. */
export function normalizeInvoiceDetails(input: InvoiceDetailsInput, settings: Record<string, string>) {
    const text = (value: unknown, field: string, max: number): string | null | undefined => {
        if (value === undefined) return undefined;
        if (value === null) return null;
        if (typeof value !== 'string') throw new InvoiceDetailsError(`${field} debe ser texto`);
        const trimmed = value.trim();
        if (trimmed.length > max) throw new InvoiceDetailsError(`${field} es demasiado largo`);
        return trimmed || null;
    };
    const source = input && typeof input === 'object' ? input : {};
    const customerName = text(source.customerName, 'El nombre del cliente', 191);
    const customerTaxId = text(source.customerTaxId, 'El RUC del cliente', 100);
    const customerTaxIdType = text(source.customerTaxIdType, 'El tipo de identificación', 50);
    let displayMode: InvoiceDisplayMode | undefined;
    try {
        displayMode = normalizeDisplayMode(source.displayMode);
    } catch (error) {
        throw new InvoiceDetailsError(error instanceof Error ? error.message : 'displayMode inválido');
    }
    if (customerTaxId) {
        try {
            validateConfiguredFiscalTaxId(customerTaxId, settings, 'La identificación tributaria del cliente');
        } catch (error) {
            throw new InvoiceDetailsError(error instanceof Error ? error.message : 'RUC inválido');
        }
    }
    if (customerName === undefined && customerTaxId === undefined && customerTaxIdType === undefined && displayMode === undefined) {
        throw new InvoiceDetailsError('No hay datos de factura para modificar');
    }
    return { customerName, customerTaxId, customerTaxIdType, displayMode };
}

type NormalizedInvoiceDetails = ReturnType<typeof normalizeInvoiceDetails>;

/** Applies only the header fields; amounts, lines and number never change. */
export function amendInvoiceSnapshot(current: InvoiceData, details: NormalizedInvoiceDetails): InvoiceData {
    const next: InvoiceData = { ...current };
    if (details.customerName !== undefined) {
        // A per-diner invoice without a fiscal name goes back to the diner's name.
        next.customerName = details.customerName || current.payerName || 'Consumidor Final';
    }
    if (details.customerTaxId !== undefined) {
        next.customerRuc = details.customerTaxId || undefined;
    }
    if (details.customerTaxIdType !== undefined) {
        next.customerTaxIdType = details.customerTaxIdType || undefined;
    }
    if (!next.customerRuc) next.customerTaxIdType = undefined;
    if (details.displayMode !== undefined) {
        // Synthetic per-diner lines (evenly/by-amount: no orderItemId) are
        // always summarized. Only split invoices: legacy order snapshots may
        // also lack orderItemId and must stay printable in detail.
        const synthetic = current.splitIndex !== undefined
            && current.items.every((item) => item.orderItemId === undefined);
        if (synthetic || details.displayMode === 'SUMMARY') {
            next.displayMode = 'SUMMARY';
            next.summaryLabel = current.summaryLabel || SUMMARY_LINE_LABEL;
        } else {
            delete next.displayMode;
            delete next.summaryLabel;
        }
    }
    assertInvoiceReconciles(next, 'Invoice snapshot');
    return next;
}

function invoiceHeaderAudit(data: InvoiceData) {
    return {
        customerName: data.customerName ?? null,
        customerRuc: data.customerRuc ?? null,
        customerTaxIdType: data.customerTaxIdType ?? null,
        displayMode: data.displayMode ?? 'DETAILED',
    };
}


export class InvoiceService {
    /**
     * Freezes the payable account without consuming the fiscal sequence.
     * Replays return the same immutable snapshot; the real invoice is issued
     * only after the order reaches PAID.
     */
    static async generatePreInvoice(orderId: number, companyId: number, actorUserId: number): Promise<InvoiceData> {
        if (!Number.isInteger(actorUserId) || actorUserId <= 0) {
            throw new Error('Invalid invoice actor');
        }
        const candidate = await prisma.order.findFirst({
            where: { id: orderId, companyId },
            select: { id: true, tableId: true },
        });
        if (!candidate) throw new Error('Order not found or unauthorized');
        const candidateTableId = candidate.tableId ?? null;
        const settings = await SettingService.getAll(companyId);

        return transactionWithP2034Retry(async (tx) => {
            if (candidateTableId !== null) {
                const lockedTable = await tx.$queryRaw<Array<{ id: number }>>`
                    SELECT \`id\` FROM \`Table\`
                    WHERE \`id\` = ${candidateTableId} AND \`companyId\` = ${companyId}
                    FOR UPDATE`;
                if (lockedTable.length === 0) {
                    throw new Error('La mesa asociada a la orden ya no está disponible');
                }
            }

            const lockedOrder = await tx.$queryRaw<Array<{ id: number }>>`
                SELECT \`id\` FROM \`Order\`
                WHERE \`id\` = ${orderId} AND \`companyId\` = ${companyId}
                FOR UPDATE`;
            if (lockedOrder.length === 0) throw new Error('Order not found or unauthorized');

            const order = await tx.order.findUnique({
                where: { id: orderId },
                include: invoiceOrderInclude,
            });
            if (!order || order.companyId !== companyId) {
                throw new Error('Order not found or unauthorized');
            }
            if ((order.tableId ?? null) !== candidateTableId) {
                throw new Error('La mesa asociada a la orden cambió durante la emisión; vuelva a intentarlo');
            }
            const actor = await tx.user.findFirst({
                where: { id: actorUserId, companyId, status: 'ACTIVE' },
                select: { id: true },
            });
            if (!actor) throw new Error('Invalid invoice actor for this company');
            if (order.invoiceSnapshot !== null || order.invoiceNumber) {
                throw new Error('La factura fiscal ya fue emitida; use la opción de reimpresión');
            }

            if (order.preInvoiceSnapshot !== null) {
                if (!order.preInvoicedAt) {
                    throw new Error('Pre-invoice snapshot exists without an issuance timestamp');
                }
                const persisted = deserializeInvoiceSnapshot(order.preInvoiceSnapshot);
                if (persisted.orderId !== order.id || persisted.invoiceNumber !== `PREF-ORD-${order.id}`) {
                    throw new Error('Pre-invoice snapshot does not match its order');
                }
                if (order.tableId) {
                    await reconcileTableGroupForTable(
                        tx,
                        companyId,
                        order.tableId,
                        actor.id,
                        `Prefactura de orden ${order.id} reimpresa; cuenta pendiente de pago`,
                    );
                }
                return persisted;
            }
            if (order.preInvoicedAt) {
                throw new Error('Pre-invoice timestamp exists without a snapshot');
            }

            const totalCents = Math.round(finiteNumber(order.total, 'total') * 100);
            if (
                order.status === 'CANCELLED'
                || order.financialStatus === 'PAID'
                || totalCents <= 0
                || !order.items.some((item) => Number(item.quantity) !== 0)
            ) {
                throw new Error('Solo se puede emitir una prefactura para una orden activa, pendiente de pago, con productos y total mayor a cero');
            }

            // Claim the promotion use now (atomic, limit-respecting) so the
            // account can always be settled even across partial payments.
            await reservePromotionUsageForOrder(tx, {
                companyId,
                orderId: order.id,
                discountCode: order.discountCode,
                userId: actor.id,
            });

            const preInvoicedAt = new Date();
            const preInvoice = buildInvoiceData(
                order,
                `PREF-ORD-${order.id}`,
                preInvoicedAt,
                settings,
            );
            await tx.order.update({
                where: { id: order.id },
                data: {
                    preInvoicedAt,
                    preInvoiceSnapshot: serializeInvoiceSnapshot(preInvoice),
                },
            });
            await tx.auditLog.create({
                data: {
                    companyId,
                    entityType: 'Order',
                    entityId: order.id,
                    action: 'PRE_INVOICE_ISSUED',
                    userId: actor.id,
                    details: {
                        reference: preInvoice.invoiceNumber,
                        financialStatus: order.financialStatus,
                        tableId: order.tableId,
                    },
                },
            });
            if (order.tableId) {
                await reconcileTableGroupForTable(
                    tx,
                    companyId,
                    order.tableId,
                    actor.id,
                    `Prefactura de orden ${order.id} emitida; cuenta pendiente de pago`,
                );
            }
            return preInvoice;
        });
    }

    /**
     * Reopens a non-fiscal prefactura so late additions can be included in the
     * same commercial order. Fiscal invoices and any account with payments are
     * intentionally outside this counterflow.
     */
    static async reversePreInvoice(
        orderId: number,
        companyId: number,
        actorUserId: number,
        reasonInput: unknown,
    ) {
        if (!Number.isInteger(actorUserId) || actorUserId <= 0) {
            throw new Error('Invalid invoice actor');
        }
        const reason = typeof reasonInput === 'string' ? reasonInput.trim() : '';
        if (reason.length < 3 || reason.length > 500) {
            throw new Error('El motivo para revertir la prefactura debe tener entre 3 y 500 caracteres');
        }
        const candidate = await prisma.order.findFirst({
            where: { id: orderId, companyId },
            select: { id: true, tableId: true },
        });
        if (!candidate) throw new Error('Order not found or unauthorized');
        const candidateTableId = candidate.tableId ?? null;

        return transactionWithP2034Retry(async (tx) => {
            if (candidateTableId !== null) {
                const lockedTable = await tx.$queryRaw<Array<{ id: number }>>`
                    SELECT \`id\` FROM \`Table\`
                    WHERE \`id\` = ${candidateTableId} AND \`companyId\` = ${companyId}
                    FOR UPDATE`;
                if (lockedTable.length === 0) {
                    throw new Error('La mesa asociada a la orden ya no está disponible');
                }
            }
            const lockedOrder = await tx.$queryRaw<Array<{ id: number }>>`
                SELECT \`id\` FROM \`Order\`
                WHERE \`id\` = ${orderId} AND \`companyId\` = ${companyId}
                FOR UPDATE`;
            if (lockedOrder.length === 0) throw new Error('Order not found or unauthorized');

            const order = await tx.order.findUnique({
                where: { id: orderId },
                select: {
                    id: true,
                    companyId: true,
                    tableId: true,
                    status: true,
                    financialStatus: true,
                    preInvoicedAt: true,
                    preInvoiceSnapshot: true,
                    discountCode: true,
                    invoiceNumber: true,
                    invoicedAt: true,
                    invoiceSnapshot: true,
                    invoiceFiscalStatus: true,
                    payments: {
                        where: { status: 'ACTIVE' },
                        select: { id: true },
                    },
                    splitPlan: { select: { id: true } },
                    splitInvoices: { select: { id: true }, take: 1 },
                },
            });
            if (!order || order.companyId !== companyId) {
                throw new Error('Order not found or unauthorized');
            }
            if ((order.tableId ?? null) !== candidateTableId) {
                throw new Error('La mesa asociada a la orden cambió durante la reversión; vuelva a intentarlo');
            }
            const actor = await tx.user.findFirst({
                where: { id: actorUserId, companyId, status: 'ACTIVE' },
                select: { id: true },
            });
            if (!actor) throw new Error('Invalid invoice actor for this company');
            if (order.invoiceNumber || order.invoicedAt || order.invoiceSnapshot !== null) {
                throw new Error('La factura fiscal ya fue emitida y la prefactura no puede revertirse');
            }
            if (!order.preInvoicedAt || order.preInvoiceSnapshot === null) {
                throw new Error('La orden no tiene una prefactura emitida para revertir');
            }
            if (
                order.status === 'CANCELLED'
                || order.financialStatus !== 'UNPAID'
                || order.payments.length > 0
            ) {
                throw new Error('La prefactura solo puede revertirse antes de registrar cualquier pago');
            }

            if ((order.splitInvoices?.length ?? 0) > 0 || order.invoiceFiscalStatus === 'SPLIT') {
                throw new Error('La factura fiscal ya fue emitida por comensal y la prefactura no puede revertirse');
            }

            const previous = deserializeInvoiceSnapshot(order.preInvoiceSnapshot);
            const reversedAt = new Date();
            if (order.splitPlan) {
                // The plan was validated against the frozen account; a reopened
                // account must be split again.
                await tx.orderSplitPlan.deleteMany({ where: { orderId: order.id } });
            }
            await tx.order.update({
                where: { id: order.id },
                data: {
                    preInvoicedAt: null,
                    preInvoiceSnapshot: Prisma.DbNull,
                },
            });
            // discountCode cannot change while pre-invoiced, so an order
            // without a code never holds a reservation.
            if (order.discountCode) {
                await releasePromotionReservationForOrder(tx, {
                    companyId,
                    orderId: order.id,
                    userId: actor.id,
                    reason: 'Prefactura revertida',
                });
            }
            await tx.auditLog.create({
                data: {
                    companyId,
                    entityType: 'Order',
                    entityId: order.id,
                    action: 'PRE_INVOICE_REVERSED',
                    userId: actor.id,
                    details: {
                        reference: previous.invoiceNumber,
                        reason,
                        reversedAt: reversedAt.toISOString(),
                        tableId: order.tableId,
                    },
                },
            });
            if (order.tableId) {
                await reconcileTableGroupForTable(
                    tx,
                    companyId,
                    order.tableId,
                    actor.id,
                    `Prefactura de orden ${order.id} revertida para agregar productos`,
                );
            }
            return {
                orderId: order.id,
                preInvoicedAt: null,
                reversedAt,
                reason,
            };
        });
    }

    /**
     * Issues once under the shared Table -> Order lock order and persists the
     * exact rendering payload together with the fiscal number. Concurrent
     * retries return the first snapshot and never consume another sequence.
     */
    static async generateInvoice(orderId: number, companyId: number, actorUserId: number): Promise<InvoiceData> {
        if (!Number.isInteger(actorUserId) || actorUserId <= 0) {
            throw new Error('Invalid invoice actor');
        }
        // Preflight outside the transaction avoids creating a repeatable-read
        // snapshot before the locking reads below.
        const candidate = await prisma.order.findFirst({
            where: { id: orderId, companyId },
            select: { id: true, tableId: true },
        });
        if (!candidate) throw new Error('Order not found or unauthorized');
        const candidateTableId = candidate.tableId ?? null;
        const settings = await SettingService.getAll(companyId);

        return transactionWithP2034Retry(async (tx) => {
            // Every table/order mutation follows the Table -> Order lock order
            // used by order creation.
            if (candidateTableId !== null) {
                const lockedTable = await tx.$queryRaw<Array<{ id: number }>>`
                    SELECT \`id\` FROM \`Table\`
                    WHERE \`id\` = ${candidateTableId} AND \`companyId\` = ${companyId}
                    FOR UPDATE`;
                if (lockedTable.length === 0) {
                    throw new Error('La mesa asociada a la orden ya no está disponible');
                }
            }

            const lockedOrder = await tx.$queryRaw<Array<{ id: number }>>`
                SELECT \`id\` FROM \`Order\`
                WHERE \`id\` = ${orderId} AND \`companyId\` = ${companyId}
                FOR UPDATE`;
            if (lockedOrder.length === 0) throw new Error('Order not found or unauthorized');

            const order = await tx.order.findUnique({
                where: { id: orderId },
                include: issueOrderInclude,
            });
            if (!order || order.companyId !== companyId) {
                throw new Error('Order not found or unauthorized');
            }
            if ((order.tableId ?? null) !== candidateTableId) {
                throw new Error('La mesa asociada a la orden cambió durante la emisión; vuelva a intentarlo');
            }
            const actor = await tx.user.findFirst({
                where: { id: actorUserId, companyId, status: 'ACTIVE' },
                select: { id: true },
            });
            if (!actor) throw new Error('Invalid invoice actor for this company');

            if (order.invoiceSnapshot === null && order.invoiceFiscalStatus === 'SPLIT') {
                // Per-diner invoicing replaces the order invoice entirely.
                throw new Error(SPLIT_ORDER_BLOCK_MESSAGE);
            }

            if (order.invoiceSnapshot !== null) {
                if (!order.invoiceNumber) throw new Error('Invoice snapshot exists without an invoice number');
                const persisted = deserializeInvoiceSnapshot(order.invoiceSnapshot);
                if (persisted.orderId !== order.id || persisted.invoiceNumber !== order.invoiceNumber) {
                    throw new Error('Invoice snapshot does not match its order');
                }
                if (order.tableId) {
                    await reconcileTableGroupForTable(
                        tx,
                        companyId,
                        order.tableId,
                        actor.id,
                        `Factura ${order.invoiceNumber} ya emitida; cuenta de mesa conciliada sin liberarla antes del pago`,
                    );
                }
                return persisted;
            }

            // Fiscal issuance is not a pricing operation. Recomputing with the
            // current company settings would rewrite a historical/possibly paid
            // sale when tax policy changed. buildInvoiceData validates the
            // persisted line, discount, tax, tip and total snapshot and fails
            // closed if upstream pricing did not leave them reconciled.
            const totalCents = Math.round(finiteNumber(order.total, 'total') * 100);
            if (order.status === 'CANCELLED' || totalCents <= 0 || !order.items.some((item) => Number(item.quantity) !== 0)) {
                throw new Error('Solo se puede emitir una factura para una orden activa, con productos y total mayor a cero');
            }
            if (order.financialStatus !== 'PAID') {
                throw new Error('La factura fiscal original solo se emite después del pago total');
            }
            if (order.splitPlan && !order.invoiceNumber) {
                const splitIssued = await tx.splitInvoice.count({ where: { orderId: order.id } });
                if (splitIssued > 0 || splitPlanMatchesPayments(parseStoredSplitPlan(order.splitPlan), order.payments)) {
                    throw new Error(SPLIT_ORDER_BLOCK_MESSAGE);
                }
                // Orphan plan: the order was settled without per-diner legs.
                await tx.orderSplitPlan.deleteMany({ where: { orderId: order.id } });
                await tx.auditLog.create({
                    data: {
                        companyId,
                        entityType: 'Order',
                        entityId: order.id,
                        action: 'SPLIT_PLAN_DISCARDED',
                        userId: actor.id,
                        details: { reason: 'Pagos sin comensal del plan; se emite la factura de la orden' },
                    },
                });
            }

            let invoiceNumber = order.invoiceNumber;
            const issuedAt = order.invoicedAt ?? new Date();
            if (!invoiceNumber) {
                invoiceNumber = await nextInvoiceNumber(tx, companyId, order.branchId);
            }

            const invoiceData = buildInvoiceData(order, invoiceNumber, issuedAt, settings, {
                displayMode: order.invoiceDisplayMode,
                payments: order.payments ? toInvoicePayments(order.payments) : undefined,
            });
            await tx.order.update({
                where: { id: order.id },
                data: {
                    invoiceNumber,
                    invoicedAt: issuedAt,
                    invoiceSnapshot: serializeInvoiceSnapshot(invoiceData),
                    invoiceFiscalStatus: 'ISSUED',
                },
            });
            await tx.auditLog.create({
                data: {
                    companyId,
                    entityType: 'Order',
                    entityId: order.id,
                    action: 'INVOICE_ISSUED',
                    userId: actor.id,
                    details: {
                        invoiceNumber,
                        previousStatus: order.status,
                        financialStatus: order.financialStatus,
                        tableId: order.tableId,
                    },
                },
            });
            if (order.tableId) {
                await reconcileTableGroupForTable(
                    tx,
                    companyId,
                    order.tableId,
                    actor.id,
                    `Factura ${invoiceNumber} emitida; cuenta pendiente de pago`,
                );
            }
            return invoiceData;
        });
    }

    /**
     * Paginated fiscal invoice history: order invoices (`kind: 'ORDER'`) and
     * per-diner invoices (`kind: 'SPLIT'`) merged by issue date. `search`
     * matches invoice number, customer name or customer tax id (NIT/RUC), and
     * the diner name for SPLIT rows. Totals cover both the returned page and
     * the whole filtered set so the UI never extrapolates revenue from a page.
     */
    static async listInvoices(companyId: number, filters: InvoiceListFilters = {}) {
        const where: Prisma.OrderWhereInput = { companyId, invoiceNumber: { not: null } };
        const splitWhere: Prisma.SplitInvoiceWhereInput = { companyId };
        if (filters.branchId) {
            where.branchId = filters.branchId;
            splitWhere.branchId = filters.branchId;
        }
        if (filters.startDate || filters.endDate) {
            const range = {
                ...(filters.startDate ? { gte: filters.startDate } : {}),
                ...(filters.endDate ? { lte: filters.endDate } : {}),
            };
            where.invoicedAt = range;
            splitWhere.invoicedAt = range;
        }
        const search = filters.search?.trim().slice(0, 100);
        if (search) {
            where.OR = [
                { invoiceNumber: { contains: search } },
                { customerName: { contains: search } },
                { customerTaxId: { contains: search } },
            ];
            splitWhere.OR = [
                { invoiceNumber: { contains: search } },
                { customerName: { contains: search } },
                { customerTaxId: { contains: search } },
                { payerName: { contains: search } },
            ];
        }

        const page = Number.isInteger(filters.page) && filters.page! > 0 ? filters.page! : 1;
        const limit = Math.min(Number.isInteger(filters.limit) && filters.limit! > 0 ? filters.limit! : 20, 200);
        const offset = (page - 1) * limit;

        // Page keys over both tables, same order the UI shows.
        const like = search ? `%${search.replace(/[\\%_]/g, (c) => `\\${c}`)}%` : null;
        const orderConditions: Prisma.Sql[] = [Prisma.sql`o.\`companyId\` = ${companyId}`, Prisma.sql`o.\`invoiceNumber\` IS NOT NULL`];
        const splitConditions: Prisma.Sql[] = [Prisma.sql`s.\`companyId\` = ${companyId}`];
        if (filters.branchId) {
            orderConditions.push(Prisma.sql`o.\`branchId\` = ${filters.branchId}`);
            splitConditions.push(Prisma.sql`s.\`branchId\` = ${filters.branchId}`);
        }
        if (filters.startDate) {
            orderConditions.push(Prisma.sql`o.\`invoicedAt\` >= ${filters.startDate}`);
            splitConditions.push(Prisma.sql`s.\`invoicedAt\` >= ${filters.startDate}`);
        }
        if (filters.endDate) {
            orderConditions.push(Prisma.sql`o.\`invoicedAt\` <= ${filters.endDate}`);
            splitConditions.push(Prisma.sql`s.\`invoicedAt\` <= ${filters.endDate}`);
        }
        if (like) {
            orderConditions.push(Prisma.sql`(o.\`invoiceNumber\` LIKE ${like} OR o.\`customerName\` LIKE ${like} OR o.\`customerTaxId\` LIKE ${like})`);
            splitConditions.push(Prisma.sql`(s.\`invoiceNumber\` LIKE ${like} OR s.\`customerName\` LIKE ${like} OR s.\`customerTaxId\` LIKE ${like} OR s.\`payerName\` LIKE ${like})`);
        }

        const [keys, orderCount, splitCount, aggregate, cancelledAggregate, splitAggregate, splitCancelledAggregate] = await Promise.all([
            prisma.$queryRaw<Array<{ kind: string; id: number | bigint }>>`
                SELECT u.kind, u.id FROM (
                    SELECT 'ORDER' AS kind, o.\`id\` AS id, o.\`invoicedAt\` AS invoicedAt
                    FROM \`Order\` o WHERE ${Prisma.join(orderConditions, ' AND ')}
                    UNION ALL
                    SELECT 'SPLIT' AS kind, s.\`id\` AS id, s.\`invoicedAt\` AS invoicedAt
                    FROM \`SplitInvoice\` s WHERE ${Prisma.join(splitConditions, ' AND ')}
                ) u
                ORDER BY u.invoicedAt DESC, u.id DESC
                LIMIT ${limit} OFFSET ${offset}`,
            prisma.order.count({ where }),
            prisma.splitInvoice.count({ where: splitWhere }),
            prisma.order.aggregate({ where, _sum: { total: true } }),
            prisma.order.aggregate({ where: { AND: [where, { invoiceFiscalStatus: 'CANCELLED' }] }, _sum: { total: true } }),
            prisma.splitInvoice.aggregate({ where: splitWhere, _sum: { total: true } }),
            prisma.splitInvoice.aggregate({ where: { AND: [splitWhere, { fiscalStatus: 'CANCELLED' }] }, _sum: { total: true } }),
        ]);

        const orderIds = keys.filter((key) => key.kind === 'ORDER').map((key) => Number(key.id));
        const splitIds = keys.filter((key) => key.kind === 'SPLIT').map((key) => Number(key.id));
        const listOrderInclude = {
            branch: { select: { id: true, name: true, code: true } },
            user: { select: { id: true, name: true } },
            payments: { include: { paymentMethod: { select: { id: true, name: true } } } },
        } satisfies Prisma.OrderInclude;
        const [orderRows, splitRows] = await Promise.all([
            orderIds.length === 0 ? [] : prisma.order.findMany({
                where: { id: { in: orderIds }, companyId },
                include: {
                    ...listOrderInclude,
                    fiscalCreditNotes: {
                        select: { id: true, number: true, status: true, issuedAt: true },
                        orderBy: [{ issuedAt: 'desc' }, { id: 'desc' }],
                        take: 1
                    },
                    fiscalInvoiceCancellation: { select: { id: true, cancelledAt: true, reason: true } }
                },
            }),
            splitIds.length === 0 ? [] : prisma.splitInvoice.findMany({
                where: { id: { in: splitIds }, companyId },
                include: {
                    order: { include: listOrderInclude },
                    cancelledBy: { select: { id: true, name: true } },
                },
            }),
        ]);
        const splitCountByOrder = new Map<number, number>();
        if (splitRows.length > 0) {
            const plans = await prisma.orderSplitPlan.findMany({
                where: { orderId: { in: Array.from(new Set(splitRows.map((row) => row.orderId))) }, companyId },
                select: { orderId: true, payers: true },
            });
            for (const plan of plans) {
                splitCountByOrder.set(plan.orderId, Array.isArray(plan.payers) ? plan.payers.length : 0);
            }
        }

        const orderById = new Map(orderRows.map(({ fiscalCreditNotes, ...order }) => [order.id, {
            ...order,
            kind: 'ORDER' as const,
            orderId: order.id,
            splitInvoiceId: null,
            payerName: null,
            fiscalStatus: order.invoiceFiscalStatus,
            fiscalCreditNote: fiscalCreditNotes[0] || null,
        }]));
        const splitById = new Map(splitRows.map((row) => {
            const identity = normalizePayerIdentity(row.payerName);
            const { order } = row;
            return [row.id, {
                ...order,
                kind: 'SPLIT' as const,
                id: order.id,
                orderId: order.id,
                splitInvoiceId: row.id,
                payerName: row.payerName,
                splitIndex: row.splitIndex,
                splitCount: splitCountByOrder.get(order.id) ?? null,
                fiscalStatus: row.fiscalStatus,
                invoiceFiscalStatus: row.fiscalStatus,
                invoiceNumber: row.invoiceNumber,
                invoicedAt: row.invoicedAt,
                total: row.total,
                customerName: row.customerName,
                customerTaxId: row.customerTaxId,
                payments: order.payments.filter((payment) => normalizePayerIdentity(payment.payerName) === identity),
                fiscalCreditNote: null,
                fiscalInvoiceCancellation: row.fiscalStatus === 'CANCELLED'
                    ? { id: null, cancelledAt: row.cancelledAt, reason: row.cancellationReason, cancelledBy: row.cancelledBy }
                    : null,
            }];
        }));
        const data = keys
            .map((key) => key.kind === 'ORDER' ? orderById.get(Number(key.id)) : splitById.get(Number(key.id)))
            .filter((row): row is NonNullable<typeof row> => row !== undefined);

        const total = orderCount + splitCount;
        const pageTotal = data.reduce((sum, row) => sum.add(new Prisma.Decimal(row.total)), new Prisma.Decimal(0));
        const aggregateTotal = new Prisma.Decimal(aggregate._sum.total ?? 0).add(new Prisma.Decimal(splitAggregate._sum.total ?? 0));
        const cancelledTotal = new Prisma.Decimal(cancelledAggregate._sum.total ?? 0)
            .add(new Prisma.Decimal(splitCancelledAggregate._sum.total ?? 0));

        return {
            data,
            pagination: { page, limit, total, totalPages: Math.max(1, Math.ceil(total / limit)) },
            totals: {
                pageTotal: pageTotal.toNumber(),
                aggregateTotal: aggregateTotal.toNumber(),
                // Fiscally cancelled invoices are listed but are not revenue.
                aggregateNetTotal: aggregateTotal.sub(cancelledTotal).toNumber(),
            }
        };
    }

    /** Pure read. It never assigns a number or reconstructs mutable data. */
    static async getInvoice(orderId: number, companyId: number): Promise<InvoiceData> {
        const order = await prisma.order.findFirst({
            where: { id: orderId, companyId },
            select: { id: true, invoiceNumber: true, invoiceSnapshot: true },
        });
        if (!order) throw new Error('Order not found');
        if (!order.invoiceNumber) throw new Error('Invoice not issued');
        if (order.invoiceSnapshot === null) throw new Error('Invoice snapshot not available');

        const invoice = deserializeInvoiceSnapshot(order.invoiceSnapshot);
        if (invoice.orderId !== order.id || invoice.invoiceNumber !== order.invoiceNumber) {
            throw new Error('Invoice snapshot does not match its order');
        }
        return invoice;
    }

    static async generateInvoicePDF(orderId: number, companyId: number): Promise<Buffer> {
        const data = await this.getInvoice(orderId, companyId);
        return renderInvoicePdf(data);
    }

    // ── Per-diner (split) invoices ────────────────────────────────────────

    /**
     * True when the order is invoiced per diner: it already has per-diner
     * invoices, or it has a split plan and every ACTIVE payment names one of
     * the plan's diners. Orphan plans fall back to the order invoice (which
     * discards the plan under the order lock).
     */
    static async shouldIssueSplit(orderId: number, companyId: number): Promise<boolean> {
        const [plan, invoice, payments] = await Promise.all([
            prisma.orderSplitPlan.findFirst({ where: { orderId, companyId }, select: { strategy: true, payers: true } }),
            prisma.splitInvoice.findFirst({ where: { orderId, companyId }, select: { id: true } }),
            prisma.payment.findMany({ where: { orderId, status: 'ACTIVE', order: { companyId } }, select: { payerName: true, amount: true } }),
        ]);
        if (invoice) return true;
        if (!plan) return false;
        return splitPlanMatchesPayments(parseStoredSplitPlan(plan), payments);
    }

    /**
     * Fiscal issuance after full payment: one order invoice, or N per-diner
     * invoices when the order has a split plan. Idempotent.
     */
    static async issueForPaidOrder(orderId: number, companyId: number, actorUserId: number): Promise<{
        fiscalInvoice: InvoiceData | null;
        fiscalInvoices: InvoiceData[];
    }> {
        if (await this.shouldIssueSplit(orderId, companyId)) {
            return { fiscalInvoice: null, fiscalInvoices: await this.issueSplitInvoices(orderId, companyId, actorUserId) };
        }
        return { fiscalInvoice: await this.generateInvoice(orderId, companyId, actorUserId), fiscalInvoices: [] };
    }

    /** Table -> Order locks (shared order), returning the order's table id candidate check. */
    private static async lockTableThenOrder(
        tx: Prisma.TransactionClient,
        companyId: number,
        orderId: number,
        candidateTableId: number | null,
    ) {
        if (candidateTableId !== null) {
            const lockedTable = await tx.$queryRaw<Array<{ id: number }>>`
                SELECT \`id\` FROM \`Table\`
                WHERE \`id\` = ${candidateTableId} AND \`companyId\` = ${companyId}
                FOR UPDATE`;
            if (lockedTable.length === 0) {
                throw new Error('La mesa asociada a la orden ya no está disponible');
            }
        }
        const lockedOrder = await tx.$queryRaw<Array<{ id: number }>>`
            SELECT \`id\` FROM \`Order\`
            WHERE \`id\` = ${orderId} AND \`companyId\` = ${companyId}
            FOR UPDATE`;
        if (lockedOrder.length === 0) throw new Error('Order not found or unauthorized');
    }

    /**
     * Issues one fiscal invoice per diner of the stored split plan, each with
     * its own number from the branch InvoiceSequence. Replays return the
     * ISSUED invoices; a diner whose invoice was cancelled gets a new one only
     * when the order is fully paid again.
     */
    static async issueSplitInvoices(orderId: number, companyId: number, actorUserId: number): Promise<InvoiceData[]> {
        if (!Number.isInteger(actorUserId) || actorUserId <= 0) {
            throw new Error('Invalid invoice actor');
        }
        const candidate = await prisma.order.findFirst({
            where: { id: orderId, companyId },
            select: { id: true, tableId: true },
        });
        if (!candidate) throw new Error('Order not found or unauthorized');
        const candidateTableId = candidate.tableId ?? null;
        const settings = await SettingService.getAll(companyId);

        return transactionWithP2034Retry(async (tx) => {
            await this.lockTableThenOrder(tx, companyId, orderId, candidateTableId);
            const order = await tx.order.findUnique({
                where: { id: orderId },
                include: issueOrderInclude,
            });
            if (!order || order.companyId !== companyId) {
                throw new Error('Order not found or unauthorized');
            }
            if ((order.tableId ?? null) !== candidateTableId) {
                throw new Error('La mesa asociada a la orden cambió durante la emisión; vuelva a intentarlo');
            }
            const actor = await tx.user.findFirst({
                where: { id: actorUserId, companyId, status: 'ACTIVE' },
                select: { id: true },
            });
            if (!actor) throw new Error('Invalid invoice actor for this company');
            if (order.invoiceNumber || order.invoiceSnapshot !== null) {
                throw new Error('La factura fiscal ya fue emitida para la orden completa; no puede facturarse por comensal');
            }
            if (!order.splitPlan) throw new Error('La orden no tiene un plan de división por comensal');
            const plan = parseStoredSplitPlan(order.splitPlan);

            const existing = await tx.splitInvoice.findMany({
                where: { orderId: order.id },
                orderBy: [{ splitIndex: 'asc' }, { id: 'asc' }],
                select: { splitIndex: true, fiscalStatus: true },
            });
            const issuedIndexes = new Set(existing.filter((row) => row.fiscalStatus === 'ISSUED').map((row) => row.splitIndex));
            const missing = plan.payers.map((_, index) => index + 1).filter((splitIndex) => !issuedIndexes.has(splitIndex));

            if (missing.length > 0) {
                const totalCents = Math.round(finiteNumber(order.total, 'total') * 100);
                if (order.status === 'CANCELLED' || totalCents <= 0 || !order.items.some((item) => Number(item.quantity) !== 0)) {
                    throw new Error('Solo se puede emitir una factura para una orden activa, con productos y total mayor a cero');
                }
                if (order.financialStatus !== 'PAID') {
                    if (existing.length === 0) {
                        throw new Error('La factura fiscal original solo se emite después del pago total');
                    }
                } else {
                    // Every diner must have paid exactly their share under their
                    // own name. This also guards the re-issue after a diner's
                    // invoice was cancelled: a new number is consumed only when
                    // that diner's payment was collected again.
                    if (!splitPlanMatchesPayments(plan, order.payments)) {
                        throw new Error(existing.length === 0
                            ? 'Los pagos no corresponden a los comensales del plan; emita la factura de la orden'
                            : 'Los pagos no corresponden a los comensales del plan; cobre al comensal pendiente con su nombre y monto exacto');
                    }
                    const issuedAt = new Date();
                    for (const splitIndex of missing) {
                        const invoiceNumber = await nextInvoiceNumber(tx, companyId, order.branchId);
                        const draft = buildSplitInvoiceData(order, plan, splitIndex - 1, invoiceNumber, issuedAt, settings);
                        const row = await tx.splitInvoice.create({
                            data: {
                                companyId,
                                branchId: order.branchId,
                                orderId: order.id,
                                splitIndex,
                                payerName: plan.payers[splitIndex - 1].payerName,
                                invoiceNumber,
                                invoicedAt: issuedAt,
                                total: draft.total,
                                customerName: draft.customerName ?? null,
                                customerTaxId: draft.customerRuc ?? null,
                                snapshot: serializeInvoiceSnapshot(draft),
                            },
                            select: { id: true },
                        });
                        await tx.splitInvoice.update({
                            where: { id: row.id },
                            data: { snapshot: serializeInvoiceSnapshot({ ...draft, splitInvoiceId: row.id }) },
                        });
                        await tx.auditLog.create({
                            data: {
                                companyId,
                                entityType: 'SplitInvoice',
                                entityId: row.id,
                                action: 'INVOICE_ISSUED',
                                userId: actor.id,
                                details: {
                                    invoiceNumber,
                                    orderId: order.id,
                                    payerName: draft.payerName ?? null,
                                    splitIndex,
                                    splitCount: plan.payers.length,
                                    total: draft.total,
                                },
                            },
                        });
                    }
                    await tx.order.update({
                        where: { id: order.id },
                        data: { invoiceFiscalStatus: 'SPLIT' },
                    });
                    if (order.tableId) {
                        await reconcileTableGroupForTable(
                            tx,
                            companyId,
                            order.tableId,
                            actor.id,
                            `Facturas por comensal de la orden ${order.id} emitidas`,
                        );
                    }
                }
            }

            const issued = await tx.splitInvoice.findMany({
                where: { orderId: order.id, fiscalStatus: 'ISSUED' },
                orderBy: [{ splitIndex: 'asc' }, { id: 'asc' }],
                select: { snapshot: true },
            });
            return issued.map((row) => deserializeInvoiceSnapshot(row.snapshot));
        });
    }

    private static toSplitInvoiceRecord(row: {
        id: number;
        orderId: number;
        branchId: number;
        splitIndex: number;
        payerName: string;
        invoiceNumber: string;
        invoicedAt: Date;
        total: Prisma.Decimal;
        fiscalStatus: string;
        cancelledAt: Date | null;
        cancellationReason: string | null;
        snapshot: Prisma.JsonValue;
    }) {
        const data = deserializeInvoiceSnapshot(row.snapshot);
        if (data.orderId !== row.orderId || data.invoiceNumber !== row.invoiceNumber) {
            throw new Error('Invoice snapshot does not match its split invoice');
        }
        return {
            id: row.id,
            splitInvoiceId: row.id,
            orderId: row.orderId,
            branchId: row.branchId,
            splitIndex: row.splitIndex,
            payerName: row.payerName,
            invoiceNumber: row.invoiceNumber,
            invoicedAt: row.invoicedAt,
            total: Number(row.total),
            fiscalStatus: row.fiscalStatus,
            cancelledAt: row.cancelledAt,
            cancellationReason: row.cancellationReason,
            data,
        };
    }

    static async listSplitInvoices(orderId: number, companyId: number) {
        const rows = await prisma.splitInvoice.findMany({
            where: { orderId, companyId },
            orderBy: [{ splitIndex: 'asc' }, { id: 'asc' }],
        });
        return rows.map((row) => this.toSplitInvoiceRecord(row));
    }

    static async getSplitInvoice(splitInvoiceId: number, companyId: number) {
        if (!Number.isInteger(splitInvoiceId) || splitInvoiceId <= 0) throw new Error('Split invoice not found');
        const row = await prisma.splitInvoice.findFirst({ where: { id: splitInvoiceId, companyId } });
        if (!row) throw new Error('Split invoice not found');
        return this.toSplitInvoiceRecord(row);
    }

    static async generateSplitInvoicePDF(splitInvoiceId: number, companyId: number) {
        const record = await this.getSplitInvoice(splitInvoiceId, companyId);
        return { branchId: record.branchId, pdf: renderInvoicePdf(record.data, { cancelled: record.fiscalStatus === 'CANCELLED' }) };
    }

    /**
     * Amends only the invoice header (customer name, RUC, type, display mode)
     * of an issued order invoice. Amounts, lines and number never change.
     */
    static async amendInvoiceDetails(orderId: number, companyId: number, actorUserId: number, input: InvoiceDetailsInput): Promise<InvoiceData> {
        const settings = await SettingService.getAll(companyId);
        const details = normalizeInvoiceDetails(input, settings);
        const candidate = await prisma.order.findFirst({ where: { id: orderId, companyId }, select: { tableId: true } });
        if (!candidate) throw new Error('Order not found or unauthorized');
        const candidateTableId = candidate.tableId ?? null;

        return transactionWithP2034Retry(async (tx) => {
            await this.lockTableThenOrder(tx, companyId, orderId, candidateTableId);
            const order = await tx.order.findFirst({
                where: { id: orderId, companyId },
                select: {
                    id: true,
                    invoiceNumber: true,
                    invoiceSnapshot: true,
                    invoiceFiscalStatus: true,
                    fiscalCreditNotes: { select: { id: true }, take: 1 },
                    fiscalInvoiceCancellation: { select: { id: true } },
                },
            });
            if (!order) throw new Error('Order not found or unauthorized');
            const actor = await tx.user.findFirst({ where: { id: actorUserId, companyId, status: 'ACTIVE' }, select: { id: true } });
            if (!actor) throw new Error('Invalid invoice actor for this company');
            if (order.invoiceFiscalStatus === 'SPLIT') {
                throw new InvoiceDetailsError('La orden se facturó por comensal; edite la factura de cada comensal', 409);
            }
            if (!order.invoiceNumber || order.invoiceSnapshot === null) {
                throw new InvoiceDetailsError('La orden todavía no tiene una factura emitida', 409);
            }
            if (order.invoiceFiscalStatus !== 'ISSUED' || order.fiscalCreditNotes.length > 0 || order.fiscalInvoiceCancellation) {
                throw new InvoiceDetailsError('Una factura anulada o con nota de crédito no puede modificarse', 409);
            }
            const current = deserializeInvoiceSnapshot(order.invoiceSnapshot);
            if (current.orderId !== order.id || current.invoiceNumber !== order.invoiceNumber) {
                throw new Error('Invoice snapshot does not match its order');
            }
            const next = amendInvoiceSnapshot(current, details);
            await tx.order.update({
                where: { id: order.id },
                data: {
                    invoiceSnapshot: serializeInvoiceSnapshot(next),
                    ...(details.customerName !== undefined ? { customerName: details.customerName } : {}),
                    ...(details.customerTaxId !== undefined || details.customerTaxIdType !== undefined
                        ? { customerTaxId: next.customerRuc ?? null, customerTaxIdType: next.customerTaxIdType ?? null }
                        : {}),
                    ...(details.displayMode !== undefined ? { invoiceDisplayMode: next.displayMode ?? 'DETAILED' } : {}),
                },
            });
            await tx.auditLog.create({
                data: {
                    companyId,
                    entityType: 'Order',
                    entityId: order.id,
                    action: 'INVOICE_DETAILS_AMENDED',
                    userId: actor.id,
                    details: {
                        invoiceNumber: order.invoiceNumber,
                        before: invoiceHeaderAudit(current),
                        after: invoiceHeaderAudit(next),
                    },
                },
            });
            return next;
        });
    }

    /** Same as amendInvoiceDetails for one per-diner invoice. */
    static async amendSplitInvoiceDetails(splitInvoiceId: number, companyId: number, actorUserId: number, input: InvoiceDetailsInput): Promise<InvoiceData> {
        const settings = await SettingService.getAll(companyId);
        const details = normalizeInvoiceDetails(input, settings);
        const target = await prisma.splitInvoice.findFirst({
            where: { id: splitInvoiceId, companyId },
            select: { orderId: true, order: { select: { tableId: true } } },
        });
        if (!target) throw new Error('Split invoice not found');
        const candidateTableId = target.order.tableId ?? null;

        return transactionWithP2034Retry(async (tx) => {
            await this.lockTableThenOrder(tx, companyId, target.orderId, candidateTableId);
            await tx.$queryRaw`SELECT \`id\` FROM \`SplitInvoice\` WHERE \`id\` = ${splitInvoiceId} AND \`companyId\` = ${companyId} FOR UPDATE`;
            const row = await tx.splitInvoice.findFirst({ where: { id: splitInvoiceId, companyId } });
            if (!row) throw new Error('Split invoice not found');
            const actor = await tx.user.findFirst({ where: { id: actorUserId, companyId, status: 'ACTIVE' }, select: { id: true } });
            if (!actor) throw new Error('Invalid invoice actor for this company');
            if (row.fiscalStatus !== 'ISSUED') {
                throw new InvoiceDetailsError('Una factura anulada no puede modificarse', 409);
            }
            const current = deserializeInvoiceSnapshot(row.snapshot);
            if (current.orderId !== row.orderId || current.invoiceNumber !== row.invoiceNumber) {
                throw new Error('Invoice snapshot does not match its split invoice');
            }
            const next = amendInvoiceSnapshot(current, details);
            await tx.splitInvoice.update({
                where: { id: row.id },
                data: {
                    snapshot: serializeInvoiceSnapshot(next),
                    customerName: next.customerName ?? null,
                    customerTaxId: next.customerRuc ?? null,
                },
            });
            await tx.auditLog.create({
                data: {
                    companyId,
                    entityType: 'SplitInvoice',
                    entityId: row.id,
                    action: 'INVOICE_DETAILS_AMENDED',
                    userId: actor.id,
                    details: {
                        invoiceNumber: row.invoiceNumber,
                        orderId: row.orderId,
                        before: invoiceHeaderAudit(current),
                        after: invoiceHeaderAudit(next),
                    },
                },
            });
            return next;
        });
    }
}

/** Montos con separador de miles y 2 decimales (1,234.50). */
function pdfMoney(value: number): string {
    return value.toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
}

function pdfQuantity(value: number): string {
    return Number.isInteger(value) ? String(value) : value.toLocaleString('en-US', { maximumFractionDigits: 3 });
}

function pdfDate(date: Date): string {
    const pad = (n: number) => String(n).padStart(2, '0');
    return `${pad(date.getDate())}/${pad(date.getMonth() + 1)}/${date.getFullYear()} ${pad(date.getHours())}:${pad(date.getMinutes())}`;
}

type Rgb = [number, number, number];

/**
 * Factura A4: franja de color, empresa a la izquierda y recuadro con número/fecha/orden a la derecha,
 * bloque «Facturar a», detalle en tabla con cuadrícula, totales a la derecha y pie con numeración de páginas.
 */
export function renderInvoicePdf(data: InvoiceData, options: { cancelled?: boolean } = {}): Buffer {
    const doc = new jsPDF({ unit: 'mm', format: 'a4' });
    const pageW = doc.internal.pageSize.getWidth();
    const pageH = doc.internal.pageSize.getHeight();
    const margin = 15;
    const right = pageW - margin;
    const ink: Rgb = [17, 24, 39];
    const muted: Rgb = [100, 108, 122];
    const accent: Rgb = [37, 55, 120];
    const line: Rgb = [214, 219, 228];
    const soft: Rgb = [244, 246, 250];
    const cur = data.currencySymbol || '';

    doc.setFillColor(...accent);
    doc.rect(0, 0, pageW, 6, 'F');

    // Empresa.
    let y = 20;
    doc.setTextColor(...ink);
    doc.setFont('helvetica', 'bold');
    doc.setFontSize(18);
    const companyLines = doc.splitTextToSize(data.companyName, 105) as string[];
    doc.text(companyLines, margin, y);
    y += companyLines.length * 7;
    doc.setFont('helvetica', 'normal');
    doc.setFontSize(9.5);
    doc.setTextColor(...muted);
    const companyInfo = [
        `RUC: ${data.companyRuc || 'N/A'}`,
        `Sucursal: ${data.branchName}`,
        data.branchAddress || '',
        data.branchPhone ? `Tel: ${data.branchPhone}` : '',
    ].filter(Boolean);
    for (const info of companyInfo) {
        const wrapped = doc.splitTextToSize(info, 105) as string[];
        doc.text(wrapped, margin, y);
        y += wrapped.length * 4.6;
    }

    // Recuadro del documento.
    const boxW = 66;
    const boxX = right - boxW;
    const boxY = 14;
    const boxH = data.splitCount ? 39.5 : 34;
    doc.setDrawColor(...line);
    doc.setFillColor(...soft);
    doc.roundedRect(boxX, boxY, boxW, boxH, 2, 2, 'FD');
    doc.setFont('helvetica', 'bold');
    doc.setFontSize(13);
    doc.setTextColor(...accent);
    doc.text('FACTURA', boxX + boxW / 2, boxY + 8, { align: 'center' });
    doc.setFontSize(11);
    doc.setTextColor(...ink);
    doc.text(data.invoiceNumber, boxX + boxW / 2, boxY + 14.5, { align: 'center' });
    doc.line(boxX + 4, boxY + 18, boxX + boxW - 4, boxY + 18);
    doc.setFontSize(9);
    const boxRows: Array<[string, string]> = [
        ['Fecha', pdfDate(data.date)],
        ['Orden', `#${data.orderId}`],
    ];
    if (data.splitCount) {
        boxRows.push(['Comensal', `${data.splitIndex ?? '?'} de ${data.splitCount}`]);
    }
    boxRows.forEach(([label, value], i) => {
        const rowY = boxY + 24 + i * 5.5;
        doc.setFont('helvetica', 'normal');
        doc.setTextColor(...muted);
        doc.text(label, boxX + 5, rowY);
        doc.setFont('helvetica', 'bold');
        doc.setTextColor(...ink);
        doc.text(value, boxX + boxW - 5, rowY, { align: 'right' });
    });

    // Cliente.
    y = Math.max(y, boxY + boxH) + 8;
    const customerRows: Array<[string, string]> = [
        [data.customerTaxIdType || 'Identificación', data.customerRuc || 'N/A'],
    ];
    if (data.customerFiscalAddress) customerRows.push(['Dirección fiscal', data.customerFiscalAddress]);
    if (data.customerEmail) customerRows.push(['Correo', data.customerEmail]);
    if (data.customerPhone) customerRows.push(['Teléfono', data.customerPhone]);
    doc.setFontSize(9.5);
    const valueW = right - margin - 44;
    const wrappedRows = customerRows.map(([label, value]) => [label, doc.splitTextToSize(value, valueW) as string[]] as const);
    const customerH = 18 + wrappedRows.reduce((h, [, v]) => h + v.length * 4.6, 0);
    doc.setDrawColor(...line);
    doc.roundedRect(margin, y, right - margin, customerH, 2, 2, 'S');
    doc.setFont('helvetica', 'bold');
    doc.setFontSize(7.5);
    doc.setTextColor(...muted);
    doc.text(data.payerName ? `FACTURAR A · COMENSAL: ${data.payerName.toUpperCase()}` : 'FACTURAR A', margin + 4, y + 6);
    doc.setFontSize(11);
    doc.setTextColor(...ink);
    doc.text(data.customerName || 'Cliente general', margin + 4, y + 12);
    let cy = y + 18;
    doc.setFontSize(9.5);
    for (const [label, value] of wrappedRows) {
        doc.setFont('helvetica', 'normal');
        doc.setTextColor(...muted);
        doc.text(label, margin + 4, cy);
        doc.setTextColor(...ink);
        doc.text(value, margin + 40, cy);
        cy += value.length * 4.6;
    }
    y += customerH + 6;

    // Detalle.
    autoTable(doc, {
        head: [['Descripción', 'Cant.', `Precio (${cur})`, `Importe (${cur})`]],
        // SUMMARY collapses the real lines (kept in the snapshot) into one.
        body: data.displayMode === 'SUMMARY'
            ? [[data.summaryLabel || SUMMARY_LINE_LABEL, '1', pdfMoney(data.grossSubtotal), pdfMoney(data.grossSubtotal)]]
            : data.items.map((item) => [item.name, pdfQuantity(item.quantity), pdfMoney(item.price), pdfMoney(item.subtotal)]),
        startY: y,
        margin: { left: margin, right: margin, bottom: 22 },
        theme: 'grid',
        styles: { font: 'helvetica', fontSize: 9.5, cellPadding: { top: 2.6, bottom: 2.6, left: 3, right: 3 }, textColor: ink, lineColor: line, lineWidth: 0.2 },
        headStyles: { fillColor: accent, textColor: 255, fontStyle: 'bold', lineColor: accent },
        alternateRowStyles: { fillColor: soft },
        didParseCell: (cell) => {
            if (cell.section !== 'head') return;
            if (cell.column.index === 1) cell.cell.styles.halign = 'center';
            if (cell.column.index >= 2) cell.cell.styles.halign = 'right';
        },
        columnStyles: {
            1: { halign: 'center', cellWidth: 18 },
            2: { halign: 'right', cellWidth: 32 },
            3: { halign: 'right', cellWidth: 34 },
        },
    });

    // Totales.
    const totals: Array<[string, string]> = [['Subtotal bruto', pdfMoney(data.grossSubtotal)]];
    if (data.discount > 0) totals.push(['Descuento', `-${pdfMoney(data.discount)}`]);
    totals.push(['Subtotal neto', pdfMoney(data.subtotal)]);
    totals.push([`IVA (${data.taxRatePercent}%)`, pdfMoney(data.tax)]);
    if (data.tipAmount > 0) totals.push([`Propina (${data.tipRatePercent}%)`, pdfMoney(data.tipAmount)]);
    let ty = (doc as jsPDF & { lastAutoTable: { finalY: number } }).lastAutoTable.finalY + 6;
    if (ty + totals.length * 6 + 40 > pageH) {
        doc.addPage();
        ty = 20;
    }
    const tw = 84;
    const tx = right - tw;
    doc.setFontSize(9.5);
    totals.forEach(([label, value], i) => {
        const rowY = ty + 5 + i * 6;
        doc.setFont('helvetica', 'normal');
        doc.setTextColor(...muted);
        doc.text(label, tx + 3, rowY);
        doc.setTextColor(...ink);
        doc.text(value, right - 3, rowY, { align: 'right' });
    });
    const totalY = ty + totals.length * 6 + 2;
    doc.setFillColor(...accent);
    doc.roundedRect(tx, totalY, tw, 10, 1.5, 1.5, 'F');
    doc.setFont('helvetica', 'bold');
    doc.setFontSize(12);
    doc.setTextColor(255, 255, 255);
    doc.text('TOTAL', tx + 3, totalY + 6.8);
    doc.text(`${cur} ${pdfMoney(data.total)}`, right - 3, totalY + 6.8, { align: 'right' });

    doc.setFont('helvetica', 'normal');
    doc.setFontSize(10);
    doc.setTextColor(...muted);
    doc.text('¡Gracias por su compra!', margin, totalY + 6.8);

    // Método de pago: una línea por pago aplicado.
    if (data.payments && data.payments.length > 0) {
        let py = totalY + 18;
        if (py + 8 + data.payments.length * 5.5 > pageH - 18) {
            doc.addPage();
            py = 20;
        }
        doc.setFont('helvetica', 'bold');
        doc.setFontSize(7.5);
        doc.setTextColor(...muted);
        doc.text('MÉTODO DE PAGO', margin, py);
        doc.setFontSize(9.5);
        data.payments.forEach((payment, i) => {
            const rowY = py + 6 + i * 5.5;
            const label = payment.payerName && !data.payerName
                ? `${payment.methodName} (${payment.payerName})`
                : payment.methodName;
            doc.setFont('helvetica', 'normal');
            doc.setTextColor(...ink);
            doc.text(label, margin, rowY);
            doc.text(`${cur} ${pdfMoney(payment.amount)}`, margin + 90, rowY, { align: 'right' });
        });
    }

    if (options.cancelled) {
        const pagesCount = doc.getNumberOfPages();
        for (let i = 1; i <= pagesCount; i += 1) {
            doc.setPage(i);
            doc.setFont('helvetica', 'bold');
            doc.setFontSize(48);
            doc.setTextColor(200, 40, 40);
            doc.text('ANULADA', pageW / 2, pageH / 2, { align: 'center', angle: 30 });
        }
    }

    // Pie en todas las páginas.
    const pages = doc.getNumberOfPages();
    for (let i = 1; i <= pages; i += 1) {
        doc.setPage(i);
        doc.setDrawColor(...line);
        doc.line(margin, pageH - 14, right, pageH - 14);
        doc.setFont('helvetica', 'normal');
        doc.setFontSize(8);
        doc.setTextColor(...muted);
        doc.text(`${data.companyName} · Factura ${data.invoiceNumber}`, margin, pageH - 9);
        doc.text(`Página ${i} de ${pages}`, right, pageH - 9, { align: 'right' });
    }

    return Buffer.from(doc.output('arraybuffer'));
}
