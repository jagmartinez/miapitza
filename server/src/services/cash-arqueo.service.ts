import type { Prisma } from '@prisma/client';
import prisma from '../utils/prisma';
import { dotNovedades, llamarSinFallo } from '../dot-connector/novedades/ganchos';
import { SettingService } from './setting.service';
import { SettingsScopeService } from './settings-scope.service';
import { CashError } from './cash-errors';
import { CashShiftService } from './cash-shift.service';
import { zonedDateKey } from '../utils/timezone';
import { OPENING_COUNT_TYPES, openingCountFromRows } from './cash-opening-count';
import {
    CashMovementReportService,
    summarizeCashMovements
} from './cash-movement-report.service';

/**
 * Cash Register Arqueo Service
 * Detailed cash counting and reconciliation
 */
/** Roles that may close a cash shift opened by another user. */
export const SHIFT_CLOSE_SUPERVISOR_ROLES: ReadonlySet<string> = new Set(['ADMIN', 'SUPERADMIN']);
/** Roles that may close another user's shift only when it belongs to their own branch. */
export const SHIFT_CLOSE_BRANCH_SUPERVISOR_ROLES: ReadonlySet<string> = new Set(['CAJERO']);

/** Amount-free message for non-admin callers: the blind count must not leak the difference. */
const CLOSE_REASON_MESSAGE = 'Este turno es de hoy y es de otra persona: escribe el motivo del cierre.';
const BLIND_EXCEEDS_MESSAGE = 'La diferencia excede la tolerancia. Llama a un supervisor.';

export class ShiftCloseForbiddenError extends Error {
    readonly statusCode = 403;
    constructor() {
        super('Solo el cajero que abrió el turno, un cajero de su sucursal o un administrador puede cerrarlo');
        this.name = 'ShiftCloseForbiddenError';
    }
}

export class CashArqueoService {
    /** Reconciliation tolerance of the shift's branch (falls back to the company value). */
    static async resolveTolerance(shiftId: number, companyId: number): Promise<number> {
        const shift = await prisma.cashShift.findFirst({
            where: { id: shiftId, companyId },
            select: { cashRegister: { select: { branchId: true } } }
        });
        return SettingsScopeService.getNumber(companyId, shift?.cashRegister?.branchId ?? null, 'cash_reconciliation_tolerance');
    }

    private static hasPhysicalBreakdown(breakdown?: {
        bills?: { denomination: number; count: number }[];
        coins?: { denomination: number; count: number }[];
        usdBills?: { denomination: number; count: number }[];
    }): boolean {
        return breakdown !== undefined
            && (
                Array.isArray(breakdown.bills)
                || Array.isArray(breakdown.coins)
                || Array.isArray(breakdown.usdBills)
            );
    }

    // Acceptable cash count difference (in córdobas) before a shift is flagged.
    private static calculateCountedAmount(breakdown: {
        bills?: { denomination: number; count: number }[];
        coins?: { denomination: number; count: number }[];
        usdBills?: { denomination: number; count: number }[];
        exchangeRate?: number;
    }) {
        const rows = [...(breakdown.bills || []), ...(breakdown.coins || []), ...(breakdown.usdBills || [])];
        if (rows.some((row) => !Number.isFinite(row.denomination) || row.denomination <= 0 || !Number.isInteger(row.count) || row.count < 0)) {
            throw new CashError('El desglose contiene denominaciones o cantidades inválidas', 400, 'CASH_INVALID_BREAKDOWN');
        }
        if (breakdown.exchangeRate !== undefined && (!Number.isFinite(breakdown.exchangeRate) || breakdown.exchangeRate < 0)) {
            throw new CashError('La tasa de cambio no es válida', 400, 'CASH_INVALID_BREAKDOWN');
        }
        const billsTotal = (breakdown.bills || []).reduce((sum, b) => sum + (b.denomination * b.count), 0);
        const coinsTotal = (breakdown.coins || []).reduce((sum, c) => sum + (c.denomination * c.count), 0);
        const usdTotal = (breakdown.usdBills || []).reduce((sum, b) => sum + (b.denomination * b.count), 0);
        // USD counted at rate 0 silently understates the arqueo — fail closed.
        if (usdTotal > 0 && (!Number.isFinite(breakdown.exchangeRate) || Number(breakdown.exchangeRate) <= 0)) {
            throw new CashError('Debe indicar una tasa de cambio mayor a cero cuando hay billetes en USD', 400, 'CASH_EXCHANGE_RATE_REQUIRED');
        }
        const exchangeRate = usdTotal > 0 ? Number(breakdown.exchangeRate) : (breakdown.exchangeRate || 0);
        const usdInCordobas = usdTotal * exchangeRate;

        return {
            billsTotal,
            coinsTotal,
            usdTotal,
            usdInCordobas,
            exchangeRate,
            totalCounted: Math.round((billsTotal + coinsTotal + usdInCordobas) * 100) / 100
        };
    }

