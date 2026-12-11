import prisma from '../utils/prisma';
import type { PaymentMethodType, Prisma } from '@prisma/client';
import { DEFAULT_COMPANY_SETTINGS } from './setting.service';
import { isValidTimeZone, zonedDateKey } from '../utils/timezone';
import { OrderService } from './order.service';
import { CashShiftService } from './cash-shift.service';
import { SETTLEMENT_TRANSACTION_OPTIONS, transactionWithP2034Retry } from '../utils/transaction-retry';
import { claimPromotionUsageAtSettlement, getActivePromotionReservation } from './promotion.service';
import { SettingService, validateConfiguredFiscalTaxId } from './setting.service';
import { normalizePayerIdentity, parseStoredSplitPlan, splitPlanPaymentStatus } from './split-bill.service';

export interface PaymentInvoiceOptions {
    customerName?: unknown;
    customerTaxId?: unknown;
    customerTaxIdType?: unknown;
    displayMode?: unknown;
}

/** Normalized invoice header captured with the payment (undefined = unchanged). */
interface NormalizedInvoiceOptions {
    customerName?: string | null;
    customerTaxId?: string | null;
    customerTaxIdType?: string | null;
    displayMode?: 'DETAILED' | 'SUMMARY';
}

export class PaymentService {
    private static normalizeMoney(value: unknown): { amount: number; cents: number } {
        const raw = Number(value);
        if (!Number.isFinite(raw) || raw <= 0) {
            throw new Error('Amount must be a positive number');
        }
        const cents = Math.round(raw * 100);
        if (Math.abs(raw - cents / 100) > 1e-9) {
            throw new Error('Amount must have at most two decimal places');
        }
        return { amount: cents / 100, cents };
    }

    private static normalizeOptionalText(value: unknown, field: string): string | null {
        if (value === undefined || value === null) return null;
        const normalized = String(value).trim();
        if (!normalized) return null;
        if (normalized.length > 191) throw new Error(`${field} is too long`);
        return normalized;
    }

    /**
     * Shared Table -> Order lock order (same as order creation, prefactura and
     * fiscal issuance). The table is read in a preflight outside the
     * transaction and re-checked (lockCurrentTableIfMoved) after both locks are held.
     */
    private static async lockTableThenOrder(
        tx: Prisma.TransactionClient,
        companyId: number,
        orderId: number,
        candidateTableId: number | null
    ) {
        if (candidateTableId !== null) {
            await tx.$queryRaw`SELECT id FROM \`Table\` WHERE id = ${candidateTableId} AND companyId = ${companyId} FOR UPDATE`;
        }
        await tx.$queryRaw`SELECT id FROM \`Order\` WHERE id = ${orderId} AND companyId = ${companyId} FOR UPDATE`;
    }

    /**
     * The preflight table can only be stale if the order was moved between
     * the preflight and the Order lock. In that rare case fall back to locking
     * the order's current table now (pre-existing Order -> Table behaviour);
     * the retry helper covers the residual deadlock window.
     */
    private static async lockCurrentTableIfMoved(
        tx: Prisma.TransactionClient,
        companyId: number,
        actualTableId: number | null | undefined,
        candidateTableId: number | null
    ) {
        const actual = actualTableId ?? null;
        if (actual !== null && actual !== candidateTableId) {
            await tx.$queryRaw`SELECT id FROM \`Table\` WHERE id = ${actual} AND companyId = ${companyId} FOR UPDATE`;
        }
    }

    private static async resolveCompanyTimezone(
        tx: Prisma.TransactionClient,
        companyId: number
    ): Promise<string> {
        const name = `${companyId}_timezone`;
        const setting = await tx.setting.findUnique({
            where: { companyId_name: { companyId, name } },
            select: { value: true }
        });
        const configured = setting?.value?.trim();
        return configured && isValidTimeZone(configured)
            ? configured
            : DEFAULT_COMPANY_SETTINGS.timezone;
    }

