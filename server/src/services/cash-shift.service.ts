import type { DocumentType, Prisma } from '@prisma/client';
import prisma from '../utils/prisma';
import { DEFAULT_COMPANY_SETTINGS, SettingService } from './setting.service';
import { CashError } from './cash-errors';
import { buildOpeningCountRows, openingCountFromRows, OPENING_COUNT_TYPES } from './cash-opening-count';
import { getZonedDayBounds, isValidTimeZone, zonedDateKey } from '../utils/timezone';
import {
    CashMovementReportService,
    summarizeCashMovements
} from './cash-movement-report.service';

const MANUAL_MOVEMENT_FIELDS = new Set([
    'type',
    'amount',
    'description',
    'reference',
    'documentDate',
    'documentType',
    'documentNumber',
    'supplierId'
]);

const RESERVED_CASH_REFERENCE_PREFIXES = [
    'PAY-',
    'CAT-PAY-',
    'REV-PAY-',
    'REV-CAT-PAY-',
    'CN-REF-'
];

export interface CashShiftListFilters {
    cashRegisterId?: number;
    userId?: number;
    status?: 'OPEN' | 'CLOSED';
    startDate?: string;
    endDate?: string;
    branchId?: number;
    /** Búsqueda por nombre de caja, cajero o número de turno. */
    q?: string;
}

/** A shift as the attribution rule sees it. */
export interface AttributionShift {
    id: number;
    userId: number;
    startDate: Date;
    endDate: Date | null;
}

/** start <= t < end, or start <= t while the shift is open. */
function shiftCovers(shift: AttributionShift, at: Date): boolean {
    return shift.startDate <= at && (shift.endDate === null || at < shift.endDate);
}

/**
 * Attribution rule: the own shift of `userId` covering `at`; otherwise, among the covering shifts, those started on the
 * same calendar day as `at` (company timezone) first, then the oldest start, then the lowest id. A box left open from
 * an earlier day never captures today's payments while today's box is open. `shifts` must all belong to the
 * payment's company and branch.
 */
export function pickAttributedShift<T extends AttributionShift>(
    shifts: T[],
    userId: number | null,
    at: Date,
    timeZone: string
): T | null {
    const day = zonedDateKey(at, timeZone);
    const otherDay = (s: T) => (zonedDateKey(s.startDate, timeZone) === day ? 0 : 1);
    const covering = shifts
        .filter((s) => shiftCovers(s, at))
        .sort((a, b) => otherDay(a) - otherDay(b) || a.startDate.getTime() - b.startDate.getTime() || a.id - b.id);
    return (userId !== null ? covering.find((s) => s.userId === userId) : undefined) ?? covering[0] ?? null;
}

export class CashShiftService {
    /**
     * The shift a payment of `userId` at `at` in `branchId` belongs to (same rule as pickAttributedShift), read from
     * the database. `db` may be a transaction client.
     */
    static async resolveShiftFor(
        db: {
            cashShift: Pick<Prisma.TransactionClient['cashShift'], 'findFirst'>;
            setting: Pick<Prisma.TransactionClient['setting'], 'findUnique'>;
        },
        params: { userId: number; companyId: number; branchId: number; at: Date }
    ): Promise<{ id: number; userId: number; startDate: Date; endDate: Date | null; userName: string } | null> {
        const { userId, companyId, branchId, at } = params;
        const covers: Prisma.CashShiftWhereInput = {
            companyId,
            cashRegister: { branchId },
            startDate: { lte: at },
            OR: [{ endDate: null }, { endDate: { gt: at } }]
        };
        const query = (where: Prisma.CashShiftWhereInput) => db.cashShift.findFirst({
            where,
            orderBy: [{ startDate: 'asc' }, { id: 'asc' }],
            select: { id: true, userId: true, startDate: true, endDate: true, user: { select: { name: true } } }
        });
        const own = await query({ ...covers, userId });
        let shift = own;
        if (!shift) {
            // Branch box: one started the same day as `at` (company timezone) first, else the oldest covering one.
            const oldest = await query(covers);
            if (oldest) {
                const timeZone = await CashShiftService.companyTimezone(db, companyId);
                const sameDay = zonedDateKey(oldest.startDate, timeZone) === zonedDateKey(at, timeZone);
                shift = sameDay
                    ? oldest
                    : (await query({ ...covers, startDate: { gte: getZonedDayBounds(timeZone, at).start, lte: at } })) ?? oldest;
            }
        }
        if (!shift) return null;
        return {
            id: shift.id,
            // A hit on the own lookup is the caller's shift by construction.
            userId: own ? userId : shift.userId,
            startDate: shift.startDate,
            endDate: shift.endDate ?? null,
            userName: shift.user?.name ?? ''
        };
    }