    private static classifyDifference(difference: number, tolerance: number) {
        return classifyCashDifference(difference, tolerance);
    }

    /**
     * Get detailed cash breakdown for a shift
     */
    static async getShiftDetails(shiftId: number, companyId: number) {
        const shift = await prisma.cashShift.findFirst({
            where: { id: shiftId, companyId },
            include: {
                cashRegister: {
                    select: {
                        id: true,
                        name: true,
                        branchId: true
                    }
                },
                user: {
                    select: {
                        id: true,
                        name: true
                    }
                },
                closedBy: {
                    select: {
                        id: true,
                        name: true
                    }
                },
                movements: {
                    orderBy: { createdAt: 'desc' },
                    include: {
                        supplier: {
                            select: {
                                id: true,
                                name: true
                            }
                        }
                    }
                }
            }
        });

        if (!shift) {
            throw new Error('Turno de caja no encontrado');
        }

        // Fetch counts separately to avoid Prisma issues
        const counts = await prisma.cashCount.findMany({
            where: { shiftId },
            select: {
                id: true,
                type: true,
                denomination: true,
                count: true
            }
        });

        const enrichedMovements = await CashMovementReportService.enrichForReport(
            shift.movements,
            companyId,
            shift.cashRegister.branchId
        );
        const inMovements = enrichedMovements.filter((movement) => movement.type === 'IN');
        const outMovements = enrichedMovements.filter((movement) => movement.type === 'OUT');
        const movementSummary = summarizeCashMovements(shift.movements);

        // Calculate expected vs actual
        const startAmountCents = Math.round(Number(shift.startAmount) * 100);
        const expectedEndAmountCents = startAmountCents
            + Math.round(movementSummary.totalIn * 100)
            - Math.round(movementSummary.totalOut * 100);
        const expectedEndAmount = expectedEndAmountCents / 100;
        const actualEndAmount = shift.endAmount !== null ? Number(shift.endAmount) : null;
        const difference = actualEndAmount !== null
            ? (Math.round(actualEndAmount * 100) - expectedEndAmountCents) / 100
            : null;

        return {
            shift: {
                id: shift.id,
                cashRegister: shift.cashRegister.name,
                user: shift.user.name,
                startDate: shift.startDate,
                endDate: shift.endDate,
                closedBy: shift.closedBy,
                forceClosed: shift.forceClosed,
                closingExchangeRate: shift.closingExchangeRate !== null
                    ? Number(shift.closingExchangeRate)
                    : null,
                status: shift.endDate ? 'CERRADO' : 'ABIERTO',
                notes: shift.notes
            },
            amounts: {
                startAmount: Number(shift.startAmount),
                expectedEndAmount,
                actualEndAmount,
                difference,
                ...movementSummary
            },
            movements: {
                in: inMovements,
                out: outMovements
            },
            openingCount: openingCountFromRows(counts ?? []),
            counts: {
                bills:
                    counts?.filter((c) => c.type === 'BILL').map((c) => ({ denomination: Number(c.denomination), count: c.count })) || [],
                coins:
                    counts?.filter((c) => c.type === 'COIN').map((c) => ({ denomination: Number(c.denomination), count: c.count })) || [],
                usdBills:
                    counts
                        ?.filter((c) => c.type === 'USD_BILL')
                        .map((c) => ({ denomination: Number(c.denomination), count: c.count })) || []
            },
            reconciliation: {
                isBalanced: difference === 0,
                surplus: difference && difference > 0 ? difference : 0,
                deficit: difference && difference < 0 ? Math.abs(difference) : 0
            }
        };
    }

