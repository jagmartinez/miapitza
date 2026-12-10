import { beforeAll, describe, expect, it, jest } from '@jest/globals';
import bcrypt from 'bcryptjs';
import prisma from '../../utils/prisma';
import { OrderService } from '../../services/order.service';
import { KitchenPrintService } from '../../services/kitchen-print.service';
import type { KitchenTicket } from '../../types/kitchen-print';

/**
 * Real MySQL concurrency of the kitchen print claim (spec §5.5): the claim
 * locks Table -> Order -> job and freezes the comanda snapshot; a line void
 * locks Table -> Order -> jobs and creates an ANULACION only when the
 * snapshot already exists. Whatever the interleaving, the kitchen gets the
 * comanda without the voided line or the ANULACION notice, never neither.
 */

type Deferred = { promise: Promise<void>; resolve: () => void };
function deferred(): Deferred {
    let resolve!: () => void;
    const promise = new Promise<void>((r) => { resolve = r; });
    return { promise, resolve };
}

/**
 * Waits until another connection of this test database is blocked inside a
 * locking read (proves the overlap instead of sleeping). MySQL 8 reports it
 * as INNODB_TRX 'LOCK WAIT'; XAMPP MariaDB may not list a transaction whose
 * first statement is still waiting, but its PROCESSLIST shows the FOR UPDATE
 * still executing. The holder is parked in application code (Sleep), so an
 * executing FOR UPDATE here can only be the waiter.
 */
async function waitForLockWait(timeoutMs = 3_000): Promise<void> {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
        const rows = await prisma.$queryRaw<Array<{ n: bigint | number }>>`
            SELECT
                (SELECT COUNT(*) FROM information_schema.INNODB_TRX WHERE trx_state = 'LOCK WAIT')
              + (SELECT COUNT(*) FROM information_schema.PROCESSLIST
                  WHERE DB = DATABASE() AND ID <> CONNECTION_ID()
                    AND COMMAND IN ('Query', 'Execute') AND INFO LIKE '%FOR UPDATE%') AS n`;
        if (Number(rows[0]?.n ?? 0) > 0) return;
        await new Promise((r) => setTimeout(r, 20));
    }
    throw new Error('No transaction reached a lock wait: the overlap was not forced');
}

function settledFlag<T>(promise: Promise<T>) {
    const state = { settled: false };
    const tracked = promise.finally(() => { state.settled = true; });
    // Avoid an unhandled rejection while the test is still between steps.
    tracked.catch(() => undefined);
    return { tracked, state };
}

