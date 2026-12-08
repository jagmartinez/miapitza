import type { Prisma } from '@prisma/client';
import prisma from '../utils/prisma';
import { SettingService, validateConfiguredFiscalTaxId } from './setting.service';
import { OrderService } from './order.service';
import { transactionWithP2034Retry } from '../utils/transaction-retry';

export interface SplitBillQuantityAssignment {
    orderItemId: number;
    quantity: number;
}

export interface SplitBillItemAssignment {
    personName: string;
    /** Legacy contract: every referenced line is assigned in full. */
    itemIds?: number[];
    /** Quantity-aware contract: a line can be shared by multiple payers. */
    items?: SplitBillQuantityAssignment[];
}

export class SplitBillValidationError extends Error {
    readonly statusCode = 400;
}

/**
 * Split Bill Service
 * Handles dividing orders among multiple payers
 */
export class SplitBillService {
    private static normalizeAndValidatePayers<T extends { personName: string }>(splits: T[]): T[] {
        const seen = new Set<string>();
        return splits.map((split) => {
            const personName = typeof split.personName === 'string' ? split.personName.trim() : '';
            if (!personName) {
                throw new SplitBillValidationError('Cada persona debe tener un nombre');
            }
            const identity = personName.toLocaleLowerCase('es-NI');
            if (seen.has(identity)) {
                throw new SplitBillValidationError('Los nombres de las personas deben ser únicos');
            }
            seen.add(identity);
            return { ...split, personName };
        });
    }

    private static getRemainingBalance(order: {
        total: unknown;
        status?: string;
        payments?: Array<{ amount: unknown }>;
    }) {
        if (order.status === 'CANCELLED') {
            throw new Error('No se puede dividir una orden cancelada');
        }
        const totalCents = Math.round(Number(order.total) * 100);
        const paidCents = (order.payments || []).reduce(
            (sum, payment) => sum + Math.round(Number(payment.amount) * 100),
            0
        );
        const remainingCents = totalCents - paidCents;
        if (remainingCents <= 0) {
            throw new Error('La orden no tiene saldo pendiente');
        }
        return {
            orderTotal: totalCents / 100,
            totalPaid: paidCents / 100,
            remainingBalance: remainingCents / 100,
        };
    }

    /**
     * Split order evenly among N people
     */
    static async splitEvenly(orderId: number, companyId: number, numberOfPeople: number, branchId?: number) {
        if (!Number.isInteger(numberOfPeople) || numberOfPeople < 1) {
            throw new Error('Number of people must be at least 1');
        }

        const order = await prisma.order.findFirst({
            where: { id: orderId, companyId, ...(branchId !== undefined ? { branchId } : {}) },
            include: {
                items: {
                    include: { menuItem: true, modifiers: true }
                },
                payments: { where: { status: 'ACTIVE' }, select: { amount: true, payerName: true } }
            }
        });

        if (!order) {
            throw new Error('Orden no encontrada');
        }

        const balance = this.getRemainingBalance(order);
        const orderTotal = balance.remainingBalance;
        const remainingCents = Math.round(orderTotal * 100);
        if (numberOfPeople > remainingCents) {
            throw new Error('No puede haber más personas que centavos pendientes; cada pago debe ser mayor a cero');
        }

        const baseCents = Math.floor(remainingCents / numberOfPeople);
        const extraCents = remainingCents % numberOfPeople;
        const amounts = Array.from(
            { length: numberOfPeople },
            (_, index) => (baseCents + (index < extraCents ? 1 : 0)) / 100
        );
        const amountPerPerson = baseCents / 100;

        return {
            orderId: order.id,
            originalTotal: balance.orderTotal,
            totalPaid: balance.totalPaid,
            remainingBalance: balance.remainingBalance,
            discount: Number(order.discount || 0),
            tipAmount: Number(order.tipAmount || 0),
            finalTotal: orderTotal,
            numberOfPeople,
            amountPerPerson,
            splits: Array.from({ length: numberOfPeople }, (_, i) => ({
                person: i + 1,
                amount: amounts[i],
                paid: false
            }))
        };
    }