    /** Company timezone read through `db` (works inside a transaction). */
    private static async companyTimezone(
        db: { setting: Pick<Prisma.TransactionClient['setting'], 'findUnique'> },
        companyId: number
    ): Promise<string> {
        const setting = await db.setting.findUnique({
            where: { companyId_name: { companyId, name: `${companyId}_timezone` } },
            select: { value: true }
        });
        const configured = setting?.value?.trim();
        return configured && isValidTimeZone(configured) ? configured : DEFAULT_COMPANY_SETTINGS.timezone;
    }

    /**
     * ACTIVE payments of the shift's branch inside its window [start, end) (an open shift runs to now) that the
     * attribution rule assigns to this shift.
     */
    static async attributedPayments(
        shift: { id: number; startDate: Date; endDate: Date | null; cashRegister: { branchId: number } },
        companyId: number
    ) {
        return (await CashShiftService.attribute(shift, companyId)).payments;
    }

    /** attributedPayments plus the branch shifts used to decide it (empty when there are no payments). */
    private static async attribute(
        shift: { id: number; startDate: Date; endDate: Date | null; cashRegister: { branchId: number } },
        companyId: number
    ) {
        const windowEnd = shift.endDate ?? new Date();
        const payments = await prisma.payment.findMany({
            where: {
                status: 'ACTIVE',
                createdAt: { gte: shift.startDate, ...(shift.endDate ? { lt: shift.endDate } : { lte: windowEnd }) },
                order: { companyId, branchId: shift.cashRegister.branchId }
            },
            select: {
                id: true,
                orderId: true,
                methodType: true,
                amount: true,
                createdAt: true,
                registeredById: true,
                registeredBy: { select: { name: true } },
                order: { select: { discount: true, tipAmount: true } }
            }
        });
        if (payments.length === 0) return { payments, shifts: [] as AttributionShift[], timeZone: '' };
        const shifts = await CashShiftService.branchShiftsOverlapping(shift, companyId, windowEnd);
        const timeZone = await SettingService.getTimezone(companyId);
        return {
            payments: payments.filter((p) => pickAttributedShift(shifts, p.registeredById, p.createdAt, timeZone)?.id === shift.id),
            shifts,
            timeZone
        };
    }

    /** Shifts of the branch whose window overlaps [start, windowEnd]; always includes `shift` itself. */
    private static async branchShiftsOverlapping(
        shift: { id: number; startDate: Date; endDate: Date | null; cashRegister: { branchId: number } },
        companyId: number,
        windowEnd: Date
    ): Promise<AttributionShift[]> {
        const rows = await prisma.cashShift.findMany({
            where: {
                companyId,
                cashRegister: { branchId: shift.cashRegister.branchId },
                startDate: { lte: windowEnd },
                OR: [{ endDate: null }, { endDate: { gt: shift.startDate } }]
            },
            select: { id: true, userId: true, startDate: true, endDate: true }
        });
        const shifts: AttributionShift[] = rows.map((r) => ({ ...r, endDate: r.endDate ?? null }));
        if (!shifts.some((s) => s.id === shift.id)) {
            const userId = (shift as { userId?: number }).userId ?? -1;
            shifts.push({ id: shift.id, userId, startDate: shift.startDate, endDate: shift.endDate });
        }
        return shifts;
    }