    /** Typed 409 when the shift is already closed; `closedByMe` lets a retrying client treat it as success. */
    private static async assertShiftOpen(shiftId: number, companyId: number, actorId: number) {
        const shift = await prisma.cashShift.findFirst({
            where: { id: shiftId, companyId },
            select: { endDate: true, closedById: true }
        });
        if (shift?.endDate) {
            throw new CashError('El turno de caja ya está cerrado', 409, 'CASH_SHIFT_ALREADY_CLOSED', {
                closedByMe: shift.closedById === actorId
            });
        }
    }

    static async previewClose(
        shiftId: number,
        companyId: number,
        closeData: {
            endAmount?: number;
            notes?: string;
            bills?: { denomination: number; count: number }[];
            coins?: { denomination: number; count: number }[];
            usdBills?: { denomination: number; count: number }[];
            exchangeRate?: number;
        },
        options?: { rejectClosedFor?: number }
    ) {
        if (options?.rejectClosedFor !== undefined) {
            await this.assertShiftOpen(shiftId, companyId, options.rejectClosedFor);
        }
        if (!Number.isFinite(closeData.endAmount) || Number(closeData.endAmount) < 0) {
            throw new Error('El monto contado debe ser un número finito mayor o igual a cero');
        }
        const counted = this.calculateCountedAmount(closeData);
        const endAmount = Number(closeData.endAmount);
        if (
            this.hasPhysicalBreakdown(closeData)
            && Math.round(endAmount * 100) !== Math.round(counted.totalCounted * 100)
        ) {
            throw new CashError(
                `El monto contado (${endAmount.toFixed(2)}) no coincide con el total de denominaciones (${counted.totalCounted.toFixed(2)})`,
                400,
                'CASH_COUNT_MISMATCH'
            );
        }
        const details = await this.getShiftDetails(shiftId, companyId);
        const tolerance = await this.resolveTolerance(shiftId, companyId);
        const differenceSummary = this.classifyDifference(endAmount - details.amounts.expectedEndAmount, tolerance);

        return {
            expectedAmount: details.amounts.expectedEndAmount,
            countedAmount: endAmount,
            countedBreakdown: {
                bills: counted.billsTotal,
                coins: counted.coinsTotal,
                usdBills: counted.usdTotal,
                usdInCordobas: counted.usdInCordobas,
                exchangeRate: counted.exchangeRate
            },
            notes: closeData.notes || '',
            ...differenceSummary
        };
    }

    /**
     * Perform cash count entry (arqueo)
     */
    static async performArqueo(shiftId: number, companyId: number, cashCount: {
        bills: { denomination: number; count: number }[];
        coins: { denomination: number; count: number }[];
        usdBills?: { denomination: number; count: number }[];
        exchangeRate?: number;
        notes?: string;
    }) {
        const shift = await prisma.cashShift.findFirst({
            where: { id: shiftId, companyId }
        });

        if (!shift) {
            throw new Error('Turno de caja no encontrado');
        }

        // Calculate total from count
        const counted = this.calculateCountedAmount(cashCount);

        // Get expected amount
        const details = await this.getShiftDetails(shiftId, companyId);
        const tolerance = await this.resolveTolerance(shiftId, companyId);
        const differenceSummary = this.classifyDifference(counted.totalCounted - details.amounts.expectedEndAmount, tolerance);

        return {
            counted: {
                bills: counted.billsTotal,
                coins: counted.coinsTotal,
                usdBills: counted.usdTotal,
                usdInCordobas: counted.usdInCordobas,
                total: counted.totalCounted
            },
            expected: details.amounts.expectedEndAmount,
            difference: differenceSummary.difference,
            status: differenceSummary.status,
            withinTolerance: differenceSummary.withinTolerance,
            breakdown: {
                bills: cashCount.bills,
                coins: cashCount.coins,
                usdBills: cashCount.usdBills || []
            }
        };
    }

    private static async isSameLocalDay(startDate: Date | null | undefined, companyId: number): Promise<boolean> {
        if (!startDate) return false;
        const timeZone = await SettingService.getTimezone(companyId);
        return zonedDateKey(new Date(startDate), timeZone) === zonedDateKey(new Date(), timeZone);
    }