    /**
     * Split order by items (each person selects their items)
     */
    static async splitByItems(
        orderId: number,
        companyId: number,
        itemAssignments: SplitBillItemAssignment[],
        branchId?: number
    ) {
        const order = await prisma.order.findFirst({
            where: { id: orderId, companyId, ...(branchId !== undefined ? { branchId } : {}) },
            include: {
                items: {
                    // Kitchen-voided rows (quantity 0) are not billable and
                    // must not be required in the assignment.
                    where: { quantity: { gt: 0 } },
                    include: { menuItem: true, modifiers: true }
                },
                payments: { where: { status: 'ACTIVE' }, select: { amount: true, payerName: true } }
            }
        });

        if (!order) {
            throw new Error('Orden no encontrada');
        }
        const balance = this.getRemainingBalance(order);

        if (!Array.isArray(itemAssignments) || itemAssignments.length === 0) {
            throw new SplitBillValidationError('Debe asignar todos los articulos de la orden');
        }
        if (itemAssignments.some((assignment) => !assignment || typeof assignment !== 'object')) {
            throw new SplitBillValidationError('Cada asignacion debe identificar una persona y sus articulos');
        }
        const namedAssignments = this.normalizeAndValidatePayers(itemAssignments);
        const orderItemById = new Map(order.items.map((item) => [item.id, item]));
        const normalizedAssignments = namedAssignments.map((assignment) => {
            const hasLegacyItems = assignment.itemIds !== undefined;
            const hasQuantityItems = assignment.items !== undefined;
            if (hasLegacyItems === hasQuantityItems) {
                throw new SplitBillValidationError('Cada persona debe enviar itemIds o items, pero no ambos');
            }

            const requestedItems = new Map<number, number>();
            if (hasLegacyItems) {
                if (!Array.isArray(assignment.itemIds) || assignment.itemIds.length === 0) {
                    throw new SplitBillValidationError('Cada persona debe tener al menos un articulo asignado');
                }
                for (const orderItemId of assignment.itemIds) {
                    if (!Number.isInteger(orderItemId) || orderItemId <= 0) {
                        throw new SplitBillValidationError('Los identificadores de articulos deben ser enteros positivos');
                    }
                    const orderItem = orderItemById.get(orderItemId);
                    if (!orderItem) {
                        throw new SplitBillValidationError('La division contiene articulos que no pertenecen a la orden');
                    }
                    requestedItems.set(
                        orderItemId,
                        (requestedItems.get(orderItemId) || 0) + orderItem.quantity
                    );
                }
            } else {
                if (!Array.isArray(assignment.items) || assignment.items.length === 0) {
                    throw new SplitBillValidationError('Cada persona debe tener al menos un articulo asignado');
                }
                for (const requestedItem of assignment.items) {
                    if (!requestedItem || typeof requestedItem !== 'object') {
                        throw new SplitBillValidationError('Cada articulo asignado debe indicar orderItemId y quantity');
                    }
                    const { orderItemId, quantity } = requestedItem;
                    if (!Number.isInteger(orderItemId) || orderItemId <= 0) {
                        throw new SplitBillValidationError('Los identificadores de articulos deben ser enteros positivos');
                    }
                    if (!Number.isInteger(quantity) || quantity <= 0) {
                        throw new SplitBillValidationError('Las cantidades asignadas deben ser enteros positivos');
                    }
                    if (!orderItemById.has(orderItemId)) {
                        throw new SplitBillValidationError('La division contiene articulos que no pertenecen a la orden');
                    }
                    requestedItems.set(orderItemId, (requestedItems.get(orderItemId) || 0) + quantity);
                }
            }

            return {
                personName: assignment.personName,
                items: Array.from(requestedItems, ([orderItemId, quantity]) => ({ orderItemId, quantity }))
            };
        });

        const assignedQuantityByItem = new Map<number, number>();
        for (const assignment of normalizedAssignments) {
            for (const requestedItem of assignment.items) {
                const orderedQuantity = orderItemById.get(requestedItem.orderItemId)!.quantity;
                const assignedQuantity = (assignedQuantityByItem.get(requestedItem.orderItemId) || 0)
                    + requestedItem.quantity;
                if (assignedQuantity > orderedQuantity) {
                    throw new SplitBillValidationError(
                        'La cantidad asignada no puede exceder la ordenada ni un articulo completo asignarse a mas de una persona'
                    );
                }
                assignedQuantityByItem.set(requestedItem.orderItemId, assignedQuantity);
            }
        }
        if (order.items.some((item) => assignedQuantityByItem.get(item.id) !== item.quantity)) {
            throw new SplitBillValidationError(
                'Todos los articulos y sus cantidades deben asignarse exactamente una vez'
            );
        }

        const discountCents = Math.round(Number(order.discount || 0) * 100);
        const taxCents = Math.round(Number(order.tax || 0) * 100);
        const tipCents = Math.round(Number(order.tipAmount || 0) * 100);
        // Same allocation core the per-diner invoices use, so the preview and
        // the stored plan can never differ by a cent.
        const core = allocateItemsAcrossPayers(
            order.items.map((item) => ({
                id: item.id,
                name: item.menuItem.name,
                quantity: item.quantity,
                price: Number(item.price),
                subtotal: Number(item.subtotal),
                promotionDiscount: Number(item.promotionDiscount || 0) || 0,
            })),
            normalizedAssignments.map((assignment) => assignment.items),
            { discountCents, taxCents, tipCents },
        );
        const personItems = core.items.map((items) => items.map((item) => ({
            orderItemId: item.orderItemId,
            name: item.name,
            quantity: item.quantity,
            price: item.price,
            amount: item.subtotalCents / 100,
            subtotal: item.subtotalCents / 100,
        })));
        const personSubtotalCents = core.grossCents;
        const monetaryWeights = core.fallbackWeights;
        const discountShares = core.discountCents;
        const taxShares = core.taxCents;
        const tipShares = core.tipCents;
        const componentTotals = personSubtotalCents.map((subtotal, index) =>
            subtotal - discountShares[index] + taxShares[index] + tipShares[index]
        );

        // Normally zero; explicit for historical orders whose total differs from
        // their stored components, while preserving exact invoice reconciliation.
        const orderTotalCents = Math.round(balance.orderTotal * 100);
        const componentTotalCents = componentTotals.reduce((sum, total) => sum + total, 0);
        const adjustmentWeights = componentTotals.some((weight) => weight > 0)
            ? componentTotals.map((weight) => Math.max(0, weight))
            : monetaryWeights;
        const adjustmentShares = this.distributeCents(
            orderTotalCents - componentTotalCents,
            adjustmentWeights
        );
        const fullOrderSplits = normalizedAssignments.map((assignment, index) => {
            const originalShareTotalCents = componentTotals[index] + adjustmentShares[index];
            return {
                personName: assignment.personName,
                items: personItems[index],
                subtotal: personSubtotalCents[index] / 100,
                discount: discountShares[index] / 100,
                tax: taxShares[index] / 100,
                tip: tipShares[index] / 100,
                roundingAdjustment: adjustmentShares[index] / 100,
                total: originalShareTotalCents / 100,
                paid: false
            };
        });
        const paidByPayer = paidCentsByPayer(order.payments || []);
        const payerRemainingWeights = fullOrderSplits.map((split) => Math.max(
            0,
            Math.round(split.total * 100)
                - (paidByPayer.get(normalizePayerIdentity(split.personName)) || 0)
        ));
        const effectiveWeights = payerRemainingWeights.some((weight) => weight > 0)
            ? payerRemainingWeights
            : fullOrderSplits.map((split) => Math.round(split.total * 100));
        const remainingShares = this.distributeCents(
            Math.round(balance.remainingBalance * 100),
            effectiveWeights
        );
        const splits = fullOrderSplits.map((split, index) => ({
            ...split,
            originalShareTotal: split.total,
            total: remainingShares[index] / 100,
        }));

        const discount = discountCents / 100;
        const tax = taxCents / 100;
        const tip = tipCents / 100;

        return {
            orderId: order.id,
            originalTotal: balance.orderTotal,
            totalPaid: balance.totalPaid,
            remainingBalance: balance.remainingBalance,
            discount,
            tax,
            tip,
            splitTotal: remainingShares.reduce((sum, share) => sum + share, 0) / 100,
            splits
        };
    }

