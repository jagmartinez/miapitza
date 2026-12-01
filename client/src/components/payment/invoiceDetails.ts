/**
 * Datos de factura capturados en el cobro (contrato 2026-11-30 "factura por comensal").
 * Funciones puras: el modal las usa para armar `invoiceOptions` y el plan de división.
 */

import type { InvoiceDetailsInput, SplitPlanPayer, SplitPlanStrategy } from '../../types';

/** Límites del server (validate-schemas): los comparten el panel del cobro y el modal de edición. */
export const INVOICE_NAME_MAX = 191;
export const INVOICE_TAX_ID_MAX = 100;
export const DEFAULT_TAX_ID_TYPE = 'RUC';
/** Nombre que el server pone cuando no se captura cliente; no es un dato a editar. */
export const DEFAULT_CUSTOMER_NAME = 'Consumidor Final';

/** Regla única de "Datos de factura" (cobro y edición): un RUC exige nombre o razón social. */
export function invoiceDetailsError(draft: { customerName: string; customerTaxId: string }): string | null {
    if (draft.customerTaxId.trim().length > INVOICE_TAX_ID_MAX) return 'El RUC es demasiado largo.';
    return draft.customerTaxId.trim() && !draft.customerName.trim()
        ? 'Para facturar con RUC indica también el nombre o razón social.'
        : null;
}

export interface InvoiceDetailsDraft {
    customerName: string;
    customerTaxId: string;
    /** true = "Consumo de restaurante" (una sola línea, sin detalle). */
    summary: boolean;
}

export const EMPTY_INVOICE_DETAILS: InvoiceDetailsDraft = Object.freeze({
    customerName: '',
    customerTaxId: '',
    summary: false,
}) as InvoiceDetailsDraft;

export type InvoiceOptionsPayload = InvoiceDetailsInput;
export type SplitPlanUnit = NonNullable<SplitPlanPayer['units']>[number];

/** Encabezado fiscal de un borrador, igual para la orden y para cada comensal. */
function invoiceHeader(draft: InvoiceDetailsDraft): Pick<InvoiceDetailsInput, 'customerName' | 'customerTaxId' | 'customerTaxIdType'> {
    const customerName = draft.customerName.trim();
    const customerTaxId = draft.customerTaxId.trim();
    return {
        ...(customerName ? { customerName } : {}),
        ...(customerTaxId ? { customerTaxId, customerTaxIdType: DEFAULT_TAX_ID_TYPE } : {}),
    };
}

export function hasInvoiceDetails(draft: InvoiceDetailsDraft | undefined): boolean {
    return Boolean(draft && (draft.customerName.trim() || draft.customerTaxId.trim() || draft.summary));
}

/** Cliente fiscal ya guardado en la orden (lo capturado en POS). */
export interface OrderFiscalCustomer {
    customerName?: string | null;
    customerTaxId?: string | null;
    customerTaxIdType?: string | null;
}

/** Borrador inicial del panel a partir de la orden; "Consumidor Final" no es un nombre capturado. */
export function draftFromOrder(order: OrderFiscalCustomer | null | undefined): InvoiceDetailsDraft {
    const name = order?.customerName?.trim() || '';
    return {
        customerName: name.toLowerCase() === DEFAULT_CUSTOMER_NAME.toLowerCase() ? '' : name,
        customerTaxId: order?.customerTaxId?.trim() || '',
        summary: false,
    };
}

/**
 * Opciones de factura para el body del pago. Con la orden cargada se envían SIEMPRE nombre y RUC
 * (vacío = se borra): así un nombre nuevo nunca queda emparejado con el RUC anterior. El tipo de
 * identificación de la orden se conserva mientras el RUC no cambie. Sin orden, sólo lo capturado.
 */
export function toInvoiceOptions(
    draft: InvoiceDetailsDraft | undefined,
    order?: OrderFiscalCustomer | null,
): InvoiceOptionsPayload | undefined {
    const current = draft ?? EMPTY_INVOICE_DETAILS;
    const displayMode = current.summary ? 'SUMMARY' : 'DETAILED';
    if (!order) return hasInvoiceDetails(current) ? { ...invoiceHeader(current), displayMode } : undefined;
    const customerTaxId = current.customerTaxId.trim();
    const sameTaxId = customerTaxId !== '' && customerTaxId === (order.customerTaxId?.trim() || '');
    return {
        customerName: current.customerName.trim(),
        customerTaxId,
        ...(customerTaxId
            ? { customerTaxIdType: (sameTaxId && order.customerTaxIdType?.trim()) || DEFAULT_TAX_ID_TYPE }
            : {}),
        displayMode,
    };
}