    /**
     * True when this actor would have to give a reason to close the shift:
     * a non-admin, non-owner (CAJERO of the branch) closing a shift that
     * started today in the company timezone. Same rule as closeShiftWithArqueo.
     */
    static async closeReasonRequired(shiftId: number, companyId: number, actorRoles: string[], actorId: number): Promise<boolean> {
        if (actorRoles.some((role) => SHIFT_CLOSE_SUPERVISOR_ROLES.has(role))) return false;
        const shift = await prisma.cashShift.findFirst({
            where: { id: shiftId, companyId },
            select: { userId: true, startDate: true }
        });
        if (!shift || shift.userId === actorId) return false;
        return this.isSameLocalDay(shift.startDate, companyId);
    }

    /**
     * Close shift with final count
     */
    static async closeShiftWithArqueo(
        shiftId: number,
        companyId: number,
        endAmount: number,
        actorRoles: string[],
        actorId: number,
        notes?: string,
        breakdown?: {
            bills?: { denomination: number; count: number }[];
            coins?: { denomination: number; count: number }[];
            usdBills?: { denomination: number; count: number }[];
            exchangeRate?: number;
        },
        options?: {
            forceClose?: boolean;
            /** Sucursal activa del actor; sin ella un CAJERO solo cierra su propio turno. */
            actorBranchId?: number;
        }
    ) {
        if (!Number.isFinite(endAmount) || endAmount < 0) {
            throw new Error('El monto de cierre debe ser un número finito mayor o igual a cero');
        }
        if (!Number.isInteger(actorId) || actorId <= 0) {
            throw new Error('El actor de cierre no es válido');
        }
        const isShiftSupervisor = actorRoles.some((role) => SHIFT_CLOSE_SUPERVISOR_ROLES.has(role));
        if (!isShiftSupervisor) {
            const owner = await prisma.cashShift.findFirst({
                where: { id: shiftId, companyId },
                select: { userId: true, startDate: true, cashRegister: { select: { branchId: true } } }
            });
            if (owner && owner.userId !== actorId) {
                const isBranchSupervisor = actorRoles.some((role) => SHIFT_CLOSE_BRANCH_SUPERVISOR_ROLES.has(role));
                const sameBranch = options?.actorBranchId !== undefined
                    && owner.cashRegister?.branchId === options.actorBranchId;
                if (!(isBranchSupervisor && sameBranch)) throw new ShiftCloseForbiddenError();
                if (!notes?.trim() && await this.isSameLocalDay(owner.startDate, companyId)) {
                    throw new CashError(CLOSE_REASON_MESSAGE, 400, 'CASH_CLOSE_REASON_REQUIRED');
                }
            }
        }
        const normalizedEndAmount = Math.round(endAmount * 100) / 100;
        const hasPhysicalBreakdown = this.hasPhysicalBreakdown(breakdown);
        const preview = await this.previewClose(shiftId, companyId, {
            endAmount: normalizedEndAmount,
            notes,
            bills: hasPhysicalBreakdown ? breakdown?.bills : undefined,
            coins: hasPhysicalBreakdown ? breakdown?.coins : undefined,
            usdBills: hasPhysicalBreakdown ? breakdown?.usdBills : undefined,
            exchangeRate: hasPhysicalBreakdown ? breakdown?.exchangeRate : undefined
        }, { rejectClosedFor: actorId });
        let rechazo: { diferencia: number; tolerancia: number } | null = null;
        try {
            const difference = preview.difference;
            const isAdminOverride = actorRoles.some((role) => role === 'ADMIN' || role === 'SUPERADMIN');
            const currencySymbol = await SettingService.getCurrencySymbol(companyId);

            if (preview.requiresNote && !notes?.trim()) {
                throw new CashError('Debe agregar una observación cuando exista diferencia dentro de tolerancia.', 400, 'CASH_NOTE_REQUIRED');
            }

            if (preview.exceedsTolerance) {
                if (!(options?.forceClose && isAdminOverride)) {
                    const diffType = difference > 0 ? 'sobrante' : 'faltante';
                    const diffAmount = Math.abs(difference).toFixed(2);
                    if (!isAdminOverride) {
                        rechazo = { diferencia: difference, tolerancia: preview.tolerance };
                        throw new CashError(BLIND_EXCEEDS_MESSAGE, 403, 'CASH_DIFF_EXCEEDS_TOLERANCE');
                    }
                    throw new CashError(
                        `No se puede cerrar el turno con ${diffType} de ${currencySymbol} ${diffAmount}. ` +
                        `La diferencia excede la tolerancia de ${currencySymbol} ${preview.tolerance.toFixed(2)}.`,
                        403,
                        'CASH_DIFF_EXCEEDS_TOLERANCE'
                    );
                }

                if (!notes?.trim()) {
                    throw new CashError('El cierre forzado requiere una observación obligatoria.', 400, 'CASH_NOTE_REQUIRED');
                }
            }

            const updatedShift = await prisma.$transaction(async (tx: Prisma.TransactionClient) => {
                await tx.$queryRaw`SELECT id FROM \`CashShift\` WHERE id = ${shiftId} AND companyId = ${companyId} FOR UPDATE`;
                const lockedShift = await tx.cashShift.findFirst({
                    where: { id: shiftId, companyId },
                    include: { movements: { select: { type: true, amount: true } } }
                });
                if (!lockedShift) throw new Error('Turno de caja no encontrado');
                if (lockedShift.endDate) {
                    throw new CashError('El turno de caja ya está cerrado', 409, 'CASH_SHIFT_ALREADY_CLOSED', {
                        closedByMe: lockedShift.closedById === actorId
                    });
                }

                const expectedNowCents = Math.round(Number(lockedShift.startAmount) * 100)
                    + lockedShift.movements.reduce(
                        (sum, movement) => sum + (
                            movement.type === 'IN'
                                ? Math.round(Number(movement.amount) * 100)
                                : -Math.round(Number(movement.amount) * 100)
                        ),
                        0
                    );
                const currentSummary = this.classifyDifference(
                    (Math.round(normalizedEndAmount * 100) - expectedNowCents) / 100,
                    preview.tolerance
                );
                if (currentSummary.requiresNote && !notes?.trim()) throw new CashError('Debe agregar una observación cuando exista diferencia dentro de tolerancia.', 400, 'CASH_NOTE_REQUIRED');
                if (currentSummary.exceedsTolerance && !(options?.forceClose && isAdminOverride)) {
                    if (!isAdminOverride) {
                        rechazo = { diferencia: currentSummary.difference, tolerancia: preview.tolerance };
                        throw new CashError(BLIND_EXCEEDS_MESSAGE, 403, 'CASH_DIFF_EXCEEDS_TOLERANCE');
                    }
                    throw new CashError(`No se puede cerrar el turno: la diferencia de ${currencySymbol} ${Math.abs(currentSummary.difference).toFixed(2)} excede la tolerancia.`, 403, 'CASH_DIFF_EXCEEDS_TOLERANCE');
                }
                if (currentSummary.exceedsTolerance && !notes?.trim()) throw new CashError('El cierre forzado requiere una observación obligatoria.', 400, 'CASH_NOTE_REQUIRED');

                const cerrado = await tx.cashShift.update({
                    where: { id: shiftId },
                    data: {
                        endDate: new Date(),
                        endAmount: normalizedEndAmount,
                        difference: currentSummary.difference,
                        closedById: actorId,
                        forceClosed: currentSummary.exceedsTolerance
                            && options?.forceClose === true
                            && isAdminOverride,
                        closingExchangeRate: hasPhysicalBreakdown && preview.countedBreakdown.usdBills > 0
                            ? preview.countedBreakdown.exchangeRate
                            : null,
                        notes: notes || 'Cuadrado'
                    }
                });

                if (hasPhysicalBreakdown && breakdown) {
                    // Delete existing counts if any
                    await tx.cashCount.deleteMany({ where: { shiftId, type: { notIn: [...OPENING_COUNT_TYPES] } } });

                    // Create new counts
                    const countData = [
                        ...(breakdown.bills || []).map(b => ({ ...b, type: 'BILL', shiftId })),
                        ...(breakdown.coins || []).map(c => ({ ...c, type: 'COIN', shiftId })),
                        ...(breakdown.usdBills || []).map(c => ({ ...c, type: 'USD_BILL', shiftId }))
                    ].filter(c => c.count > 0);

                    if (countData.length > 0) {
                        await tx.cashCount.createMany({
                            data: countData
                        });
                    }
                }

                return cerrado;
            });
            if (updatedShift.forceClosed === true) {
                llamarSinFallo(() => dotNovedades.cajaDescuadrada(companyId, shiftId, {
                    diferencia: Number(updatedShift.difference), tolerancia: preview.tolerance, forzado: true,
                }));
            }
            return updatedShift;
        } catch (e) {
            if (rechazo) {
                const r = rechazo;
                llamarSinFallo(() => dotNovedades.cajaDescuadrada(companyId, shiftId, { ...r, forzado: false }));
            }
            throw e;
        }
    }