    /**
     * Distribute a monetary amount across the given weights, proportionally to each
     * weight, in whole cents. Any rounding remainder is allocated using the
     * largest-remainder method so the parts always sum exactly to `amount`.
     */
    private static distributeCents(totalCents: number, weights: number[]): number[] {
        return distributeCents(totalCents, weights);
    }

    /**
     * Split order by custom amounts
     */
    static async splitByAmount(orderId: number, companyId: number, customSplits: {
        personName: string;
        amount: number;
    }[], branchId?: number) {
        const order = await prisma.order.findFirst({
            where: { id: orderId, companyId, ...(branchId !== undefined ? { branchId } : {}) },
            include: { payments: { where: { status: 'ACTIVE' }, select: { amount: true } } }
        });

        if (!order) {
            throw new Error('Orden no encontrada');
        }
        const balance = this.getRemainingBalance(order);

        if (!Array.isArray(customSplits) || customSplits.length === 0) {
            throw new Error('Debe indicar al menos un monto');
        }
        const validatedSplits = this.normalizeAndValidatePayers(customSplits);
        if (validatedSplits.some((split) => !Number.isFinite(split.amount) || split.amount <= 0)) {
            throw new Error('Cada monto debe ser un numero finito mayor a cero');
        }
        const normalizedSplits = validatedSplits.map((split) => {
            const cents = Math.round(split.amount * 100);
            if (Math.abs(split.amount - cents / 100) > 1e-9) {
                throw new Error('Cada monto debe tener como máximo dos decimales');
            }
            return { ...split, amount: cents / 100 };
        });
        const totalWithTip = balance.remainingBalance;
        const splitTotalCents = normalizedSplits.reduce((sum, split) => sum + Math.round(split.amount * 100), 0);
        const expectedCents = Math.round(totalWithTip * 100);
        const splitTotal = splitTotalCents / 100;

        if (splitTotalCents !== expectedCents) {
            const difference = (expectedCents - splitTotalCents) / 100;
            return {
                valid: false,
                error: `La suma de los montos (${splitTotal.toFixed(2)}) no coincide con el total (${totalWithTip.toFixed(2)}). Diferencia: ${difference.toFixed(2)}`,
                orderId: order.id,
                orderTotal: totalWithTip,
                splitTotal
            };
        }

        return {
            valid: true,
            orderId: order.id,
            originalTotal: balance.orderTotal,
            totalPaid: balance.totalPaid,
            remainingBalance: balance.remainingBalance,
            finalTotal: totalWithTip,
            splits: normalizedSplits.map(s => ({
                ...s,
                paid: false
            }))
        };
    }