    static buildListWhere(companyId: number, filters?: CashShiftListFilters, opts: { ignoreStatus?: boolean } = {}) {
        const where: Prisma.CashShiftWhereInput = { companyId };

        if (filters?.cashRegisterId) {
            where.cashRegisterId = filters.cashRegisterId;
        }

        if (filters?.branchId) {
            where.cashRegister = { branchId: filters.branchId };
        }

        if (filters?.userId) {
            where.userId = filters.userId;
        }

        if (filters?.status && !opts.ignoreStatus) {
            if (filters.status === 'OPEN') {
                where.endDate = null;
            } else {
                where.endDate = { not: null };
            }
        }

        if (filters?.startDate || filters?.endDate) {
            where.startDate = {};
            if (filters.startDate) {
                where.startDate.gte = new Date(filters.startDate);
            }
            if (filters.endDate) {
                where.startDate.lte = new Date(filters.endDate);
            }
        }

        const q = filters?.q?.trim();
        if (q) {
            const or: Prisma.CashShiftWhereInput[] = [
                { cashRegister: { name: { contains: q } } },
                { user: { name: { contains: q } } },
            ];
            const asId = Number(q.replace(/^#/, ''));
            if (Number.isInteger(asId) && asId > 0) or.push({ id: asId });
            where.AND = [{ OR: or }];
        }

        return where;
    }

    private static readonly LIST_INCLUDE = {
        cashRegister: {
            select: {
                id: true,
                name: true,
                branch: {
                    select: {
                        name: true
                    }
                }
            }
        },
        user: {
            select: {
                id: true,
                name: true
            }
        },
        _count: {
            select: {
                movements: true
            }
        }
    } satisfies Prisma.CashShiftInclude;

    static async getAll(companyId: number, filters?: CashShiftListFilters) {
        return await prisma.cashShift.findMany({
            where: CashShiftService.buildListWhere(companyId, filters),
            include: CashShiftService.LIST_INCLUDE,
            orderBy: {
                startDate: 'desc'
            }
        });
    }

    /** Listado paginado (opt-in): orden estable startDate desc, id desc + conteo por estado (sin filtro de estado). */
    static async getPaged(companyId: number, filters: CashShiftListFilters, paging: { skip: number; take: number }) {
        const where = CashShiftService.buildListWhere(companyId, filters);
        const baseWhere = CashShiftService.buildListWhere(companyId, filters, { ignoreStatus: true });
        const [items, total, open, all] = await Promise.all([
            prisma.cashShift.findMany({
                where,
                include: CashShiftService.LIST_INCLUDE,
                orderBy: [{ startDate: 'desc' }, { id: 'desc' }],
                skip: paging.skip,
                take: paging.take,
            }),
            prisma.cashShift.count({ where }),
            prisma.cashShift.count({ where: { AND: [baseWhere, { endDate: null }] } }),
            prisma.cashShift.count({ where: baseWhere }),
        ]);
        return { items, total, counts: { all, OPEN: open, CLOSED: all - open } };
    }

    static async getById(id: number, companyId: number) {
        const shift = await prisma.cashShift.findFirst({
            where: { id, companyId },
            include: {
                cashRegister: {
                    select: {
                        id: true,
                        name: true,
                        branch: {
                            select: {
                                id: true,
                                name: true
                            }
                        }
                    }
                },
                user: {
                    select: {
                        id: true,
                        name: true
                    }
                },
                movements: {
                    orderBy: {
                        id: 'asc'
                    },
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
            throw new Error('Cash shift not found');
        }

        const movements = await CashMovementReportService.enrichForReport(
            shift.movements,
            companyId,
            shift.cashRegister.branch.id
        );

        return { ...shift, movements };
    }

    static async open(companyId: number, branchId: number, data: {
        cashRegisterId: number;
        userId: number;
        startAmount: number;
        /** Billetaje de apertura (opcional por compatibilidad con APKs viejos); si viene, debe sumar el fondo inicial. */
        openingCount?: unknown;
    }) {
        const { openingCount, ...shiftData } = data;
        // Validate startAmount
        if (!Number.isFinite(data.startAmount) || data.startAmount < 0) {
            throw new Error('El monto inicial no puede ser negativo');
        }
        const startAmount = Math.round(data.startAmount * 100) / 100;
        const openingRows = openingCount === undefined || openingCount === null
            ? []
            : buildOpeningCountRows(openingCount, startAmount);

        // Wrap check + create in a transaction to prevent race condition
        return await prisma.$transaction(async (tx: Prisma.TransactionClient) => {
            // Serialize openings for both the user and register. Without these locks,
            // two concurrent requests can both pass the "no open shift" checks.
            await tx.$queryRaw`SELECT id FROM \`User\` WHERE id = ${data.userId} AND companyId = ${companyId} FOR UPDATE`;
            await tx.$queryRaw`SELECT id FROM \`CashRegister\` WHERE id = ${data.cashRegisterId} AND companyId = ${companyId} FOR UPDATE`;

            const user = await tx.user.findFirst({ where: { id: data.userId, companyId, status: 'ACTIVE' }, select: { id: true } });
            if (!user) throw new Error('Usuario no encontrado o inactivo para esta empresa');

            // Verify that the cash register belongs to this company
            const cashRegister = await tx.cashRegister.findFirst({
                where: {
                    id: data.cashRegisterId,
                    companyId
                },
                include: { branch: { select: { id: true } } }
            });

            if (!cashRegister) {
                throw new Error('Caja registradora no encontrada');
            }

            // Validate branch isolation
            if (cashRegister.branchId !== branchId) {
                throw new Error('La caja registradora no pertenece a esta sucursal');
            }

            // Check if there's already an open shift for this register (inside transaction)
            const activeShift = await tx.cashShift.findFirst({
                where: {
                    cashRegisterId: data.cashRegisterId,
                    companyId,
                    endDate: null
                },
                include: { user: { select: { id: true, name: true } } }
            });

            if (activeShift) {
                throw new CashError('Esta caja ya tiene un turno abierto', 409, 'CASH_REGISTER_OCCUPIED', {
                    occupiedBy: activeShift.user ? { id: activeShift.user.id, name: activeShift.user.name } : null
                });
            }

            const userActiveShift = await tx.cashShift.findFirst({
                where: { userId: data.userId, companyId, endDate: null },
                select: { id: true }
            });
            if (userActiveShift) throw new CashError('El usuario ya tiene un turno de caja abierto', 409, 'CASH_SHIFT_ALREADY_OPEN');

            const created = await tx.cashShift.create({
                data: {
                    ...shiftData,
                    startAmount,
                    companyId
                },
                include: {
                    cashRegister: {
                        select: {
                            id: true,
                            name: true
                        }
                    },
                    user: {
                        select: {
                            id: true,
                            name: true
                        }
                    }
                }
            });
            // Misma transacción que el turno: un reintento choca arriba con "ya abierto" y no duplica filas.
            if (openingRows.length > 0) {
                await tx.cashCount.createMany({
                    data: openingRows.map((r) => ({ shiftId: created.id, ...r }))
                });
            }
            return created;
        });
    }

    /** endAmount of the last CLOSED shift of a register (company + branch scoped), or null. */
    static async getSuggestedFloat(companyId: number, branchId: number, cashRegisterId: number) {
        const last = await prisma.cashShift.findFirst({
            where: {
                companyId,
                cashRegisterId,
                endDate: { not: null },
                endAmount: { not: null },
                cashRegister: { branchId }
            },
            orderBy: { endDate: 'desc' },
            select: { id: true, endAmount: true }
        });
        return last && last.endAmount !== null
            ? { suggested: Number(last.endAmount), fromShiftId: last.id }
            : { suggested: null, fromShiftId: null };
    }

    static async getActiveShiftByUser(userId: number, companyId: number) {
        return await prisma.cashShift.findFirst({
            where: {
                userId,
                companyId,
                endDate: null
            }
        });
    }

    static async close(id: number, companyId: number, endAmount: number, notes?: string) {
        if (!Number.isFinite(endAmount) || endAmount < 0) {
            throw new Error('El monto final debe ser un numero finito mayor o igual a 0');
        }
        const normalizedEndAmount = Math.round(endAmount * 100) / 100;
        // Read movements + update inside a single transaction, with a row lock on the
        // shift so two concurrent closes can't both compute against the same state.
        return await prisma.$transaction(async (tx: Prisma.TransactionClient) => {
            // Lock the shift row (same FOR UPDATE pattern used in reservation.service).
            await tx.$queryRaw`
                SELECT id
                FROM \`CashShift\`
                WHERE id = ${id}
                  AND companyId = ${companyId}
                FOR UPDATE
            `;

            const shift = await tx.cashShift.findFirst({
                where: { id, companyId },
                include: {
                    movements: true
                }
            });

            if (!shift) {
                throw new Error('Cash shift not found');
            }

            if (shift.endDate) {
                throw new Error('Cash shift already closed');
            }

            // Calculate expected balance
            const movementTotal = shift.movements.reduce((sum, m) => {
                return sum + (m.type === 'IN' ? Number(m.amount) : -Number(m.amount));
            }, 0);

            const expectedBalance = Number(shift.startAmount) + movementTotal;
            const difference = normalizedEndAmount - expectedBalance;

            return await tx.cashShift.update({
                where: { id },
                data: {
                    endDate: new Date(),
                    endAmount: normalizedEndAmount,
                    difference,
                    notes
                },
                include: {
                    cashRegister: true,
                    user: true,
                    movements: true
                }
            });
        });
    }

    static async addMovement(shiftId: number, companyId: number, data: {
        type: 'IN' | 'OUT';
        amount: number;
        description: string;
        reference?: string;
        documentDate?: string;
        documentType?: string;
        documentNumber?: string;
        supplierId?: number;
    }, actorId?: number) {
        const unknownFields = Object.keys(data as Record<string, unknown>)
            .filter((field) => !MANUAL_MOVEMENT_FIELDS.has(field));
        if (unknownFields.length > 0) {
            throw new Error(`Campos no permitidos en movimiento manual: ${unknownFields.join(', ')}`);
        }

        // Validate amount and type
        if (!Number.isFinite(data.amount) || data.amount <= 0) {
            throw new Error('El monto debe ser mayor a 0');
        }
        const amount = Math.round(data.amount * 100) / 100;
        if (!['IN', 'OUT'].includes(data.type)) {
            throw new Error('Tipo de movimiento inválido');
        }
        if (data.reference !== undefined && typeof data.reference !== 'string') {
            throw new Error('La referencia debe ser una cadena de texto');
        }
        const normalizedReference = data.reference?.trim() || undefined;
        if (normalizedReference && normalizedReference.length > 191) {
            throw new Error('La referencia no puede exceder 191 caracteres');
        }
        const upperReference = normalizedReference?.toUpperCase();
        if (
            upperReference
            && RESERVED_CASH_REFERENCE_PREFIXES.some((prefix) => upperReference.startsWith(prefix))
        ) {
            throw new Error('La referencia utiliza un namespace reservado para movimientos automáticos');
        }

        // If a supplier is referenced, it must belong to this company.
        if (data.supplierId) {
            const supplier = await prisma.supplier.findFirst({
                where: { id: data.supplierId, companyId },
                select: { id: true }
            });
            if (!supplier) throw new Error('Proveedor no encontrado para esta empresa');
        }

        // Build creation data
        const createData: Prisma.CashMovementUncheckedCreateInput = {
            shiftId,
            type: data.type,
            amount,
            description: data.description,
            reference: normalizedReference
        };

        // Add optional document fields
        if (data.documentDate) {
            const documentDate = new Date(data.documentDate);
            if (Number.isNaN(documentDate.getTime())) {
                throw new Error('La fecha del documento no es válida');
            }
            createData.documentDate = documentDate;
        }
        if (data.documentType) {
            const docTypes: DocumentType[] = [
                'FACTURA',
                'RECIBO_GASTO',
                'RECIBO_CAJA',
                'NOTA_CREDITO',
                'NOTA_DEBITO'
            ];
            if (!docTypes.includes(data.documentType as DocumentType)) {
                throw new Error('Tipo de documento inválido');
            }
            createData.documentType = data.documentType as DocumentType;
        }
        if (data.documentNumber) {
            createData.documentNumber = data.documentNumber;
        }
        if (data.supplierId) {
            createData.supplierId = data.supplierId;
        }

        return prisma.$transaction(async (tx: Prisma.TransactionClient) => {
            await tx.$queryRaw`SELECT id FROM \`CashShift\` WHERE id = ${shiftId} AND companyId = ${companyId} FOR UPDATE`;
            const shift = await tx.cashShift.findFirst({ where: { id: shiftId, companyId }, select: { endDate: true, closedById: true } });
            if (!shift) throw new Error('Turno de caja no encontrado');
            if (shift.endDate) {
                throw new CashError('No se pueden agregar movimientos a turnos cerrados', 409, 'CASH_SHIFT_ALREADY_CLOSED', {
                    closedByMe: actorId !== undefined && shift.closedById === actorId
                });
            }
            return tx.cashMovement.create({
                data: createData,
                include: { supplier: { select: { id: true, name: true } } }
            });
        });
    }


    static async deleteMovement(movementId: number, companyId: number) {
        const movement = await prisma.cashMovement.findFirst({
            where: { id: movementId, shift: { companyId } },
            include: {
                shift: true
            }
        });

        if (!movement) {
            throw new Error('Movement not found');
        }

        throw new Error('El libro de caja es inmutable; registre un movimiento compensatorio en lugar de eliminarlo');
    }

    /**
     * Sales of a shift by payment method, plus the discounts and tips of the orders paid in it. Payments carry no shift id,
     * so each one is attributed by attributedPayments (own shift of who registered it, else the oldest covering shift of
     * the branch): every payment lands in exactly one shift. Cash uses the same net figure as the drawer; OTHER methods
     * count with transfers. Not blind data: every role gets it. Each order counts once for discounts and tips, even when
     * its bill was split in several payments.
     */
    static async salesBreakdown(
        shift: { id: number; userId: number; startDate: Date; endDate: Date | null; cashRegister: { branchId: number } },
        companyId: number,
        cashSales: number,
        opts: { orderTotals?: boolean } = {}
    ) {
        const { payments, shifts, timeZone } = await CashShiftService.attribute(shift, companyId);
        const sumOf = (...types: string[]) =>
            payments.filter((p) => types.includes(p.methodType)).reduce((n, p) => n + Math.round(Number(p.amount) * 100), 0) / 100;
        const orders = new Map<number, { discount: number; tip: number }>();
        for (const p of payments) {
            if (!orders.has(p.orderId)) {
                orders.set(p.orderId, {
                    discount: Math.round(Number(p.order?.discount ?? 0) * 100),
                    tip: Math.round(Number(p.order?.tipAmount ?? 0) * 100)
                });
            }
        }
        // An order's discount and tip are counted once, in the shift its LAST active payment is attributed to (same rule as
        // the money). That keeps two overlapping shifts (two registers open at once) from both counting a bill split
        // between them. Only the report asks for these.
        let counted = [...orders.entries()];
        if (opts.orderTotals && orders.size > 0) {
            const all = await prisma.payment.findMany({
                where: { orderId: { in: [...orders.keys()] }, status: 'ACTIVE' },
                orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
                select: { orderId: true, createdAt: true, registeredById: true }
            });
            const lastByOrder = new Map<number, { createdAt: Date; registeredById: number | null }>();
            for (const row of all) if (!lastByOrder.has(row.orderId)) lastByOrder.set(row.orderId, row);
            counted = [...lastByOrder.entries()]
                .filter(([, last]) => {
                    const at = last.createdAt;
                    const inWindow = at >= shift.startDate && (shift.endDate ? at < shift.endDate : true);
                    return inWindow && pickAttributedShift(shifts, last.registeredById, at, timeZone)?.id === shift.id;
                })
                .map(([orderId]) => [orderId, orders.get(orderId)] as [number, { discount: number; tip: number } | undefined])
                .filter((e): e is [number, { discount: number; tip: number }] => !!e[1]);
        }
        const totalOf = (key: 'discount' | 'tip') => counted.reduce((n, [, o]) => n + o[key], 0) / 100;
        return {
            salesByMethod: {
                cash: cashSales,
                card: sumOf('CARD'),
                transfer: sumOf('BANK_TRANSFER', 'OTHER'),
                // distinct orders paid: the legs of a split bill count once
                paymentCount: orders.size
            },
            discounts: totalOf('discount'),
            tips: totalOf('tip'),
            // For the closing report only (not part of its response): the attributed payments, and the orders whose
            // discount and tip this shift counts (with orderTotals, those whose LAST active payment it holds).
            attributed: payments,
            countedOrderIds: counted.map(([orderId]) => orderId)
        };
    }

    // Get shift summary
    static async getShiftSummary(shiftId: number, companyId: number) {
        const shift = await prisma.cashShift.findFirst({
            where: { id: shiftId, companyId },
            include: {
                movements: true,
                cashRegister: true,
                // Never expose the full User row (passwordHash, PIN, ...).
                user: { select: { id: true, name: true } }
            }
        });

        if (!shift) {
            throw new Error('Cash shift not found');
        }

        // Keep presentation categories and the authoritative balance on the
        // same cents-based classification. Free-text descriptions never decide
        // whether a movement is a sale, refund or manual entry.
        const movementSummary = summarizeCashMovements(shift.movements);
        const startAmountCents = Math.round(Number(shift.startAmount) * 100);
        const expectedBalanceCents = startAmountCents
            + Math.round(movementSummary.totalIn * 100)
            - Math.round(movementSummary.totalOut * 100);
        const expectedBalance = expectedBalanceCents / 100;
        const actualBalance = shift.endAmount !== null ? Number(shift.endAmount) : null;
        const difference = actualBalance !== null
            ? (Math.round(actualBalance * 100) - expectedBalanceCents) / 100
            : null;

        const { salesByMethod } = await CashShiftService.salesBreakdown(shift, companyId, movementSummary.totalSalesCash);

        const openingRows = await prisma.cashCount.findMany({
            where: { shiftId, type: { in: [...OPENING_COUNT_TYPES] } },
            select: { type: true, denomination: true, count: true }
        });

        return {
            shift,
            openingCount: openingCountFromRows(openingRows ?? []),
            summary: {
                startAmount: Number(shift.startAmount),
                ...movementSummary,
                salesByMethod,
                expectedBalance,
                expectedAmount: expectedBalance, // Alias for frontend compatibility
                actualBalance,
                difference,
                movementCount: shift.movements.length
            }
        };
    }

    // Get active shift status for a user - validates if they can perform sales
    // Without an own shift and with `branchId`, also reports the branch central shift (where a cash payment would go).
    static async getActiveShiftStatus(userId: number, companyId: number, branchId?: number) {
        // Find any open shift for this user
        const activeShift = await prisma.cashShift.findFirst({
            where: {
                userId,
                companyId,
                endDate: null
            },
            include: {
                cashRegister: {
                    select: {
                        id: true,
                        name: true,
                        branch: {
                            select: {
                                id: true,
                                name: true
                            }
                        }
                    }
                },
                user: {
                    select: {
                        id: true,
                        name: true
                    }
                }
            }
        });

        if (!activeShift) {
            let centralShift: { id: number; userName: string; branchId: number; requiresClose: boolean } | null = null;
            if (branchId) {
                const central = await CashShiftService.resolveShiftFor(prisma, { userId, companyId, branchId, at: new Date() });
                if (central) {
                    const tz = await SettingService.getTimezone(companyId);
                    centralShift = {
                        id: central.id,
                        userName: central.userName,
                        branchId,
                        requiresClose: zonedDateKey(new Date(central.startDate), tz) !== zonedDateKey(new Date(), tz)
                    };
                }
            }
            return {
                hasActiveShift: false,
                shift: null,
                requiresClose: false,
                message: 'No tiene un turno de caja abierto. Debe abrir un turno para efectuar ventas.',
                centralShift
            };
        }

        // Day boundary uses the company timezone (not the host clock's local TZ).
        const timezone = await SettingService.getTimezone(companyId);
        const shiftDay = zonedDateKey(new Date(activeShift.startDate), timezone);
        const today = zonedDateKey(new Date(), timezone);
        const requiresClose = shiftDay !== today;

        if (requiresClose) {
            const shiftDateFormatted = new Date(activeShift.startDate).toLocaleDateString('es-NI', {
                day: '2-digit',
                month: '2-digit',
                year: 'numeric',
                timeZone: timezone
            });
            return {
                hasActiveShift: true,
                shift: activeShift,
                requiresClose: true,
                message: `Tiene un turno abierto del ${shiftDateFormatted} que debe cerrar antes de efectuar ventas.`
            };
        }

        return {
            hasActiveShift: true,
            shift: activeShift,
            requiresClose: false,
            message: null
        };
    }
}