    /** Cash IN/OUT must land on a same-calendar-day open shift (company timezone). */
    private static async assertCurrentDayCashShift(
        tx: Prisma.TransactionClient,
        companyId: number,
        shiftStartDate: Date
    ): Promise<void> {
        const timezone = await this.resolveCompanyTimezone(tx, companyId);
        const shiftDay = zonedDateKey(new Date(shiftStartDate), timezone);
        const today = zonedDateKey(new Date(), timezone);
        if (shiftDay !== today) {
            throw new Error(
                'Tiene un turno de caja de un día anterior; ciérrelo y abra uno nuevo antes de registrar efectivo'
            );
        }
    }

    /** Shift a cash IN/OUT of `userId` in `branchId` at `at` goes to: own shift, else the branch central shift. */
    private static async resolveOpenCashShift(
        tx: Prisma.TransactionClient,
        companyId: number,
        userId: number,
        branchId: number,
        at: Date
    ) {
        return CashShiftService.resolveShiftFor(tx, { userId, companyId, branchId, at });
    }

    /** Same-day check on the resolved shift; a central (someone else's) shift names its cashier. */
    private static async assertCashShiftDay(
        tx: Prisma.TransactionClient,
        companyId: number,
        shift: { userId: number; startDate: Date; userName: string },
        userId: number
    ): Promise<void> {
        if (shift.userId === userId) {
            await this.assertCurrentDayCashShift(tx, companyId, shift.startDate);
            return;
        }
        const timezone = await this.resolveCompanyTimezone(tx, companyId);
        if (zonedDateKey(new Date(shift.startDate), timezone) !== zonedDateKey(new Date(), timezone)) {
            throw new Error(`La caja abierta de ${shift.userName} es de otro día: pídele que la cierre y abra una nueva.`);
        }
    }

    private static async assertActiveCashLedger(
        tx: Prisma.TransactionClient,
        payment: { id: number; amount: unknown },
        companyId: number,
        branchId: number
    ): Promise<void> {
        const movements = await tx.cashMovement.findMany({
            where: { reference: { in: [`PAY-${payment.id}`, `REV-PAY-${payment.id}`] } },
            select: {
                type: true,
                amount: true,
                reference: true,
                shift: { select: { companyId: true, cashRegister: { select: { branchId: true } } } }
            }
        });
        const amountCents = Math.round(Number(payment.amount) * 100);
        const inboundReference = movements.filter((movement) => movement.reference === `PAY-${payment.id}`);
        const validInbound = inboundReference.filter((movement) =>
            movement.type === 'IN'
            && Math.round(Number(movement.amount) * 100) === amountCents
            && movement.shift.companyId === companyId
            && movement.shift.cashRegister.branchId === branchId
        );
        if (inboundReference.length !== 1 || validInbound.length !== 1) {
            throw new Error('El pago en efectivo no tiene exactamente un asiento PAY íntegro; requiere remediación manual');
        }
        if (movements.some((movement) => movement.reference === `REV-PAY-${payment.id}`)) {
            throw new Error('El pago activo ya tiene un contramovimiento de caja; requiere remediación manual');
        }
    }

    private static async normalizeInvoiceOptions(
        companyId: number,
        input: PaymentInvoiceOptions | undefined
    ): Promise<NormalizedInvoiceOptions | null> {
        if (input === undefined || input === null) return null;
        if (typeof input !== 'object' || Array.isArray(input)) throw new Error('invoiceOptions inválido');
        const text = (value: unknown, field: string, max: number): string | null | undefined => {
            if (value === undefined) return undefined;
            if (value === null) return null;
            if (typeof value !== 'string') throw new Error(`${field} debe ser texto`);
            const trimmed = value.trim();
            if (trimmed.length > max) throw new Error(`${field} es demasiado largo`);
            return trimmed || null;
        };
        const result: NormalizedInvoiceOptions = {
            customerName: text(input.customerName, 'El nombre del cliente', 191),
            customerTaxId: text(input.customerTaxId, 'El RUC del cliente', 100),
            customerTaxIdType: text(input.customerTaxIdType, 'El tipo de identificación', 50)
        };
        if (input.displayMode !== undefined && input.displayMode !== null && input.displayMode !== '') {
            if (input.displayMode !== 'DETAILED' && input.displayMode !== 'SUMMARY') {
                throw new Error('displayMode debe ser DETAILED o SUMMARY');
            }
            result.displayMode = input.displayMode;
        }
        if (result.customerTaxId) {
            const settings = await SettingService.getAll(companyId);
            validateConfiguredFiscalTaxId(result.customerTaxId, settings, 'La identificación tributaria del cliente');
        }
        return result;
    }