    /**
     * Get suggested tip amounts
     */
    static getSuggestedTips(subtotal: number) {
        return {
            subtotal,
            suggestions: [
                { percentage: 10, amount: Math.round(subtotal * 0.10 * 100) / 100 },
                { percentage: 15, amount: Math.round(subtotal * 0.15 * 100) / 100 },
                { percentage: 18, amount: Math.round(subtotal * 0.18 * 100) / 100 },
                { percentage: 20, amount: Math.round(subtotal * 0.20 * 100) / 100 }
            ]
        };
    }
}

/**
 * Largest-remainder distribution of `totalCents` over `weights` (negative
 * weights count as zero). The parts always sum exactly to `totalCents`.
 */
export function distributeCents(totalCents: number, weights: number[]): number[] {
    if (totalCents < 0) {
        return distributeCents(-totalCents, weights).map((share) => -share);
    }
    const totalWeight = weights.reduce((sum, weight) => sum + Math.max(0, weight), 0);
    if (weights.length === 0 || totalWeight <= 0 || totalCents === 0) {
        return weights.map(() => 0);
    }

    const rawCents = weights.map((weight) => (totalCents * Math.max(0, weight)) / totalWeight);
    const floorCents = rawCents.map((c) => Math.floor(c));
    const remainder = totalCents - floorCents.reduce((sum, c) => sum + c, 0);

    // Hand the leftover cents to the largest fractional parts first.
    const byFraction = rawCents
        .map((c, i) => ({ i, frac: c - Math.floor(c) }))
        .sort((a, b) => (b.frac - a.frac) || (a.i - b.i));

    const result = [...floorCents];
    for (let k = 0; k < remainder && k < byFraction.length; k++) {
        result[byFraction[k].i] += 1;
    }

    return result;
}

// ---------------------------------------------------------------------------
// Per-diner fiscal invoices (OrderSplitPlan -> SplitInvoice)
// ---------------------------------------------------------------------------

export const SPLIT_PLAN_STRATEGIES = ['evenly', 'by-items', 'by-amount'] as const;
export type SplitPlanStrategy = typeof SPLIT_PLAN_STRATEGIES[number];
export type InvoiceDisplayMode = 'DETAILED' | 'SUMMARY';
export const SUMMARY_LINE_LABEL = 'Consumo de restaurante';

export interface SplitPlanPayer {
    payerName: string;
    amount: number;
    customerName?: string;
    customerTaxId?: string;
    customerTaxIdType?: string;
    displayMode?: InvoiceDisplayMode;
    units?: Array<{ orderItemId: number; quantity: number }>;
}

export interface SplitPlanInput {
    strategy: SplitPlanStrategy;
    payers: SplitPlanPayer[];
}

export interface SplitAllocationOrder {
    total: number;
    discount: number;
    tax: number;
    tipAmount: number;
    /** Billable lines (quantity > 0 are used). */
    items: Array<{ id: number; name: string; quantity: number; price: number; subtotal: number; promotionDiscount?: number }>;
}

export interface SplitPayerAllocation {
    payerName: string;
    /** True when the lines are a single synthetic "Consumo de restaurante" line. */
    synthetic: boolean;
    items: Array<{ orderItemId?: number; name: string; quantity: number; price: number; subtotal: number; discount?: number }>;
    grossSubtotal: number;
    discount: number;
    subtotal: number;
    tax: number;
    tipAmount: number;
    total: number;
}

export class SplitPlanError extends Error {
    readonly statusCode: number;
    constructor(message: string, statusCode = 400) {
        super(message);
        this.statusCode = statusCode;
    }
}

export function normalizePayerIdentity(name: string | null | undefined): string {
    return (name || '').trim().toLocaleLowerCase('es-NI');
}

function optionalTrimmed(value: unknown, field: string, max: number): string | undefined {
    if (value === undefined || value === null) return undefined;
    if (typeof value !== 'string') throw new SplitPlanError(`${field} debe ser texto`);
    const trimmed = value.trim();
    if (!trimmed) return undefined;
    if (trimmed.length > max) throw new SplitPlanError(`${field} es demasiado largo`);
    return trimmed;
}

export function normalizeDisplayMode(value: unknown): InvoiceDisplayMode | undefined {
    if (value === undefined || value === null || value === '') return undefined;
    if (value === 'DETAILED' || value === 'SUMMARY') return value;
    throw new SplitPlanError('displayMode debe ser DETAILED o SUMMARY');
}

