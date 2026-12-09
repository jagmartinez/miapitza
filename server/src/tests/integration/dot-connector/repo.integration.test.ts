import { afterAll, beforeAll, describe, expect, it } from '@jest/globals';
import { randomUUID } from 'node:crypto';
import prisma from '../../../utils/prisma';
import { sha256Hex } from '../../../dot-connector/crypto';
import {
    consumePreAuth,
    createCode,
    createPreAuth,
    deleteUnusedDcrClients,
    exchangeCodeAtomically,
    findActiveGrantOfCompany,
    findGrant,
    findToken,
    purgeExpired,
    recordRejection,
    revokeGrantsOfCompany,
    rotateRefresh,
    upsertClient,
    type ExchangeBuild,
    type NewToken,
} from '../../../dot-connector/repo';

const RUN = `${Date.now()}_${process.pid}`;
const RESOURCE = 'https://dot.test/mcp';
const REDIRECT = 'https://chatgpt.com/connector/oauth/cb';
const T0 = new Date('2026-12-09T15:00:00.000Z');
const at = (ms: number) => new Date(T0.getTime() + ms);
const hash = () => sha256Hex(randomUUID());

interface Seeded { companyId: number; userId: number; roleId: number }
const seeded: Seeded[] = [];
const clientIds: string[] = [];

async function seedCompany(tag: string): Promise<Seeded> {
    const company = await prisma.company.create({ data: { name: `DOT_REPO_${tag}_${RUN}` } });
    const role = await prisma.role.create({ data: { name: `DOT_REPO_ROLE_${tag}_${RUN}`, companyId: company.id } });
    const user = await prisma.user.create({
        data: {
            name: `Dot ${tag}`,
            email: `dot_repo_${tag}_${RUN}@example.test`,
            username: `dot_repo_${tag}_${RUN}`,
            password: 'x',
            roleId: role.id,
            companyId: company.id,
            status: 'ACTIVE',
        },
    });
    const row = { companyId: company.id, userId: user.id, roleId: role.id };
    seeded.push(row);
    return row;
}

function codeFor(s: Seeded, overrides: { replaceExisting?: boolean; familyId?: string } = {}) {
    const clientId = `dot-client-${RUN}`;
    return createCode({
        codeHash: hash(),
        clientId,
        userId: s.userId,
        companyId: s.companyId,
        familyId: overrides.familyId,
        scopes: ['dot:read'],
        codeChallenge: 'c'.repeat(43),
        redirectUri: REDIRECT,
        resource: RESOURCE,
        replaceExisting: overrides.replaceExisting ?? false,
    }, T0);
}

const pair = (now: Date): NewToken[] => [
    { tokenHash: hash(), type: 'ACCESS', scopes: ['dot:read'], resource: RESOURCE, expiresAt: new Date(now.getTime() + 3600_000) },
    { tokenHash: hash(), type: 'REFRESH', scopes: ['dot:read'], resource: RESOURCE, expiresAt: new Date(now.getTime() + 2_592_000_000) },
];

const builder = (now: Date, revokeOthers = false) => (): ExchangeBuild => ({
    grant: { scopes: ['dot:read'], resource: RESOURCE, authStamp: 'a'.repeat(64) },
    tokens: pair(now),
    revokeOthers,
});

/** Conexión ya canjeada: devuelve familyId y el refresh en claro (aquí, su hash). */
async function connect(s: Seeded, now = at(1000), revokeOthers = true) {
    const code = await codeFor(s, { replaceExisting: revokeOthers });
    let refreshHash = '';
    const result = await exchangeCodeAtomically(code.codeHash, now, () => {
        const tokens = pair(now);
        refreshHash = tokens[1].tokenHash;
        return { grant: { scopes: ['dot:read'], resource: RESOURCE, authStamp: 'a'.repeat(64) }, tokens, revokeOthers };
    });
    expect(result.status).toBe('ok');
    return { familyId: code.familyId, refreshHash };
}

let A: Seeded;
let B: Seeded;

beforeAll(async () => {
    A = await seedCompany('A');
    B = await seedCompany('B');
});

