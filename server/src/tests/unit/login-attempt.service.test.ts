import { describe, expect, it, jest } from '@jest/globals';
import type { LoginAttempt, PrismaClient } from '@prisma/client';
import { GLOBAL_IP_KEY, LoginAttemptService, discountUserKey, normalizeIpKey, stepUpUserKey } from '../../services/login-attempt.service';

type Where = { userId: number; ipKey?: { in: string[] } };

function createSharedDatabase() {
    const rows = new Map<string, LoginAttempt>();
    let nextId = 1;
    let transactionTail: Promise<unknown> = Promise.resolve();
    const key = (userId: number, ipKey: string) => `${userId}|${ipKey}`;
    const matching = (where: Where) => [...rows.values()].filter((row) =>
        row.userId === where.userId && (!where.ipKey || where.ipKey.in.includes(row.ipKey)));

    const model = {
        findMany: jest.fn(async ({ where }: { where: Where }) => matching(where)),
        update: jest.fn(async ({ where, data }: {
            where: { id: number };
            data: { failedCount: number; lockedUntil: Date | null; lastAttemptAt: Date };
        }) => {
            const row = [...rows.values()].find((candidate) => candidate.id === where.id);
            if (!row) throw new Error('missing');
            const updated = { ...row, ...data, updatedAt: data.lastAttemptAt };
            rows.set(key(row.userId, row.ipKey), updated);
            return updated;
        }),
        deleteMany: jest.fn(async (args?: { where?: Where }) => {
            const victims = args?.where?.userId !== undefined ? matching(args.where) : [...rows.values()];
            victims.forEach((row) => rows.delete(key(row.userId, row.ipKey)));
            return { count: victims.length };
        }),
    };
    const tx = {
        loginAttempt: model,
        // INSERT IGNORE (userId, globalKey, ..., now x3), (userId, ipKey, ..., now x3)
        $executeRaw: jest.fn(async (_sql: TemplateStringsArray, ...values: unknown[]) => {
            for (const offset of [0, 5]) {
                const userId = values[offset] as number;
                const ipKey = values[offset + 1] as string;
                const at = values[offset + 2] as Date;
                if (!rows.has(key(userId, ipKey))) {
                    rows.set(key(userId, ipKey), {
                        id: nextId++,
                        userId,
                        ipKey,
                        failedCount: 0,
                        lockedUntil: null,
                        lastAttemptAt: at,
                        createdAt: at,
                        updatedAt: at,
                    });
                }
            }
            return 2;
        }),
        $queryRaw: jest.fn(async () => []),
    };
    const db = {
        loginAttempt: model,
        $transaction: jest.fn(<T>(callback: (value: typeof tx) => Promise<T>) => {
            const current = transactionTail.then(() => callback(tx));
            transactionTail = current.then(() => undefined, () => undefined);
            return current;
        }),
    } as unknown as Pick<PrismaClient, '$transaction' | 'loginAttempt'>;

    return {
        db,
        getRow: (userId: number, ipKey: string) => rows.get(key(userId, ipKey)) ?? null,
        keysOf: (userId: number) => [...rows.values()].filter(r => r.userId === userId).map(r => r.ipKey).sort(),
    };
}

const NOW = new Date('2026-07-23T12:00:00.000Z');
const IP_A = '198.51.100.7';
const IP_B = '203.0.113.9';