/** Shape-level normalization (no order context). Throws SplitPlanError. */
export function normalizeSplitPlanInput(input: unknown): SplitPlanInput {
    if (!input || typeof input !== 'object') throw new SplitPlanError('El plan de división es inválido');
    const raw = input as Record<string, unknown>;
    const strategy = raw.strategy;
    if (typeof strategy !== 'string' || !(SPLIT_PLAN_STRATEGIES as readonly string[]).includes(strategy)) {
        throw new SplitPlanError('La estrategia debe ser evenly, by-items o by-amount');
    }
    if (!Array.isArray(raw.payers) || raw.payers.length < 2 || raw.payers.length > 50) {
        throw new SplitPlanError('El plan debe tener entre 2 y 50 comensales');
    }
    const seen = new Set<string>();
    const payers = raw.payers.map((entry, index): SplitPlanPayer => {
        if (!entry || typeof entry !== 'object' || Array.isArray(entry)) {
            throw new SplitPlanError(`Comensal ${index + 1} inválido`);
        }
        const payer = entry as Record<string, unknown>;
        const payerName = optionalTrimmed(payer.payerName, 'El nombre del comensal', 191);
        if (!payerName) throw new SplitPlanError('Cada comensal debe tener un nombre');
        const identity = normalizePayerIdentity(payerName);
        if (seen.has(identity)) throw new SplitPlanError('Los nombres de los comensales deben ser únicos');
        seen.add(identity);
        const amount = Number(payer.amount);
        const amountCents = Math.round(amount * 100);
        if (!Number.isFinite(amount) || amount <= 0 || Math.abs(amount - amountCents / 100) > 1e-9) {
            throw new SplitPlanError('Cada monto debe ser mayor a cero y tener como máximo dos decimales');
        }
        let units: SplitPlanPayer['units'];
        if (strategy === 'by-items') {
            if (!Array.isArray(payer.units) || payer.units.length === 0) {
                throw new SplitPlanError('En división por productos cada comensal debe tener unidades asignadas');
            }
            const merged = new Map<number, number>();
            for (const unit of payer.units as unknown[]) {
                const u = (unit && typeof unit === 'object' ? unit : {}) as Record<string, unknown>;
                const orderItemId = Number(u.orderItemId);
                const quantity = Number(u.quantity);
                if (!Number.isInteger(orderItemId) || orderItemId <= 0 || !Number.isInteger(quantity) || quantity <= 0) {
                    throw new SplitPlanError('Cada unidad debe indicar orderItemId y quantity enteros positivos');
                }
                merged.set(orderItemId, (merged.get(orderItemId) || 0) + quantity);
            }
            units = Array.from(merged, ([orderItemId, quantity]) => ({ orderItemId, quantity }));
        } else if (Array.isArray(payer.units) && payer.units.length > 0) {
            throw new SplitPlanError('Solo la división por productos acepta unidades');
        }
        const customerName = optionalTrimmed(payer.customerName, 'El nombre fiscal del comensal', 191);
        const customerTaxId = optionalTrimmed(payer.customerTaxId, 'El RUC del comensal', 100);
        const customerTaxIdType = optionalTrimmed(payer.customerTaxIdType, 'El tipo de identificación', 50);
        const displayMode = normalizeDisplayMode(payer.displayMode);
        return {
            payerName,
            amount: amountCents / 100,
            ...(customerName ? { customerName } : {}),
            ...(customerTaxId ? { customerTaxId } : {}),
            ...(customerTaxId && customerTaxIdType ? { customerTaxIdType } : {}),
            ...(displayMode ? { displayMode } : {}),
            ...(units ? { units } : {}),
        };
    });
    return { strategy: strategy as SplitPlanStrategy, payers };
}

const toCents = (value: number) => Math.round(value * 100);

interface AllocationLine {
    id: number;
    name: string;
    quantity: number;
    price: number;
    subtotal: number;
    promotionDiscount?: number;
}

/**
 * Single by-items allocation used by BOTH the split preview and the per-diner
 * invoices. Each line is split by assigned quantity; line-attributed promotion
 * discount follows its units, the rest of the discount follows the remaining
 * gross, and IVA/tip follow each diner's net (post-discount) subtotal.
 * All figures are cents and every component sums exactly to its input.
 */
export function allocateItemsAcrossPayers(
    lines: AllocationLine[],
    payerUnits: Array<Array<{ orderItemId: number; quantity: number }>>,
    totals: { discountCents: number; taxCents: number; tipCents: number },
) {
    const items: Array<Array<{
        orderItemId: number; name: string; quantity: number; price: number; subtotalCents: number; discountCents: number;
    }>> = payerUnits.map(() => []);
    const grossCents = payerUnits.map(() => 0);
    const quantities = payerUnits.map(() => 0);
    const attributed = payerUnits.map(() => 0);
    for (const line of lines) {
        const allocations = payerUnits.flatMap((units, payerIndex) => {
            const unit = units.find((candidate) => candidate.orderItemId === line.id);
            return unit ? [{ payerIndex, quantity: unit.quantity }] : [];
        });
        const weights = allocations.map((allocation) => allocation.quantity);
        const subtotalShares = distributeCents(toCents(line.subtotal), weights);
        const lineDiscountShares = distributeCents(toCents(line.promotionDiscount || 0), weights);
        allocations.forEach((allocation, index) => {
            grossCents[allocation.payerIndex] += subtotalShares[index];
            quantities[allocation.payerIndex] += allocation.quantity;
            attributed[allocation.payerIndex] += lineDiscountShares[index];
            items[allocation.payerIndex].push({
                orderItemId: line.id,
                name: line.name,
                quantity: allocation.quantity,
                price: line.price,
                subtotalCents: subtotalShares[index],
                discountCents: lineDiscountShares[index],
            });
        });
    }
    const fallbackWeights = grossCents.some((gross) => gross > 0) ? grossCents : quantities;
    const attributedTotal = attributed.reduce((sum, value) => sum + value, 0);
    let discountCents: number[];
    if (attributedTotal > 0 && attributedTotal <= totals.discountCents) {
        const rest = distributeCents(
            totals.discountCents - attributedTotal,
            grossCents.map((gross, index) => Math.max(0, gross - attributed[index])),
        );
        discountCents = attributed.map((value, index) => value + rest[index]);
    } else {
        // Defensive: an attribution larger than the order discount is ignored.
        items.forEach((payerItems) => payerItems.forEach((item) => { item.discountCents = 0; }));
        discountCents = distributeCents(totals.discountCents, fallbackWeights);
    }
    const netCents = grossCents.map((gross, index) => gross - discountCents[index]);
    const fiscalWeights = netCents.some((net) => net > 0) ? netCents : fallbackWeights;
    return {
        items,
        grossCents,
        fallbackWeights,
        discountCents,
        netCents,
        taxCents: distributeCents(totals.taxCents, fiscalWeights),
        tipCents: distributeCents(totals.tipCents, fiscalWeights),
    };
}