    /**
     * Get shift report for printing/export
     */
    static async generateShiftReport(shiftId: number, companyId: number) {
        const details = await this.getShiftDetails(shiftId, companyId);
        const currencySymbol = await SettingService.getCurrencySymbol(companyId);
        // Same sources as the invoice header (invoice.service: branch + branch.company).
        const owner = await prisma.cashShift.findFirst({
            where: { id: shiftId, companyId },
            select: {
                id: true,
                userId: true,
                startDate: true,
                endDate: true,
                cashRegister: {
                    select: {
                        branchId: true,
                        branch: {
                            select: {
                                name: true,
                                address: true,
                                phone: true,
                                company: { select: { name: true, ruc: true } }
                            }
                        }
                    }
                }
            }
        });
        const branch = owner?.cashRegister.branch;
        const header = {
            companyName: branch?.company.name ?? '',
            ruc: branch?.company.ruc ?? null,
            branchName: branch?.name ?? '',
            ...(branch?.address ? { branchAddress: branch.address } : {}),
            ...(branch?.phone ? { branchPhone: branch.phone } : {})
        };

        // Same window and scope as the shift summary. A shift that vanished between the two reads has no sales to count.
        const { attributed, countedOrderIds, ...breakdown } = owner
            ? await CashShiftService.salesBreakdown(owner, companyId, details.amounts.totalSalesCash, { orderTotals: true })
            : {
                salesByMethod: { cash: details.amounts.totalSalesCash, card: 0, transfer: 0, paymentCount: 0 },
                discounts: 0,
                tips: 0,
                attributed: [],
                countedOrderIds: []
            };
        const detail = await this.reportDetail(companyId, breakdown.salesByMethod, attributed, countedOrderIds);

        return {
            ...details,
            header,
            ...breakdown,
            ...detail,
            report: {
                title: 'REPORTE DE CIERRE DE CAJA',
                generatedAt: new Date().toISOString(),
                summary: `
                    Caja: ${details.shift.cashRegister}
                    Cajero: ${details.shift.user}
                    Inicio: ${details.shift.startDate}
                    Cierre: ${details.shift.endDate || 'Pendiente'}
                    
                    RESUMEN:
                    Monto Inicial: ${currencySymbol} ${details.amounts.startAmount.toFixed(2)}
                    Total Entradas: ${currencySymbol} ${details.amounts.totalIn.toFixed(2)}
                    Total Salidas: ${currencySymbol} ${details.amounts.totalOut.toFixed(2)}
                    Esperado: ${currencySymbol} ${details.amounts.expectedEndAmount.toFixed(2)}
                    Contado: ${currencySymbol} ${details.amounts.actualEndAmount?.toFixed(2) || 'N/A'}
                    Diferencia: ${currencySymbol} ${details.amounts.difference?.toFixed(2) || 'N/A'}
                `.trim()
            }
        };
    }