    static async getByOrderId(orderId: number, companyId: number) {
        return await prisma.payment.findMany({
            where: { orderId, order: { companyId } },
            include: {
                paymentMethod: {
                    select: {
                        id: true,
                        name: true,
                        type: true
                    }
                }
            },
            orderBy: {
                id: 'asc'
            }
        });
    }

    static async create(companyId: number, data: {
        orderId: number;
        paymentMethodId: number;
        amount: number;
        reference?: string;
        payerName?: string;
        idempotencyKey?: string;
        warehouseId?: number;
        invoiceOptions?: PaymentInvoiceOptions;
    }, userId: number) {
        const { amount, cents: amountCents } = this.normalizeMoney(data.amount);
        if (!Number.isInteger(data.orderId) || data.orderId <= 0) throw new Error('Invalid order id');
        if (!Number.isInteger(data.paymentMethodId) || data.paymentMethodId <= 0) throw new Error('Invalid payment method id');
        const requestedWarehouseId = data.warehouseId === undefined
            ? null
            : Number(data.warehouseId);
        if (
            requestedWarehouseId !== null
            && (!Number.isInteger(requestedWarehouseId) || requestedWarehouseId <= 0)
        ) {
            throw new Error('warehouseId inválido');
        }
        const reference = this.normalizeOptionalText(data.reference, 'Reference');
        const payerName = this.normalizeOptionalText(data.payerName, 'Payer name');
        const idempotencyKey = this.normalizeOptionalText(data.idempotencyKey, 'Idempotency key');
        const invoiceOptions = await this.normalizeInvoiceOptions(companyId, data.invoiceOptions);

        const candidate = await prisma.order.findFirst({
            where: { id: data.orderId, companyId },
            select: { tableId: true }
        });
        const candidateTableId = candidate?.tableId ?? null;

        // ALL validation and writes inside a single transaction to prevent race conditions
        let deliverAfterCommit = false;
        const settled = await transactionWithP2034Retry(async (tx) => {
            deliverAfterCommit = false;
            // Pessimistic lock in the shared Table -> Order order: prevents
            // concurrent payments on the same order and lock-order deadlocks
            // against prefactura/invoice/order creation on the same table.
            await this.lockTableThenOrder(tx, companyId, data.orderId, candidateTableId);

            const order = await tx.order.findFirst({
                where: { id: data.orderId, companyId },
                include: {
                    payments: { where: { status: 'ACTIVE' } },
                    splitPlan: { select: { strategy: true, payers: true } },
                    splitInvoices: { select: { id: true }, take: 1 }
                }
            });

            if (!order) {
                throw new Error('Order not found');
            }
            await this.lockCurrentTableIfMoved(tx, companyId, order.tableId, candidateTableId);

            const actor = await tx.user.findFirst({
                where: { id: userId, companyId, status: 'ACTIVE' },
                select: { id: true }
            });
            if (!actor) throw new Error('Invalid user for this company');

            if (idempotencyKey) {
                const existing = await tx.payment.findUnique({
                    where: { orderId_idempotencyKey: { orderId: order.id, idempotencyKey } },
                    include: { paymentMethod: true }
                });
                if (existing) {
                    if (existing.status === 'REVERSED') {
                        throw new Error('Idempotency key belongs to a reversed payment and cannot be reused');
                    }
                    const sameRequest = Math.round(Number(existing.amount) * 100) === amountCents
                        && existing.paymentMethodId === data.paymentMethodId
                        && (existing.reference || null) === reference
                        && (existing.payerName || null) === payerName
                        && (existing.settlementWarehouseId ?? null) === requestedWarehouseId;
                    if (!sameRequest) throw new Error('Idempotency key reused with different payment data');
                    if (existing.methodType === 'CASH') {
                        await this.assertActiveCashLedger(tx, existing, companyId, order.branchId);
                    }
                    return existing;
                }
            }

            // Backward-compatible retries of historical pay-and-deliver rows
            // return above. No new payment may couple finance to delivery.
            if (requestedWarehouseId !== null) {
                throw new Error(
                    'No se puede incluir warehouseId al registrar pagos; entregue la orden mediante la acción Entregar'
                );
            }

            if (!order.preInvoicedAt && !order.invoiceNumber?.trim()) {
                throw new Error('Debe emitir la prefactura de la orden antes de procesar cualquier pago');
            }
            // Idempotent replay is resolved above. Every new mutation after a
            // fiscal counterdocument must fail closed: a partially credited sale
            // is still fully settled for its reduced net balance and must never
            // be reopened for collection.
            if (order.invoiceNumber && order.invoiceFiscalStatus !== 'ISSUED') {
                throw new Error('La factura ya tiene un contraflujo fiscal y no admite nuevos pagos');
            }

            // Lock and re-read the semantic method inside the same transaction.
            // An administrator cannot deactivate or re-type it between validation
            // and the corresponding cash ledger decision.
            await tx.$queryRaw`SELECT id FROM \`PaymentMethod\` WHERE id = ${data.paymentMethodId} FOR UPDATE`;
            const paymentMethod = await tx.paymentMethod.findFirst({
                where: {
                    id: data.paymentMethodId,
                    active: true,
                    OR: [{ companyId }, { companyId: null }]
                },
                select: { id: true, type: true }
            });
            if (!paymentMethod) throw new Error('Invalid or inactive payment method');
            const methodType: PaymentMethodType = paymentMethod.type;
            const isCash = methodType === 'CASH';

            if (order.financialStatus === 'PAID') {
                throw new Error('Order already paid');
            }

            if (order.status === 'CANCELLED') {
                throw new Error('Cannot pay cancelled orders');
            }

            // Calculate total paid INSIDE the transaction
            const totalCents = Math.round(Number(order.total) * 100);
            const totalPaidCents = order.payments.reduce((sum: number, p: { amount: unknown }) => sum + Math.round(Number(p.amount) * 100), 0);
            const remainingCents = totalCents - totalPaidCents;

            if (amountCents > remainingCents) {
                throw new Error(`Amount exceeds remaining balance. Remaining: ${(remainingCents / 100).toFixed(2)}`);
            }
            if (invoiceOptions && !order.invoiceNumber) {
                // Header of the invoice that this settlement will issue.
                await tx.order.update({
                    where: { id: order.id },
                    data: {
                        ...(invoiceOptions.customerName !== undefined ? { customerName: invoiceOptions.customerName } : {}),
                        ...(invoiceOptions.customerTaxId !== undefined ? {
                            customerTaxId: invoiceOptions.customerTaxId,
                            customerTaxIdType: invoiceOptions.customerTaxId ? (invoiceOptions.customerTaxIdType ?? null) : null
                        } : {}),
                        ...(invoiceOptions.displayMode ? { invoiceDisplayMode: invoiceOptions.displayMode } : {})
                    }
                });
            }
            if (order.splitInvoices?.length) {
                // Already invoiced per diner (one invoice was annulled and its
                // payment reversed): only that diner's share can be collected,
                // under their name, so the replacement invoice matches.
                const plan = order.splitPlan ? parseStoredSplitPlan(order.splitPlan) : null;
                const payerIndex = plan
                    ? plan.payers.findIndex((payer) => normalizePayerIdentity(payer.payerName) === normalizePayerIdentity(payerName))
                    : -1;
                if (!plan || !payerName || payerIndex < 0
                    || amountCents > splitPlanPaymentStatus(plan, order.payments).pendingCents[payerIndex]) {
                    throw new Error('La orden se factura por comensal: cobre desde «Dividir cuenta» al comensal pendiente, con su nombre y monto');
                }
            } else if (!payerName && order.splitPlan) {
                // A leg without a diner means the bill is not being split:
                // the stored per-diner plan no longer applies.
                await tx.orderSplitPlan.deleteMany({ where: { orderId: order.id } });
            }

            const payment = await tx.payment.create({
                data: {
                    orderId: data.orderId,
                    paymentMethodId: data.paymentMethodId,
                    methodType,
                    amount,
                    reference,
                    payerName,
                    idempotencyKey,
                    // Payment rows are financial facts only. Physical stock
                    // consumption belongs to delivery (explicit, or automatic
                    // once the order is settled and released by the kitchen).
                    settlementWarehouseId: null,
                    registeredById: userId
                },
                include: {
                    paymentMethod: true
                }
            });

            // If payment is CASH, record movement in the shift it is attributed to:
            // the user's own open shift, else the branch central shift.
            if (isCash) {
                // Resolve at the payment's own timestamp, the instant the report attributes it by.
                const activeShift = await this.resolveOpenCashShift(
                    tx, companyId, userId, order.branchId, payment.createdAt ?? new Date()
                );

                if (!activeShift) {
                    throw new Error('No hay caja abierta en esta sucursal: pide al cajero que abra turno.');
                }
                await this.assertCashShiftDay(tx, companyId, activeShift, userId);

                // Serialize with shift close. Otherwise this payment can observe
                // an open shift and post cash after a concurrent close commits.
                await tx.$queryRaw`SELECT id FROM \`CashShift\` WHERE id = ${activeShift.id} AND companyId = ${companyId} FOR UPDATE`;
                const lockedShift = await tx.cashShift.findFirst({
                    where: {
                        id: activeShift.id,
                        userId: activeShift.userId,
                        companyId,
                        endDate: null,
                        cashRegister: { branchId: order.branchId }
                    },
                    select: { id: true, cashRegisterId: true, startDate: true }
                });
                if (!lockedShift) {
                    throw new Error('El turno de caja fue cerrado durante el cobro; vuelva a intentarlo');
                }
                await this.assertCashShiftDay(tx, companyId, { ...activeShift, startDate: lockedShift.startDate }, userId);

                await tx.cashMovement.create({
                    data: {
                        shiftId: lockedShift.id,
                        type: 'IN',
                        amount,
                        description: `Venta Orden #${data.orderId}`,
                        reference: `PAY-${payment.id}`
                    }
                });
                if (order.cashRegisterId && order.cashRegisterId !== lockedShift.cashRegisterId) {
                    throw new Error('La orden ya está asociada a otra caja registradora');
                }
                if (!order.cashRegisterId) {
                    await tx.order.update({ where: { id: order.id }, data: { cashRegisterId: lockedShift.cashRegisterId } });
                }
            }

            // Check if order is fully paid
            const newTotalPaidCents = totalPaidCents + amountCents;

            if (newTotalPaidCents >= totalCents) {
                await tx.order.update({
                    where: { id: data.orderId },
                    data: { financialStatus: 'PAID', closedAt: new Date() }
                });

                // A use reserved when the prefactura was issued is honored
                // here (never claimed twice); unreserved orders claim now.
                await claimPromotionUsageAtSettlement(tx, {
                    companyId,
                    orderId: order.id,
                    discountCode: order.discountCode
                });

                // A settled order whose kitchen work is fully released is handed
                // over right after this payment commits (its own transaction, so
                // an inventory problem never blocks the charge). Not-yet-released
                // orders are delivered automatically by the kitchen release.
                deliverAfterCommit = order.status === 'READY';

                if (order.tableId) {
                    // Full payment, not fiscal issuance, releases the account.
                    // Reconcile under the same transaction so no concurrent
                    // order can steal or retain a stale table state.
                    await OrderService.reconcileTableAccount(
                        tx,
                        companyId,
                        order.tableId,
                        userId,
                        `Orden facturada #${order.id} liberada después del pago total`
                    );
                }
            } else {
                await tx.order.update({
                    where: { id: data.orderId },
                    data: { financialStatus: 'PARTIAL', closedAt: null }
                });
            }

            return payment;
        }, SETTLEMENT_TRANSACTION_OPTIONS);
        if (deliverAfterCommit) {
            await OrderService.autoDeliverIfSettled(data.orderId, companyId, userId);
        }
        return settled;
    }