/**
 * Splits the order's fiscal components (gross subtotal, discount, IVA, tip)
 * across diners, to the cent, with the largest-remainder method.
 *
 * - by-items: each diner's gross is the sum of the units assigned to them
 *   (line subtotal split by quantity); line-attributed promotion discount
 *   follows the units, the rest of the discount follows the gross, and IVA/tip
 *   follow the net subtotal. The agreed amount must equal the resulting total.
 * - evenly / by-amount: discount, IVA and tip follow the agreed amounts and the
 *   gross is derived so each invoice total equals exactly the diner's amount.
 *
 * Every component, and the N totals, sum exactly to the order's figures.
 * Throws SplitPlanError when the plan does not cover the order exactly.
 */
export function allocateSplitInvoices(
    order: SplitAllocationOrder,
    plan: SplitPlanInput,
): SplitPayerAllocation[] {
    const lines = order.items.filter((item) => item.quantity > 0);
    const grossCents = lines.reduce((sum, item) => sum + toCents(item.subtotal), 0);
    const discountCents = toCents(order.discount);
    const taxCents = toCents(order.tax);
    const tipCents = toCents(order.tipAmount);
    const totalCents = toCents(order.total);
    if (grossCents - discountCents + taxCents + tipCents !== totalCents || discountCents > grossCents) {
        throw new SplitPlanError('Los totales fiscales de la orden no concilian');
    }
    const amountCents = plan.payers.map((payer) => toCents(payer.amount));
    const amountSum = amountCents.reduce((sum, value) => sum + value, 0);
    if (amountSum !== totalCents) {
        throw new SplitPlanError(
            `La suma de los montos (${(amountSum / 100).toFixed(2)}) no coincide con el total de la orden (${(totalCents / 100).toFixed(2)})`
        );
    }

    let result: SplitPayerAllocation[];
    if (plan.strategy === 'by-items') {
        const lineById = new Map(lines.map((line) => [line.id, line]));
        const assigned = new Map<number, number>();
        for (const payer of plan.payers) {
            for (const unit of payer.units || []) {
                if (!lineById.has(unit.orderItemId)) {
                    throw new SplitPlanError('La división contiene productos que no pertenecen a la orden');
                }
                assigned.set(unit.orderItemId, (assigned.get(unit.orderItemId) || 0) + unit.quantity);
            }
        }
        if (lines.some((line) => assigned.get(line.id) !== line.quantity)) {
            throw new SplitPlanError('Cada unidad de la orden debe asignarse exactamente una vez');
        }
        const core = allocateItemsAcrossPayers(
            lines,
            plan.payers.map((payer) => payer.units || []),
            { discountCents, taxCents, tipCents },
        );
        result = plan.payers.map((payer, index) => ({
            payerName: payer.payerName,
            synthetic: false,
            items: core.items[index].map((item) => ({
                orderItemId: item.orderItemId,
                name: item.name,
                quantity: item.quantity,
                price: item.price,
                subtotal: item.subtotalCents / 100,
                ...(item.discountCents > 0 ? { discount: item.discountCents / 100 } : {}),
            })),
            grossSubtotal: core.grossCents[index] / 100,
            discount: core.discountCents[index] / 100,
            subtotal: core.netCents[index] / 100,
            tax: core.taxCents[index] / 100,
            tipAmount: core.tipCents[index] / 100,
            total: (core.netCents[index] + core.taxCents[index] + core.tipCents[index]) / 100,
        }));
        const mismatch = result.findIndex((allocation, index) => toCents(allocation.total) !== amountCents[index]);
        if (mismatch >= 0) {
            throw new SplitPlanError(
                `El monto de ${result[mismatch].payerName} debe ser ${result[mismatch].total.toFixed(2)} según los productos asignados`
            );
        }
    } else {
        const discountShares = distributeCents(discountCents, amountCents);
        const taxShares = distributeCents(taxCents, amountCents);
        const tipShares = distributeCents(tipCents, amountCents);
        result = plan.payers.map((payer, index) => {
            const net = amountCents[index] - taxShares[index] - tipShares[index];
            const gross = net + discountShares[index];
            if (net < 0) {
                throw new SplitPlanError(`El monto de ${payer.payerName} es demasiado bajo para repartir impuestos y propina`);
            }
            return {
                payerName: payer.payerName,
                synthetic: true,
                items: [{ name: SUMMARY_LINE_LABEL, quantity: 1, price: gross / 100, subtotal: gross / 100 }],
                grossSubtotal: gross / 100,
                discount: discountShares[index] / 100,
                subtotal: net / 100,
                tax: taxShares[index] / 100,
                tipAmount: tipShares[index] / 100,
                total: amountCents[index] / 100,
            };
        });
    }

    const sum = (pick: (a: SplitPayerAllocation) => number) => result.reduce((acc, a) => acc + toCents(pick(a)), 0);
    if (
        sum((a) => a.grossSubtotal) !== grossCents || sum((a) => a.discount) !== discountCents
        || sum((a) => a.tax) !== taxCents || sum((a) => a.tipAmount) !== tipCents || sum((a) => a.total) !== totalCents
        || result.some((a) => toCents(a.discount) > toCents(a.grossSubtotal))
    ) {
        throw new SplitPlanError('No se pudo repartir la orden al centavo entre los comensales');
    }
    return result;
}