describe('LoginAttemptService', () => {
    it('shares and serializes per-IP failures from independent replicas', async () => {
        const shared = createSharedDatabase();
        const options = { maxAttempts: 2, lockoutDurationMs: 60_000, now: () => NOW };
        const replicaA = new LoginAttemptService(shared.db, options);
        const replicaB = new LoginAttemptService(shared.db, options);

        await Promise.all([
            replicaA.recordFailure(17, IP_A),
            replicaB.recordFailure(17, IP_A),
        ]);

        expect(shared.getRow(17, IP_A)?.lockedUntil).toEqual(new Date(NOW.getTime() + 60_000));
        await expect(replicaA.assertAllowed(17, IP_A)).rejects.toThrow('temporarily locked');
        await expect(replicaB.assertAllowed(17, IP_A)).rejects.toThrow('temporarily locked');
    });

    it('does not let failures from one IP lock the account for another IP', async () => {
        const shared = createSharedDatabase();
        const service = new LoginAttemptService(shared.db, { maxAttempts: 3, now: () => NOW });

        for (let i = 0; i < 3; i += 1) await service.recordFailure(5, IP_A);

        await expect(service.assertAllowed(5, IP_A)).rejects.toThrow('temporarily locked');
        await expect(service.assertAllowed(5, IP_B)).resolves.toBeUndefined();
        await expect(service.recordSuccess(5, IP_B)).resolves.toBeUndefined();
    });

    it('applies only a short per-user backoff when failures come from many IPs', async () => {
        let now = NOW;
        const shared = createSharedDatabase();
        const service = new LoginAttemptService(shared.db, {
            maxAttempts: 5,
            lockoutDurationMs: 15 * 60_000,
            globalMaxAttempts: 4,
            globalBackoffMs: 30_000,
            now: () => now,
        });

        for (let i = 0; i < 4; i += 1) await service.recordFailure(9, `192.0.2.${i}`);

        expect(shared.getRow(9, GLOBAL_IP_KEY)?.lockedUntil).toEqual(new Date(NOW.getTime() + 30_000));
        await expect(service.assertAllowed(9, IP_B)).rejects.toThrow('temporarily locked');

        now = new Date(NOW.getTime() + 31_000);
        await expect(service.assertAllowed(9, IP_B)).resolves.toBeUndefined();
    });

    it('does not let a verified request clear a lock established concurrently', async () => {
        const shared = createSharedDatabase();
        const service = new LoginAttemptService(shared.db, {
            maxAttempts: 1,
            lockoutDurationMs: 60_000,
            now: () => NOW,
        });

        await service.recordFailure(22, IP_A);

        await expect(service.recordSuccess(22, IP_A)).rejects.toThrow('temporarily locked');
        expect(shared.getRow(22, IP_A)?.lockedUntil).toEqual(new Date(NOW.getTime() + 60_000));
    });

    it('clears the IP and global rows after a successful login', async () => {
        const shared = createSharedDatabase();
        const service = new LoginAttemptService(shared.db, { maxAttempts: 5, now: () => NOW });
        await service.recordFailure(31, IP_A);
        await service.recordFailure(31, IP_B);

        await service.recordSuccess(31, IP_A);

        expect(shared.getRow(31, IP_A)).toBeNull();
        expect(shared.getRow(31, GLOBAL_IP_KEY)).toBeNull();
        expect(shared.getRow(31, IP_B)?.failedCount).toBe(1);
    });

    it('retries a MySQL deadlock without losing the failure increment', async () => {
        const shared = createSharedDatabase();
        const transaction = shared.db.$transaction as unknown as ReturnType<typeof jest.fn>;
        transaction.mockRejectedValueOnce({
            code: 'P2010',
            meta: { code: '1213' },
            message: 'Deadlock found when trying to get lock',
        });
        const service = new LoginAttemptService(shared.db, { maxAttempts: 5, now: () => NOW });

        await service.recordFailure(44, IP_A);

        expect(transaction).toHaveBeenCalledTimes(2);
        expect(shared.getRow(44, IP_A)?.failedCount).toBe(1);
        expect(shared.getRow(44, GLOBAL_IP_KEY)?.failedCount).toBe(1);
    });

    it('normalizes IPv4-mapped addresses and never collides with the global key', () => {
        expect(normalizeIpKey('::ffff:10.0.0.1')).toBe('10.0.0.1');
        expect(normalizeIpKey(undefined)).toBe('unknown');
        expect(normalizeIpKey(GLOBAL_IP_KEY)).toBe('unknown');
    });

    describe('discount-PIN keys (M2, M3)', () => {
        it('never touches the global star row of the supervisor, on failure or success', async () => {
            const shared = createSharedDatabase();
            const service = new LoginAttemptService(shared.db, { now: () => NOW });
            await service.recordFailure(50, 'discount-auth:device:7');
            expect(shared.getRow(50, GLOBAL_IP_KEY)).toBeNull();
            expect(shared.getRow(50, discountUserKey(50))?.failedCount).toBe(1);
            expect(shared.getRow(50, 'discount-auth:device:7')?.failedCount).toBe(1);

            // A password-login counter for the same user is left exactly as it was.
            await service.recordFailure(50, IP_A);
            const globalBefore = shared.getRow(50, GLOBAL_IP_KEY)?.failedCount;
            await service.recordSuccess(50, 'discount-auth:device:7');
            expect(shared.getRow(50, GLOBAL_IP_KEY)?.failedCount).toBe(globalBefore);
            expect(shared.getRow(50, 'discount-auth:device:7')).toBeNull();
        });

        it('locks a supervisor after 10 failures across devices for 15 minutes (generic lock)', async () => {
            const shared = createSharedDatabase();
            const service = new LoginAttemptService(shared.db, { now: () => NOW });
            for (let i = 0; i < 10; i += 1) {
                // 5 tablets x 2 guesses: no per-device lock (5) ever fires.
                await service.recordFailure(50, `discount-auth:device:${(i % 5) + 1}`);
            }
            expect(shared.getRow(50, discountUserKey(50))?.lockedUntil).toEqual(new Date(NOW.getTime() + 15 * 60_000));
            // Any other device is refused for this supervisor, and the password login is not.
            await expect(service.assertAllowed(50, 'discount-auth:device:99')).rejects.toThrow('temporarily locked');
            await expect(service.assertAllowed(50, IP_A)).resolves.toBeUndefined();
        });

        it('9 failures do not lock, and failures older than 15 minutes do not count', async () => {
            const shared = createSharedDatabase();
            let now = NOW;
            const service = new LoginAttemptService(shared.db, { now: () => now });
            for (let i = 0; i < 9; i += 1) await service.recordFailure(50, `discount-auth:device:${(i % 5) + 1}`);
            await expect(service.assertAllowed(50, 'discount-auth:device:6')).resolves.toBeUndefined();
            now = new Date(NOW.getTime() + 16 * 60_000);
            await service.recordFailure(50, 'discount-auth:device:1');
            expect(shared.getRow(50, discountUserKey(50))?.failedCount).toBe(1);
            expect(shared.getRow(50, discountUserKey(50))?.lockedUntil).toBeNull();
        });
    });
    describe('step-up del conector dot (N2)', () => {
        it('recordStepUpFailure escribe solo filas dot-stepup:user:<id> y dot-stepup:<ip>; no toca * ni las filas del login', async () => {
            const shared = createSharedDatabase();
            const service = new LoginAttemptService(shared.db, { now: () => NOW });
            await service.recordFailure(60, IP_A);
            const loginRows = shared.keysOf(60);
            await service.recordStepUpFailure(60, IP_B);
            expect(shared.keysOf(60).filter(k => !loginRows.includes(k))).toEqual([`dot-stepup:${IP_B}`, stepUpUserKey(60)].sort());
            expect(stepUpUserKey(60)).toBe('dot-stepup:user:60');
            expect(shared.getRow(60, GLOBAL_IP_KEY)?.failedCount).toBe(1);
            expect(shared.getRow(60, IP_A)?.failedCount).toBe(1);
            expect(shared.getRow(60, IP_B)).toBeNull();
        });

        it('5 fallos de step-up bloquean el step-up 15 min en ambas filas; el primero no bloquea', async () => {
            const shared = createSharedDatabase();
            let now = NOW;
            const service = new LoginAttemptService(shared.db, { now: () => now });
            await service.recordStepUpFailure(61, IP_A);
            await expect(service.assertStepUpAllowed(61, IP_A)).resolves.toBeUndefined();
            for (let i = 0; i < 4; i += 1) await service.recordStepUpFailure(61, IP_A);
            const until = new Date(NOW.getTime() + 15 * 60_000);
            expect(shared.getRow(61, stepUpUserKey(61))?.lockedUntil).toEqual(until);
            expect(shared.getRow(61, `dot-stepup:${IP_A}`)?.lockedUntil).toEqual(until);
            await expect(service.assertStepUpAllowed(61, IP_A)).rejects.toThrow('temporarily locked');
            // La fila del usuario bloquea también desde otra IP.
            await expect(service.assertStepUpAllowed(61, IP_B)).rejects.toThrow('temporarily locked');
            now = new Date(NOW.getTime() + 15 * 60_000 + 1);
            await expect(service.assertStepUpAllowed(61, IP_A)).resolves.toBeUndefined();
        });

        it('4 fallos desde IPs distintas no bloquean; el quinto bloquea al usuario (umbral 5, no 50)', async () => {
            const shared = createSharedDatabase();
            const service = new LoginAttemptService(shared.db, { now: () => NOW });
            for (let i = 0; i < 4; i += 1) await service.recordStepUpFailure(62, `192.0.2.${i}`);
            await expect(service.assertStepUpAllowed(62, IP_B)).resolves.toBeUndefined();
            await service.recordStepUpFailure(62, '192.0.2.9');
            await expect(service.assertStepUpAllowed(62, IP_B)).rejects.toThrow('temporarily locked');
        });

        it('assertAllowed del login no se ve afectado por fallos de step-up', async () => {
            const shared = createSharedDatabase();
            const service = new LoginAttemptService(shared.db, { now: () => NOW });
            for (let i = 0; i < 5; i += 1) await service.recordStepUpFailure(63, IP_A);
            await expect(service.assertStepUpAllowed(63, IP_A)).rejects.toThrow('temporarily locked');
            await expect(service.assertAllowed(63, IP_A)).resolves.toBeUndefined();
            await expect(service.recordSuccess(63, IP_A)).resolves.toBeUndefined();
        });

        it('recordStepUpSuccess limpia solo las filas de step-up y lanza el bloqueo si lo hay', async () => {
            const shared = createSharedDatabase();
            const service = new LoginAttemptService(shared.db, { now: () => NOW });
            await service.recordFailure(64, IP_A);
            await service.recordStepUpFailure(64, IP_A);
            await service.recordStepUpSuccess(64, IP_A);
            expect(shared.getRow(64, stepUpUserKey(64))).toBeNull();
            expect(shared.getRow(64, `dot-stepup:${IP_A}`)).toBeNull();
            expect(shared.getRow(64, GLOBAL_IP_KEY)?.failedCount).toBe(1);
            for (let i = 0; i < 5; i += 1) await service.recordStepUpFailure(64, IP_A);
            await expect(service.recordStepUpSuccess(64, IP_A)).rejects.toThrow('temporarily locked');
        });

        it('una IP larga o con forma de fila de usuario no desborda la columna ni choca con la fila del usuario', async () => {
            const shared = createSharedDatabase();
            const service = new LoginAttemptService(shared.db, { now: () => NOW });
            await service.recordStepUpFailure(65, 'x'.repeat(200));
            await service.recordStepUpFailure(65, 'user:65');
            const keys = shared.keysOf(65);
            expect(keys.every(k => k.length <= 64)).toBe(true);
            expect(shared.getRow(65, stepUpUserKey(65))?.failedCount).toBe(2);
        });
    });
});