afterAll(async () => {
    const userIds = seeded.map(s => s.userId);
    const companyIds = seeded.map(s => s.companyId);
    await prisma.oAuthToken.deleteMany({ where: { companyId: { in: companyIds } } });
    await prisma.oAuthGrant.deleteMany({ where: { companyId: { in: companyIds } } });
    await prisma.oAuthAuthorizationCode.deleteMany({ where: { companyId: { in: companyIds } } });
    await prisma.oAuthPreAuthorization.deleteMany({ where: { companyId: { in: companyIds } } });
    await prisma.oAuthClient.deleteMany({ where: { clientId: { in: clientIds } } });
    await prisma.dotRejectedAttempt.deleteMany({ where: { value: { contains: RUN } } });
    await prisma.user.deleteMany({ where: { id: { in: userIds } } });
    await prisma.role.deleteMany({ where: { id: { in: seeded.map(s => s.roleId) } } });
    await prisma.company.deleteMany({ where: { id: { in: companyIds } } });
});

describe('dot-connector repo (BD real)', () => {
    it("exchangeCodeAtomically concurrente: un 'ok' y un 'reuse'", async () => {
        const s = await seedCompany('EX');
        const code = await codeFor(s);
        const now = at(1000);
        const results = await Promise.all([
            exchangeCodeAtomically(code.codeHash, now, builder(now)),
            exchangeCodeAtomically(code.codeHash, now, builder(now)),
        ]);
        const statuses = results.map(r => r.status).sort();
        expect(statuses).toEqual(['ok', 'reuse']);
        const reuse = results.find(r => r.status === 'reuse');
        expect(reuse).toEqual({ status: 'reuse', familyId: code.familyId });
        // C2: el repositorio no revoca; eso le toca al llamador (Task 5).
        const grant = await findGrant(code.familyId);
        expect(grant?.revokedAt).toBeNull();
        expect(await prisma.oAuthToken.count({ where: { familyId: code.familyId } })).toBe(2);
    });

    it("dos códigos sin replaceExisting de la misma empresa en carrera: un 'ok' y un 'conflict'", async () => {
        const s = await seedCompany('RACE');
        const [c1, c2] = await Promise.all([codeFor(s), codeFor(s)]);
        const now = at(1000);
        const results = await Promise.all([
            exchangeCodeAtomically(c1.codeHash, now, builder(now, false)),
            exchangeCodeAtomically(c2.codeHash, now, builder(now, false)),
        ]);
        expect(results.map(r => r.status).sort()).toEqual(['conflict', 'ok']);
        expect(await prisma.oAuthGrant.count({ where: { companyId: s.companyId, revokedAt: null } })).toBe(1);
        // El código del perdedor queda consumido.
        expect(await prisma.oAuthAuthorizationCode.count({ where: { codeHash: { in: [c1.codeHash, c2.codeHash] }, usedAt: null } })).toBe(0);
    });

    it('exchangeCodeAtomically con revokeOthers reemplaza la conexión anterior', async () => {
        const s = await seedCompany('REPL');
        const first = await connect(s, at(1000), false);
        const code = await codeFor(s, { replaceExisting: true });
        const result = await exchangeCodeAtomically(code.codeHash, at(2000), builder(at(2000), true));
        expect(result).toEqual({ status: 'ok', revokedFamilyIds: [first.familyId], expiredFamilyIds: [] });
        const old = await findGrant(first.familyId);
        expect(old?.revokedReason).toBe('REEMPLAZADA');
        expect((await findActiveGrantOfCompany(s.companyId, new Date()))?.familyId).toBe(code.familyId);
    });

    it("exchangeCodeAtomically: código inexistente o vencido → 'not_found'", async () => {
        expect(await exchangeCodeAtomically(hash(), at(1000), builder(at(1000)))).toEqual({ status: 'not_found' });
        const code = await codeFor(A);
        expect(await exchangeCodeAtomically(code.codeHash, at(61_000), builder(at(61_000)))).toEqual({ status: 'not_found' });
    });

    it('consumePreAuth rechaza una pre-autorización creada después de la solicitud', async () => {
        const requestCreatedAt = at(0);
        await createPreAuth({ userId: A.userId, companyId: A.companyId }, at(5000));
        expect(await consumePreAuth(A.userId, at(6000), requestCreatedAt)).toBeNull();
        await prisma.oAuthPreAuthorization.deleteMany({ where: { userId: A.userId } });
    });

    it('consumePreAuth: vencida → null', async () => {
        await createPreAuth({ userId: A.userId, companyId: A.companyId }, at(0));
        expect(await consumePreAuth(A.userId, at(1_800_001), at(1000))).toBeNull();
        await prisma.oAuthPreAuthorization.deleteMany({ where: { userId: A.userId } });
    });

    it('consumePreAuth: de otro usuario → null', async () => {
        await createPreAuth({ userId: B.userId, companyId: B.companyId }, at(0));
        expect(await consumePreAuth(A.userId, at(1000), at(1000))).toBeNull();
        await prisma.oAuthPreAuthorization.deleteMany({ where: { userId: B.userId } });
    });

    it('consumePreAuth: una sola vez, también en carrera', async () => {
        const pre = await createPreAuth({ userId: A.userId, companyId: A.companyId }, at(0));
        const results = await Promise.all([
            consumePreAuth(A.userId, at(1000), at(1000)),
            consumePreAuth(A.userId, at(1000), at(1000)),
        ]);
        expect(results.filter(r => r !== null)).toEqual([pre.id]);
        expect(await consumePreAuth(A.userId, at(2000), at(2000))).toBeNull();
        await prisma.oAuthPreAuthorization.deleteMany({ where: { userId: A.userId } });
    });

    it("rotateRefresh concurrente → un 'rotated' y un 'already_used'", async () => {
        const s = await seedCompany('ROT');
        const { familyId, refreshHash } = await connect(s);
        const now = at(10_000);
        const results = await Promise.all([
            rotateRefresh(refreshHash, now, { tokens: pair(now), graceEnc: 'v1.enc-a' }),
            rotateRefresh(refreshHash, now, { tokens: pair(now), graceEnc: 'v1.enc-b' }),
        ]);
        expect([...results].sort()).toEqual(['already_used', 'rotated']);
        const old = await findToken(refreshHash);
        expect(old?.usedAt).toEqual(now);
        expect(old?.graceEnc).toMatch(/^v1\.enc-[ab]$/);
        expect(old?.grant.familyId).toBe(familyId);
        // Par original + un solo par sucesor.
        expect(await prisma.oAuthToken.count({ where: { familyId } })).toBe(4);
        expect(await rotateRefresh(hash(), now, { tokens: [], graceEnc: null })).toBe('not_found');
    });

    it('purgeExpired anula graceEnc pasada la gracia y conserva la vigente', async () => {
        const s = await seedCompany('PURGE');
        const old = await connect(s, at(1000));
        const recent = await connect(s, at(1000));
        await rotateRefresh(old.refreshHash, at(10_000), { tokens: pair(at(10_000)), graceEnc: 'v1.viejo' });
        await rotateRefresh(recent.refreshHash, at(80_000), { tokens: pair(at(80_000)), graceEnc: 'v1.reciente' });
        const expiredRequestCode = await codeFor(s);

        await purgeExpired(at(100_000), 60_000);

        expect((await findToken(old.refreshHash))?.graceEnc).toBeNull();
        expect((await findToken(recent.refreshHash))?.graceEnc).toBe('v1.reciente');
        // Un código vencido sigue 1 h más (detección de reúso sin depender del temporizador).
        expect(await prisma.oAuthAuthorizationCode.findUnique({ where: { codeHash: expiredRequestCode.codeHash } })).not.toBeNull();
        expect(await purgeExpired(at(60_000 + 3_600_000 + 1), 60_000)).toBeGreaterThanOrEqual(1);
        expect(await prisma.oAuthAuthorizationCode.findUnique({ where: { codeHash: expiredRequestCode.codeHash } })).toBeNull();
    });

    it('revokeGrantsOfCompany no toca otras empresas', async () => {
        const sa = await seedCompany('REVA');
        const sb = await seedCompany('REVB');
        const ga = await connect(sa);
        const gb = await connect(sb);
        const revoked = await revokeGrantsOfCompany(sa.companyId, 'MANUAL', at(5000));
        expect(revoked).toEqual([ga.familyId]);
        expect((await findGrant(ga.familyId))?.revokedReason).toBe('MANUAL');
        expect((await findGrant(gb.familyId))?.revokedAt).toBeNull();
    });

    it('revokeGrantsOfCompany en carrera con un canje no deja ninguna familia activa', async () => {
        for (let round = 0; round < 5; round += 1) {
            const s = await seedCompany(`RRACE${round}`);
            const code = await codeFor(s, { replaceExisting: true });
            const now = at(1000);
            const [exchange, revoked] = await Promise.all([
                exchangeCodeAtomically(code.codeHash, now, builder(now, true)),
                revokeGrantsOfCompany(s.companyId, 'SEGURIDAD', now),
            ]);
            expect(await prisma.oAuthGrant.count({ where: { companyId: s.companyId, revokedAt: null } })).toBe(0);
            if (exchange.status === 'ok') {
                expect(revoked).toEqual([code.familyId]);
                expect((await findGrant(code.familyId))?.revokedReason).toBe('SEGURIDAD');
            } else {
                expect(exchange).toEqual({ status: 'reuse', familyId: code.familyId });
                expect(revoked).toEqual([]);
            }
        }
    });

    it('un código sin canjear queda inutilizable tras revokeGrantsOfCompany', async () => {
        const s = await seedCompany('BURN');
        const other = await seedCompany('BURNB');
        const code = await codeFor(s);
        const otherCode = await codeFor(other);
        expect(await revokeGrantsOfCompany(s.companyId, 'SEGURIDAD', at(1000))).toEqual([]);
        const result = await exchangeCodeAtomically(code.codeHash, at(2000), builder(at(2000), true));
        expect(result.status).not.toBe('ok');
        expect(await findGrant(code.familyId)).toBeNull();
        // Los códigos de otras empresas no se tocan.
        expect((await prisma.oAuthAuthorizationCode.findUnique({ where: { codeHash: otherCode.codeHash } }))?.usedAt).toBeNull();
    });

    it('deleteUnusedDcrClients conserva CIMD, usados y con familia', async () => {
        const created = at(-8 * 24 * 3600_000);
        const ids = {
            unused: `dcr-unused-${RUN}`,
            used: `dcr-used-${RUN}`,
            family: `dcr-family-${RUN}`,
            cimd: `https://openai.test/cimd-${RUN}`,
            fresh: `dcr-fresh-${RUN}`,
        };
        clientIds.push(...Object.values(ids));
        await upsertClient({ clientId: ids.unused, kind: 'DCR', redirectUris: [REDIRECT] }, created);
        await upsertClient({ clientId: ids.used, kind: 'DCR', redirectUris: [REDIRECT] }, created);
        await prisma.oAuthClient.update({ where: { clientId: ids.used }, data: { lastUsedAt: created } });
        await upsertClient({ clientId: ids.family, kind: 'DCR', redirectUris: [REDIRECT] }, created);
        await upsertClient({ clientId: ids.cimd, kind: 'CIMD', redirectUris: [REDIRECT] }, created);
        await upsertClient({ clientId: ids.fresh, kind: 'DCR', redirectUris: [REDIRECT] }, at(0));
        const s = await seedCompany('DCR');
        await prisma.oAuthGrant.create({
            data: {
                familyId: randomUUID(), clientId: ids.family, userId: s.userId, companyId: s.companyId,
                scopes: ['dot:read'], resource: RESOURCE, authStamp: 'a'.repeat(64),
            },
        });

        const deleted = await deleteUnusedDcrClients(at(-7 * 24 * 3600_000));

        expect(deleted).toBeGreaterThanOrEqual(1);
        const left = await prisma.oAuthClient.findMany({ where: { clientId: { in: Object.values(ids) } }, select: { clientId: true } });
        expect(left.map(c => c.clientId).sort()).toEqual([ids.cimd, ids.family, ids.fresh, ids.used].sort());
    });

    it('recordRejection deduplica en 10 min', async () => {
        const value = `https://evil.test/cb-${RUN}`;
        expect(await recordRejection('REDIRECT_URI', value, at(0))).toBe(true);
        expect(await recordRejection('REDIRECT_URI', value, at(9 * 60_000))).toBe(false);
        expect(await recordRejection('CLIENTE', value, at(9 * 60_000))).toBe(true);
        expect(await recordRejection('REDIRECT_URI', value, at(10 * 60_000 + 1))).toBe(true);
        expect(await prisma.dotRejectedAttempt.count({ where: { value } })).toBe(3);
    });
});