type PayerPayment = { payerName: string | null; amount: unknown };

/** ACTIVE cents paid per normalized diner identity ('' = payment without diner). */
export function paidCentsByPayer(payments: PayerPayment[]): Map<string, number> {
    const paid = new Map<string, number>();
    for (const payment of payments) {
        const identity = normalizePayerIdentity(payment.payerName);
        paid.set(identity, (paid.get(identity) || 0) + toCents(Number(payment.amount)));
    }
    return paid;
}

/**
 * How the ACTIVE payments relate to a stored plan:
 * - `foreign`: some payment names no diner of the plan (or nobody), or a
 *   diner paid more than their share; the plan does not describe the cobro.
 * - `pendingCents[i]`: what diner i still owes.
 */
export function splitPlanPaymentStatus(plan: Pick<SplitPlanInput, 'payers'>, payments: PayerPayment[]) {
    const paid = paidCentsByPayer(payments);
    const identities = plan.payers.map((payer) => normalizePayerIdentity(payer.payerName));
    const known = new Set(identities);
    const pendingCents = plan.payers.map((payer, index) => toCents(payer.amount) - (paid.get(identities[index]) || 0));
    const foreign = Array.from(paid.keys()).some((identity) => !known.has(identity))
        || pendingCents.some((pending) => pending < 0);
    return { foreign, pendingCents };
}

/**
 * A stored plan applies only when the ACTIVE payments are exactly its legs:
 * every payment names one of its diners and each diner paid exactly their
 * amount. Otherwise the cashier settled the order another way (single/mixed
 * payment, another channel, one diner paying for another) and the plan is an
 * orphan: the order gets ONE invoice.
 */
export function splitPlanMatchesPayments(plan: Pick<SplitPlanInput, 'payers'>, payments: PayerPayment[]): boolean {
    const status = splitPlanPaymentStatus(plan, payments);
    return payments.length > 0 && !status.foreign && status.pendingCents.every((pending) => pending === 0);
}

/** The money-relevant part of a plan (never the editable invoice header). */
function planCore(plan: SplitPlanInput): string {
    return JSON.stringify([plan.strategy, plan.payers.map((payer) => [
        normalizePayerIdentity(payer.payerName),
        toCents(payer.amount),
        (payer.units || [])
            .map((unit) => [unit.orderItemId, unit.quantity])
            .sort((left, right) => left[0] - right[0]),
    ])]);
}

/** Reads a persisted split plan; it was fully validated when stored. */
export function parseStoredSplitPlan(plan: { strategy: string; payers: unknown }): SplitPlanInput {
    return normalizeSplitPlanInput({ strategy: plan.strategy, payers: plan.payers });
}

function planToJson(plan: SplitPlanInput): Prisma.InputJsonValue {
    return JSON.parse(JSON.stringify(plan.payers)) as Prisma.InputJsonValue;
}

/**
 * Stored per-diner invoicing plan (OrderSplitPlan). Saved BEFORE charging
 * the legs; replaceable until the first payment, removable while no
 * per-diner invoice exists.
 */
export class SplitPlanService {
    static async get(orderId: number, companyId: number) {
        const plan = await prisma.orderSplitPlan.findFirst({
            where: { orderId, companyId },
            select: { orderId: true, strategy: true, payers: true, updatedAt: true }
        });
        return plan;
    }