    static async delete(id: number, companyId: number, userId: number, reversalReason?: string) {
        if (!reversalReason?.trim()) throw new Error('Reversal reason is required');
        const target = await prisma.payment.findFirst({
            where: { id, status: 'ACTIVE', order: { companyId } },
            select: { orderId: true, order: { select: { tableId: true } } }
        });

        if (!target) {
            throw new Error('Payment not found');
        }

        return await transactionWithP2034Retry(async (tx) => {
            // Serialize payment removal with payment creation, order completion
            // and cancellation. The status alone is not an inventory marker: a
            // fully-paid order may already be DELIVERED.
            await this.lockTableThenOrder(tx, companyId, target.orderId, target.order?.tableId ?? null);

            const payment = await tx.payment.findFirst({
                where: { id, orderId: target.orderId, status: 'ACTIVE', order: { companyId } },
                include: {
                    fiscalCreditNoteRefunds: true,
                    order: {
                        include: { payments: { where: { status: 'ACTIVE' } } }
                    }
                }
            });
            if (!payment) throw new Error('Payment not found');
            await this.lockCurrentTableIfMoved(tx, companyId, payment.order.tableId, target.order?.tableId ?? null);
            if (
                (payment.fiscalCreditNoteRefunds || []).length > 0
                || ['PARTIALLY_CREDITED', 'CREDITED'].includes(payment.order.invoiceFiscalStatus)
            ) {
                throw new Error('El pago ya participa en una nota de crédito; use exclusivamente el contraflujo fiscal');
            }
            const actor = await tx.user.findFirst({
                where: { id: userId, companyId, status: 'ACTIVE' },
                select: { id: true }
            });
            if (!actor) throw new Error('Invalid user for this company');
            // Preserve the original payment and cash IN as immutable ledger rows.
            // A cash refund is represented by a compensating OUT movement in an
            // OPEN shift. Never mutate a closed shift: doing so would rewrite its
            // historical arqueo after it was signed off.
            if (payment.methodType === 'CASH') {
                await this.assertActiveCashLedger(tx, payment, companyId, payment.order.branchId);
                // Same attribution as the charge: own open shift, else the branch central shift.
                // The refund happens now: resolve the box open at refund time (spec: "a la hora de la devolución").
                const refundShift = await this.resolveOpenCashShift(tx, companyId, userId, payment.order.branchId, new Date());
                if (!refundShift) {
                    throw new Error('Debe abrir un turno de caja en la sucursal de la orden para registrar el reembolso en efectivo');
                }
                await this.assertCashShiftDay(tx, companyId, refundShift, userId);
                await tx.$queryRaw`SELECT id FROM \`CashShift\` WHERE id = ${refundShift.id} AND companyId = ${companyId} FOR UPDATE`;
                const lockedRefundShift = await tx.cashShift.findFirst({
                    where: {
                        id: refundShift.id,
                        userId: refundShift.userId,
                        companyId,
                        endDate: null,
                        cashRegister: { branchId: payment.order.branchId }
                    },
                    select: { id: true, startDate: true }
                });
                if (!lockedRefundShift) throw new Error('El turno de caja para el reembolso ya fue cerrado');
                await this.assertCashShiftDay(tx, companyId, { ...refundShift, startDate: lockedRefundShift.startDate }, userId);
                await tx.cashMovement.create({
                    data: {
                        shiftId: lockedRefundShift.id,
                        type: 'OUT',
                        amount: payment.amount,
                        description: `Reverso Pago #${id} Orden #${payment.orderId}`,
                        reference: `REV-PAY-${id}`
                    }
                });

            }

            await tx.payment.update({
                where: { id },
                data: { status: 'REVERSED', reversedAt: new Date(), reversedById: userId, reversalReason: reversalReason.trim() }
            });

            const totalBeforeCents = payment.order.payments.reduce(
                (sum, current) => sum + Math.round(Number(current.amount) * 100),
                0
            );
            const remainingPaidCents = payment.order.payments
                .filter((p) => p.id !== id)
                .reduce((sum, current) => sum + Math.round(Number(current.amount) * 100), 0);
            const orderTotalCents = Math.round(Number(payment.order.total) * 100);
            const wasFullyPaid = totalBeforeCents >= orderTotalCents;
            const becomesUnderpaid = remainingPaidCents < orderTotalCents;
            const financialStatus = remainingPaidCents === 0
                ? 'UNPAID'
                : (remainingPaidCents >= orderTotalCents ? 'PAID' : 'PARTIAL');

            await tx.order.update({
                where: { id: payment.orderId },
                data: {
                    financialStatus,
                    ...(becomesUnderpaid ? { closedAt: null } : {})
                }
            });

            if (payment.order.tableId && becomesUnderpaid) {
                // Reversing a fully settled payment reopens the debt even though
                // the immutable invoice remains issued. The table must be
                // occupied again until payment or fiscal cancellation resolves it.
                await OrderService.reconcileTableAccount(
                    tx,
                    companyId,
                    payment.order.tableId,
                    userId,
                    `Pago #${payment.id} revertido; la cuenta de la orden #${payment.orderId} quedó pendiente`
                );
            }

            await tx.auditLog.create({
                data: {
                    companyId,
                    entityType: 'Payment',
                    entityId: id,
                    action: 'PAYMENT_REVERSED',
                    userId,
                    details: {
                        orderId: payment.orderId,
                        invoiceNumber: payment.order.invoiceNumber,
                        amount: Number(payment.amount),
                        methodType: payment.methodType,
                        reason: reversalReason.trim(),
                        resultingFinancialStatus: financialStatus
                    }
                }
            });

            if (wasFullyPaid && becomesUnderpaid) {
                // Financial reversal changes only the financial lifecycle. The
                // kitchen/delivery status and physical stock are independent facts.
                // Promotion usage is financial-state based: it was counted
                // when the order first became fully paid, regardless of later
                // operational status changes.
                // A prefactura reservation stays held: the order is still
                // pre-invoiced and must settle with its promotion. Only
                // unreserved (claimed-at-payment) uses are returned here.
                const reservation = payment.order.discountCode
                    ? await getActivePromotionReservation(tx, companyId, payment.orderId)
                    : null;
                if (payment.order.discountCode && !reservation) {
                    const promo = await tx.promotion.findFirst({
                        where: { companyId, code: payment.order.discountCode.toUpperCase() },
                        select: { id: true, usageCount: true }
                    });
                    if (promo && promo.usageCount > 0) {
                        await tx.promotion.update({
                            where: { id: promo.id },
                            data: { usageCount: { decrement: 1 } }
                        });
                    }
                }
            }

            return { success: true };
        });
    }