/** Resumen de una línea para el encabezado plegado del panel. */
export function describeInvoiceDetails(draft: InvoiceDetailsDraft | undefined): string {
    if (!draft || !hasInvoiceDetails(draft)) return 'Consumidor final · con detalle';
    const who = [draft.customerName.trim(), draft.customerTaxId.trim() && `RUC ${draft.customerTaxId.trim()}`]
        .filter(Boolean)
        .join(' · ') || 'Consumidor final';
    return `${who} · ${draft.summary ? 'consumo de restaurante' : 'con detalle'}`;
}

/** Unidades asignadas a un comensal a partir del dueño por unidad de cada ítem. */
export function unitsForPayer(
    items: Array<{ id: number }>,
    owners: Record<number, Array<number | null>>,
    payerIndex: number,
): SplitPlanUnit[] {
    return items
        .map((item) => ({
            orderItemId: item.id,
            quantity: (owners[item.id] || []).filter((owner) => owner === payerIndex).length,
        }))
        .filter((unit) => unit.quantity > 0);
}

export function countOwnedUnits(owners: Array<number | null>, payerIndex: number): number {
    return owners.filter((owner) => owner === payerIndex).length;
}

/** Asigna al comensal la primera unidad libre; devuelve el mismo arreglo si no hay libres. */
export function takeUnit(owners: Array<number | null>, payerIndex: number): Array<number | null> {
    const free = owners.indexOf(null);
    if (free < 0) return owners;
    const next = [...owners];
    next[free] = payerIndex;
    return next;
}

/** Libera la última unidad del comensal. */
export function releaseUnit(owners: Array<number | null>, payerIndex: number): Array<number | null> {
    const last = owners.lastIndexOf(payerIndex);
    if (last < 0) return owners;
    const next = [...owners];
    next[last] = null;
    return next;
}

/**
 * Payers del plan (PUT /orders/:id/split-plan). En evenly/by-amount no hay ítems asignables,
 * así que el server fuerza SUMMARY; aquí también se envía SUMMARY para que coincida.
 */
export function buildSplitPlanPayers(input: {
    strategy: SplitPlanStrategy;
    payers: Array<{ id: string; payerName: string; amount: number; units?: SplitPlanUnit[] }>;
    details: Record<string, InvoiceDetailsDraft | undefined>;
}): SplitPlanPayer[] {
    return input.payers.map((payer) => {
        const draft = input.details[payer.id] ?? EMPTY_INVOICE_DETAILS;
        const summary = input.strategy !== 'by-items' || draft.summary;
        return {
            payerName: payer.payerName,
            amount: payer.amount,
            ...invoiceHeader(draft),
            displayMode: summary ? 'SUMMARY' : 'DETAILED',
            ...(input.strategy === 'by-items' ? { units: payer.units ?? [] } : {}),
        };
    });
}

/** Pago ACTIVO de la orden tal como lo devuelve el resumen de pagos. */
export interface ActivePaymentRow {
    payerName?: string | null;
    amount: number | string;
}

const payerIdentity = (name: string | null | undefined) => (name || '').trim().toLocaleLowerCase('es-NI');
const toCents = (value: number | string) => Math.round(Number(value) * 100);

/**
 * Saldo pendiente (centavos) de cada comensal de un plan guardado según los pagos ACTIVOS.
 * null = los pagos no son de ese plan (alguno sin comensal, de otro nombre o por más de su parte):
 * el cobro no puede retomarse como facturas por comensal. Misma regla que el server.
 */
export function pendingCentsByPayer(payers: SplitPlanPayer[], payments: ActivePaymentRow[]): number[] | null {
    const paid = new Map<string, number>();
    for (const payment of payments) {
        const identity = payerIdentity(payment.payerName);
        paid.set(identity, (paid.get(identity) || 0) + toCents(payment.amount));
    }
    const identities = payers.map((payer) => payerIdentity(payer.payerName));
    if (Array.from(paid.keys()).some((identity) => !identities.includes(identity))) return null;
    const pending = payers.map((payer, index) => toCents(payer.amount) - (paid.get(identities[index]) || 0));
    return pending.some((cents) => cents < 0) ? null : pending;
}

/** Dueño por unidad de cada ítem a partir de las unidades guardadas en el plan. */
export function ownersFromPlan(
    items: Array<{ id: number; quantity: number }>,
    payers: SplitPlanPayer[],
): Record<number, Array<number | null>> {
    return Object.fromEntries(items.map((item) => {
        const owners: Array<number | null> = [];
        payers.forEach((payer, payerIndex) => {
            const quantity = payer.units?.find((unit) => unit.orderItemId === item.id)?.quantity ?? 0;
            for (let unit = 0; unit < quantity && owners.length < item.quantity; unit += 1) owners.push(payerIndex);
        });
        while (owners.length < item.quantity) owners.push(null);
        return [item.id, owners];
    }));
}

export function draftFromPlanPayer(payer: SplitPlanPayer): InvoiceDetailsDraft {
    return {
        customerName: payer.customerName ?? '',
        customerTaxId: payer.customerTaxId ?? '',
        summary: payer.displayMode === 'SUMMARY',
    };
}