    static async save(orderId: number, companyId: number, userId: number, body: unknown) {
        const input = normalizeSplitPlanInput(body);
        const settings = await SettingService.getAll(companyId);
        for (const payer of input.payers) {
            if (!payer.customerTaxId) continue;
            try {
                validateConfiguredFiscalTaxId(payer.customerTaxId, settings, `El RUC de ${payer.payerName}`);
            } catch (error) {
                throw new SplitPlanError(error instanceof Error ? error.message : 'RUC inválido');
            }
        }

        return transactionWithP2034Retry(async (tx) => {
            await OrderService.lockTableThenOrder(tx, companyId, orderId);
            const order = await tx.order.findFirst({
                where: { id: orderId, companyId },
                include: {
                    items: { include: { menuItem: { select: { name: true } } } },
                    payments: { where: { status: 'ACTIVE' }, select: { payerName: true, amount: true } },
                    splitPlan: true,
                    splitInvoices: { select: { id: true }, take: 1 }
                }
            });
            if (!order) throw new Error('Orden no encontrada');
            const actor = await tx.user.findFirst({ where: { id: userId, companyId, status: 'ACTIVE' }, select: { id: true } });
            if (!actor) throw new Error('Usuario inválido para esta empresa');
            if (order.status === 'CANCELLED') throw new SplitPlanError('No se puede dividir una orden cancelada', 409);
            if (order.financialStatus === 'PAID' || order.invoiceNumber || order.splitInvoices.length > 0 || order.invoiceFiscalStatus !== 'NOT_ISSUED') {
                throw new SplitPlanError('La orden ya fue liquidada o facturada; el plan de división no puede cambiarse', 409);
            }
            if (!order.preInvoicedAt) {
                throw new SplitPlanError('Debe emitir la prefactura antes de dividir la cuenta', 409);
            }
            if (order.payments.length > 0) {
                // Per-diner invoices must cover the whole order, so a plan is
                // only created before the first payment. Afterwards the cobro
                // can only continue the SAME plan (header data may still change).
                if (!order.splitPlan) {
                    throw new SplitPlanError(
                        'La orden ya tiene pagos registrados: puede cobrarse dividida, pero se emitirá una sola factura',
                        409
                    );
                }
                const storedPlan = parseStoredSplitPlan(order.splitPlan);
                if (planCore(storedPlan) !== planCore(input) || splitPlanPaymentStatus(storedPlan, order.payments).foreign) {
                    throw new SplitPlanError('El plan de división solo puede cambiarse antes de registrar pagos', 409);
                }
            }
            const allocations = allocateSplitInvoices({
                total: Number(order.total),
                discount: Number(order.discount),
                tax: Number(order.tax),
                tipAmount: Number(order.tipAmount),
                items: order.items.map((item) => ({
                    id: item.id,
                    name: item.menuItem.name,
                    quantity: item.quantity,
                    price: Number(item.price),
                    subtotal: Number(item.subtotal),
                    promotionDiscount: Number(item.promotionDiscount ?? 0)
                }))
            }, input);

            await tx.orderSplitPlan.upsert({
                where: { orderId: order.id },
                create: { companyId, orderId: order.id, strategy: input.strategy, payers: planToJson(input), createdById: actor.id },
                update: { strategy: input.strategy, payers: planToJson(input), createdById: actor.id }
            });
            await tx.auditLog.create({
                data: {
                    companyId,
                    userId: actor.id,
                    entityType: 'Order',
                    entityId: order.id,
                    action: 'SPLIT_PLAN_SAVED',
                    details: {
                        strategy: input.strategy,
                        payers: input.payers.map((payer) => ({ payerName: payer.payerName, amount: payer.amount }))
                    }
                }
            });
            return {
                orderId: order.id,
                strategy: input.strategy,
                payers: input.payers,
                allocations: allocations.map((allocation, index) => ({
                    payerName: allocation.payerName,
                    splitIndex: index + 1,
                    grossSubtotal: allocation.grossSubtotal,
                    discount: allocation.discount,
                    subtotal: allocation.subtotal,
                    tax: allocation.tax,
                    tipAmount: allocation.tipAmount,
                    total: allocation.total
                }))
            };
        });
    }

    static async remove(orderId: number, companyId: number, userId: number) {
        return transactionWithP2034Retry(async (tx) => {
            await OrderService.lockTableThenOrder(tx, companyId, orderId);
            const order = await tx.order.findFirst({
                where: { id: orderId, companyId },
                select: { id: true, splitPlan: { select: { id: true } }, splitInvoices: { select: { id: true }, take: 1 } }
            });
            if (!order) throw new Error('Orden no encontrada');
            if (order.splitInvoices.length > 0) {
                throw new SplitPlanError('La orden ya tiene facturas por comensal; el plan no puede eliminarse', 409);
            }
            if (!order.splitPlan) return { orderId, deleted: false };
            await tx.orderSplitPlan.deleteMany({ where: { orderId } });
            await tx.auditLog.create({
                data: { companyId, userId, entityType: 'Order', entityId: orderId, action: 'SPLIT_PLAN_DELETED', details: {} }
            });
            return { orderId, deleted: true };
        });
    }
}