describe('kitchen print claim concurrency (MySQL)', () => {
    const suffix = `${Date.now()}`;
    let companyId: number;
    let branchId: number;
    let userId: number;
    let warehouseId: number;
    let menuItemA: number;
    let menuItemB: number;
    const NAME_A = 'Pizza claim IT';
    const NAME_B = 'Ensalada claim IT';

    beforeAll(async () => {
        const company = await prisma.company.create({ data: { name: `Kitchen print IT ${suffix}`, active: true } });
        companyId = company.id;
        const branch = await prisma.branch.create({ data: { companyId, name: 'Kitchen print branch', code: `KP-${suffix}` } });
        branchId = branch.id;
        const role = await prisma.role.create({ data: { companyId, name: 'ADMIN', description: 'Kitchen print IT' } });
        const user = await prisma.user.create({
            data: {
                companyId, branchId, roleId: role.id,
                name: 'Supervisora IT', email: `kp-${suffix}@example.com`, username: `kp_it_${suffix}`,
                password: await bcrypt.hash('KitchenPrint123!', 4),
                status: 'ACTIVE', mustChangePassword: false, passwordChangedAt: new Date()
            }
        });
        userId = user.id;
        const category = await prisma.category.create({ data: { companyId, name: `Kitchen print ${suffix}` } });
        const warehouse = await prisma.warehouse.create({
            data: { companyId, branchId, name: 'Kitchen print warehouse', code: `KP-WH-${suffix}`, type: 'BRANCH' }
        });
        warehouseId = warehouse.id;
        const product = await prisma.product.create({
            data: { companyId, categoryId: category.id, name: 'Masa claim IT', sku: `KP-MASA-${suffix}`, unit: 'unit', cost: 10 }
        });
        menuItemA = (await prisma.menuItem.create({
            data: {
                companyId, branchId, categoryId: category.id, name: NAME_A, price: 100, type: 'PREPARED',
                recipes: { create: { productId: product.id, quantity: 1, unit: 'unit' } }
            }
        })).id;
        menuItemB = (await prisma.menuItem.create({
            data: { companyId, branchId, categoryId: category.id, name: NAME_B, price: 50, type: 'PREPARED' }
        })).id;

        await KitchenPrintService.enableAutoPrint(companyId, branchId, userId, { reset: true });
        // Jobs created from now on are >= kitchen.autoPrintSince.
        await new Promise((r) => setTimeout(r, 20));
    });

    /** Takeout order (no table) with two lines sent to kitchen: one batch, one PENDING COMANDA. */
    async function sentOrder() {
        const order = await prisma.order.create({
            data: {
                companyId, branchId, userId,
                orderType: 'TAKEOUT', status: 'OPEN', financialStatus: 'UNPAID',
                total: 150, tax: 0,
                items: {
                    create: [
                        { menuItemId: menuItemA, quantity: 1, price: 100, subtotal: 100 },
                        { menuItemId: menuItemB, quantity: 1, price: 50, subtotal: 50 }
                    ]
                }
            },
            include: { items: { orderBy: { id: 'asc' } } }
        });
        await OrderService.sendToKitchen(order.id, companyId);
        const job = await prisma.kitchenPrintJob.findFirstOrThrow({ where: { orderId: order.id, kind: 'COMANDA' } });
        expect(job.status).toBe('PENDING');
        const lineA = order.items.find((item) => item.menuItemId === menuItemA)!;
        return { orderId: order.id, lineAId: lineA.id, jobId: job.id };
    }

    function voidLineA(orderId: number, lineAId: number, key: string) {
        return OrderService.voidKitchenItem(orderId, lineAId, companyId, userId, {
            reason: 'Error de comanda',
            wasteWarehouseId: warehouseId,
            idempotencyKey: key
        });
    }

    async function outcome(orderId: number, jobId: number) {
        const job = await prisma.kitchenPrintJob.findUniqueOrThrow({ where: { id: jobId } });
        const snapshot = job.ticketSnapshot as unknown as KitchenTicket | null;
        const snapshotNames = snapshot ? snapshot.items.map((item) => item.name) : null;
        const anulaciones = await prisma.kitchenPrintJob.count({ where: { orderId, kind: 'ANULACION' } });
        const comandaHasVoidedLine = snapshotNames?.includes(NAME_A) ?? false;
        return { snapshotNames, anulaciones, comandaHasVoidedLine };
    }

    it('dos reclamos concurrentes, un ganador', async () => {
        const { jobId } = await sentOrder();

        const results = await Promise.all([
            KitchenPrintService.claim(companyId, branchId, jobId),
            KitchenPrintService.claim(companyId, branchId, jobId)
        ]);

        const winners = results.filter((result) => result.claimed) as Array<{ claimed: true; token: string }>;
        expect(winners).toHaveLength(1);
        const job = await prisma.kitchenPrintJob.findUniqueOrThrow({ where: { id: jobId } });
        expect(job.printClaimToken).toBe(winners[0].token);
    });

    it('anulación concurrente con reclamo (el reclamo retiene el bloqueo): foto con la línea y aviso ANULACION', async () => {
        const { orderId, lineAId, jobId } = await sentOrder();
        const gate = deferred();
        const locked = deferred();

        const claim = KitchenPrintService.claim(companyId, branchId, jobId, {
            afterLock: async () => {
                locked.resolve();
                await gate.promise;
            }
        });
        let voidRun: ReturnType<typeof settledFlag> | undefined;
        try {
            // A claim that fails before the barrier surfaces here, not as a hang.
            await Promise.race([locked.promise, claim]);
            voidRun = settledFlag(voidLineA(orderId, lineAId, `kp-it-claim-first-${suffix}`));
            await waitForLockWait();
            // The void is blocked behind the claim's Order lock.
            expect(voidRun.state.settled).toBe(false);
        } finally {
            gate.resolve();
        }
        const [claimed] = await Promise.all([claim, voidRun!.tracked]);

        expect(claimed.claimed).toBe(true);
        const result = await outcome(orderId, jobId);
        // Invariant: never the voided line on paper without its ANULACION.
        expect(result.comandaHasVoidedLine && result.anulaciones === 0).toBe(false);
        expect(result.snapshotNames).toEqual([NAME_A, NAME_B]);
        expect(result.anulaciones).toBe(1);
    });

    it('anulación concurrente con reclamo (la anulación retiene el bloqueo): foto sin la línea y sin aviso', async () => {
        const { orderId, lineAId, jobId } = await sentOrder();
        const gate = deferred();
        const locked = deferred();
        const originalLockOrderJobs = KitchenPrintService.lockOrderJobs.bind(KitchenPrintService);
        // Only the void calls lockOrderJobs before its other work; the claim locks its job row directly.
        jest.spyOn(KitchenPrintService, 'lockOrderJobs').mockImplementationOnce(async (tx, lockedOrderId) => {
            const rows = await originalLockOrderJobs(tx, lockedOrderId);
            locked.resolve();
            await gate.promise;
            return rows;
        });

        const voidRun = settledFlag(voidLineA(orderId, lineAId, `kp-it-void-first-${suffix}`));
        let claimRun: ReturnType<typeof settledFlag> | undefined;
        try {
            // A void that fails before the barrier surfaces here, not as a hang.
            await Promise.race([locked.promise, voidRun.tracked]);
            claimRun = settledFlag(KitchenPrintService.claim(companyId, branchId, jobId));
            await waitForLockWait();
            // The claim is blocked behind the void's Order lock.
            expect(claimRun.state.settled).toBe(false);
        } finally {
            gate.resolve();
        }
        const [, claimed] = await Promise.all([voidRun.tracked, claimRun!.tracked]) as [unknown, Awaited<ReturnType<typeof KitchenPrintService.claim>>];

        expect(claimed.claimed).toBe(true);
        const result = await outcome(orderId, jobId);
        expect(result.comandaHasVoidedLine && result.anulaciones === 0).toBe(false);
        expect(result.snapshotNames).toEqual([NAME_B]);
        expect(result.anulaciones).toBe(0);
    });
});