    // Get payment summary for an order
    static async getOrderPaymentSummary(orderId: number, companyId: number) {
        const order = await prisma.order.findFirst({
            where: { id: orderId, companyId },
            include: {
                fiscalCreditNotes: { select: { total: true } },
                payments: {
                    include: {
                        paymentMethod: true,
                        fiscalCreditNoteRefunds: { select: { amount: true } }
                    }
                }
            }
        });

        if (!order) {
            throw new Error('Order not found');
        }

        const grossTotalCents = Math.round(Number(order.total) * 100);
        const creditedCents = order.fiscalCreditNotes.reduce(
            (sum, note) => sum + Math.round(Number(note.total) * 100),
            0
        );
        const grossPaidCents = order.payments.reduce(
            (sum, payment) => sum + Math.round(Number(payment.amount) * 100),
            0
        );
        const refundedCents = order.payments.reduce((sum, payment) => {
            const allocations = payment.fiscalCreditNoteRefunds.reduce(
                (refundSum, refund) => refundSum + Math.round(Number(refund.amount) * 100),
                0
            );
            // Legacy/manual all-or-nothing reversals have no allocation rows.
            return sum + (allocations > 0
                ? allocations
                : payment.status === 'REVERSED' ? Math.round(Number(payment.amount) * 100) : 0);
        }, 0);
        const netTotalCents = grossTotalCents - creditedCents;
        const netPaidCents = grossPaidCents - refundedCents;
        if (netTotalCents < 0 || netPaidCents < 0 || netPaidCents > netTotalCents) {
            throw new Error('El ledger neto de factura, pagos y devoluciones no concilia');
        }
        const activePayments = order.payments.filter((payment) => payment.status === 'ACTIVE');

        return {
            orderId,
            // Legacy aliases now expose the actionable net balance. Explicit
            // gross fields preserve the immutable original sale for audit.
            total: netTotalCents / 100,
            totalPaid: netPaidCents / 100,
            remaining: (netTotalCents - netPaidCents) / 100,
            grossTotal: grossTotalCents / 100,
            credited: creditedCents / 100,
            refunded: refundedCents / 100,
            netTotal: netTotalCents / 100,
            grossPaid: grossPaidCents / 100,
            netPaid: netPaidCents / 100,
            status: order.financialStatus,
            operationalStatus: order.status,
            payments: activePayments
        };
    }
}