    /**
     * Closing report detail. byWaiter groups the attributed payments by who registered them (same method buckets as
     * salesByMethod); cash the drawer got or lost without a payment row (refunds, credit notes, catering) is cashOther,
     * so Σ byWaiter.cash + cashOther = salesByMethod.cash. Totals, categories and products come from the orders whose
     * last payment this shift holds (each order counts once). Line amounts are price × units before discount and tax;
     * a voided row keeps quantity 0 and its units in voidedQuantity, so quantity is already net.
     */
    private static async reportDetail(
        companyId: number,
        salesByMethod: { cash: number; card: number; transfer: number },
        attributed: { orderId: number; methodType: string; amount: unknown; registeredById: number | null; registeredBy?: { name: string } | null }[],
        countedOrderIds: number[]
    ) {
        const cents = (n: unknown) => Math.round(Number(n) * 100);
        const waiters = new Map<number | null, { userId: number | null; name: string; cash: number; card: number; transfer: number }>();
        for (const p of attributed) {
            const key = p.registeredById ?? null;
            let row = waiters.get(key);
            if (!row) {
                row = { userId: key, name: p.registeredBy?.name ?? 'Sin usuario', cash: 0, card: 0, transfer: 0 };
                waiters.set(key, row);
            }
            const bucket = p.methodType === 'CASH' ? 'cash' : p.methodType === 'CARD' ? 'card'
                : p.methodType === 'BANK_TRANSFER' || p.methodType === 'OTHER' ? 'transfer' : null;
            if (bucket) row[bucket] += cents(p.amount);
        }
        const byWaiter = [...waiters.values()]
            .map((w) => ({ ...w, total: w.cash + w.card + w.transfer }))
            .sort((a, b) => b.total - a.total || a.name.localeCompare(b.name))
            .map((w) => ({ userId: w.userId, name: w.name, cash: w.cash / 100, card: w.card / 100, transfer: w.transfer / 100, total: w.total / 100 }));
        const waiterCash = byWaiter.reduce((n, w) => n + cents(w.cash), 0);
        const cashOther = (cents(salesByMethod.cash) - waiterCash) / 100;

        const orders = countedOrderIds.length > 0
            ? await prisma.order.findMany({
                where: { id: { in: countedOrderIds }, companyId },
                select: {
                    id: true,
                    invoiceNumber: true,
                    invoiceFiscalStatus: true,
                    _count: { select: { splitInvoices: true } },
                    items: {
                        select: {
                            quantity: true,
                            price: true,
                            voidedQuantity: true,
                            menuItem: { select: { id: true, name: true, category: { select: { id: true, name: true } } } }
                        }
                    }
                }
            })
            : [];
        type Line = { name: string; quantity: number; amount: number };
        const products = new Map<number, Line>();
        const categories = new Map<number | null, Line>();
        const add = <K>(map: Map<K, Line>, key: K, name: string, quantity: number, amount: number) => {
            const line = map.get(key) ?? { name, quantity: 0, amount: 0 };
            line.quantity += quantity;
            line.amount += amount;
            map.set(key, line);
        };
        let invoices = 0;
        let voidCount = 0;
        let voidAmount = 0;
        for (const order of orders) {
            // Order-level invoice, or the per-diner invoices of a split one.
            invoices += order.invoiceNumber ? 1 : 0;
            invoices += order.invoiceFiscalStatus === 'SPLIT' ? order._count.splitInvoices : 0;
            for (const it of order.items) {
                const price = cents(it.price);
                if (it.voidedQuantity > 0) {
                    voidCount += it.voidedQuantity;
                    voidAmount += price * it.voidedQuantity;
                }
                if (it.quantity <= 0) continue;
                const amount = price * it.quantity;
                add(products, it.menuItem.id, it.menuItem.name, it.quantity, amount);
                const category = it.menuItem.category ?? null;
                add(categories, category?.id ?? null, category?.name ?? 'Sin categoría', it.quantity, amount);
            }
        }
        const lines = (map: Map<unknown, Line>) => [...map.values()]
            .sort((a, b) => b.amount - a.amount || a.name.localeCompare(b.name))
            .map((l) => ({ name: l.name, quantity: l.quantity, amount: l.amount / 100 }));

        const ordersPaid = orders.length;
        const totalSold = cents(salesByMethod.cash) + cents(salesByMethod.card) + cents(salesByMethod.transfer);
        return {
            totals: {
                ordersPaid,
                invoices,
                averageTicket: ordersPaid > 0 ? Math.round(totalSold / ordersPaid) / 100 : 0,
                voids: { count: voidCount, amount: voidAmount / 100 }
            },
            byWaiter,
            cashOther,
            byCategory: lines(categories),
            byProduct: lines(products)
        };
    }
}

/** Clasifica la diferencia de un arqueo contra la tolerancia de la sucursal. */
export function classifyCashDifference(difference: number, tolerance: number) {
    const absoluteDifference = Math.abs(difference);
    return {
        difference,
        absoluteDifference,
        status: difference === 0 ? 'CUADRADO' : (difference > 0 ? 'SOBRANTE' : 'FALTANTE'),
        withinTolerance: absoluteDifference <= tolerance,
        requiresNote: absoluteDifference > 0 && absoluteDifference <= tolerance,
        exceedsTolerance: absoluteDifference > tolerance,
        tolerance
    };
}
