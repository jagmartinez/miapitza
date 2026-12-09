import { afterAll, describe, expect, it } from '@jest/globals';
import { randomUUID } from 'node:crypto';
import prisma from '../../../utils/prisma';
import { sha256Hex } from '../../../dot-connector/crypto';
import { createCode, createPreAuth, exchangeCodeAtomically } from '../../../dot-connector/repo';
import { revokeDotGrantsForUser } from '../../../dot-connector/revocation';

/**
 * `revokeDotGrantsForUser` sobre la BD de integración: sin filas dot del
 * usuario no toma el candado de `Company` (cambios de contraseña, rol o estado
 * de usuarios sin conector no esperan ni bloquean a nadie); con filas, revoca.
 */

const RUN = `${Date.now()}_${process.pid}`;
const RESOURCE = 'https://dot.test/mcp';
const REDIRECT = 'https://chatgpt.com/connector/oauth/cb';
const hash = () => sha256Hex(randomUUID());

interface Seeded { companyId: number; userId: number; roleId: number }
const seeded: Seeded[] = [];
let seq = 0;

async function seedCompany(): Promise<Seeded> {
    seq += 1;
    const tag = `${RUN}_${seq}`;
    const company = await prisma.company.create({ data: { name: `DOT_REV_${tag}` } });
    const role = await prisma.role.create({ data: { name: `DOT_REV_ROLE_${tag}`, companyId: company.id } });
    const user = await prisma.user.create({
        data: {
            name: `Dot rev ${tag}`, email: `dot_rev_${tag}@example.test`, username: `dot_rev_${tag}`,
            password: 'x', roleId: role.id, companyId: company.id, status: 'ACTIVE',
        },
    });
    const row = { companyId: company.id, userId: user.id, roleId: role.id };
    seeded.push(row);
    return row;
}

const codeFor = (s: Seeded, now = new Date()) => createCode({
    codeHash: hash(), clientId: `dot-rev-${RUN}`, userId: s.userId, companyId: s.companyId,
    scopes: ['dot:read'], codeChallenge: 'c'.repeat(43), redirectUri: REDIRECT, resource: RESOURCE,
}, now);

/**
 * Mantiene `Company ... FOR UPDATE` en otra transacción mientras corre `fn`.
 * Devuelve lo que tardó `fn` y su resultado; suelta el candado al final.
 */
async function whileCompanyLocked<T>(companyId: number, fn: () => Promise<T>): Promise<{ ms: number; value: T }> {
    let release!: () => void;
    const released = new Promise<void>(resolve => { release = resolve; });
    let locked!: () => void;
    const isLocked = new Promise<void>(resolve => { locked = resolve; });
    const holder = prisma.$transaction(async tx => {
        await tx.$queryRaw`SELECT id FROM \`Company\` WHERE id = ${companyId} FOR UPDATE`;
        locked();
        await released;
    }, { timeout: 20_000 });
    await isLocked;
    const t0 = Date.now();
    try {
        const value = await fn();
        return { ms: Date.now() - t0, value };
    } finally {
        release();
        await holder;
    }
}

afterAll(async () => {
    const companyIds = seeded.map(s => s.companyId);
    await prisma.oAuthToken.deleteMany({ where: { companyId: { in: companyIds } } });
    await prisma.oAuthGrant.deleteMany({ where: { companyId: { in: companyIds } } });
    await prisma.oAuthAuthorizationCode.deleteMany({ where: { companyId: { in: companyIds } } });
    await prisma.oAuthPreAuthorization.deleteMany({ where: { companyId: { in: companyIds } } });
    await prisma.auditLog.deleteMany({ where: { companyId: { in: companyIds } } });
    await prisma.user.deleteMany({ where: { companyId: { in: companyIds } } });
    await prisma.role.deleteMany({ where: { id: { in: seeded.map(s => s.roleId) } } });
    await prisma.company.deleteMany({ where: { id: { in: companyIds } } });
});

describe('revokeDotGrantsForUser (BD real)', () => {
    it('usuario sin filas dot: devuelve 0 sin esperar el candado de Company ni escribir', async () => {
        const s = await seedCompany();
        // Filas ya cerradas no cuentan: código usado, pre-autorización usada y vencida.
        const used = await codeFor(s);
        await prisma.oAuthAuthorizationCode.update({ where: { id: used.id }, data: { usedAt: new Date() } });
        const pre = await createPreAuth({ userId: s.userId, companyId: s.companyId }, new Date());
        await prisma.oAuthPreAuthorization.update({ where: { id: pre.id }, data: { usedAt: new Date() } });
        // Vencida hace más que la holgura de la lectura previa (5 min).
        await createPreAuth({ userId: s.userId, companyId: s.companyId }, new Date(Date.now() - 3_600_000));

        const { ms, value } = await whileCompanyLocked(s.companyId, () =>
            prisma.$transaction(tx => revokeDotGrantsForUser(s.userId, 'CAMBIO_CONTRASENA', tx), { timeout: 15_000 }));
        expect(value).toBe(0);
        // Con el candado tomado habría esperado hasta liberarlo (o al lock wait timeout).
        expect(ms).toBeLessThan(2_000);
        expect(await prisma.auditLog.count({ where: { companyId: s.companyId, action: 'DOT_REVOKED' } })).toBe(0);
    });

    it('usuario con una familia activa: la revoca (SEGURIDAD) y quema códigos y pre-autorizaciones', async () => {
        const s = await seedCompany();
        const code = await codeFor(s);
        const now = new Date();
        const ex = await exchangeCodeAtomically(code.codeHash, now, () => ({
            grant: { scopes: ['dot:read'], resource: RESOURCE, authStamp: 'a'.repeat(64) },
            tokens: [],
            revokeOthers: false,
        }));
        expect(ex.status).toBe('ok');
        const pending = await codeFor(s);
        const pre = await createPreAuth({ userId: s.userId, companyId: s.companyId }, now);

        const count = await prisma.$transaction(tx => revokeDotGrantsForUser(s.userId, 'CAMBIO_ROL', tx));
        expect(count).toBe(1);
        const grant = await prisma.oAuthGrant.findUnique({ where: { familyId: code.familyId } });
        expect(grant?.revokedReason).toBe('SEGURIDAD');
        expect((await prisma.oAuthAuthorizationCode.findUnique({ where: { id: pending.id } }))?.usedAt).not.toBeNull();
        expect((await prisma.oAuthPreAuthorization.findUnique({ where: { id: pre.id } }))?.usedAt).not.toBeNull();
        expect(await prisma.auditLog.count({ where: { companyId: s.companyId, action: 'DOT_REVOKED' } })).toBe(1);
    });

    it('usuario con solo un código sin canjear o solo una pre-autorización vigente: los quema', async () => {
        const s = await seedCompany();
        const pending = await codeFor(s);
        await expect(prisma.$transaction(tx => revokeDotGrantsForUser(s.userId, 'CAMBIO_CONTRASENA', tx))).resolves.toBe(0);
        expect((await prisma.oAuthAuthorizationCode.findUnique({ where: { id: pending.id } }))?.usedAt).not.toBeNull();

        const t = await seedCompany();
        const pre = await createPreAuth({ userId: t.userId, companyId: t.companyId }, new Date());
        await expect(prisma.$transaction(tx => revokeDotGrantsForUser(t.userId, 'CAMBIO_CONTRASENA', tx))).resolves.toBe(0);
        expect((await prisma.oAuthPreAuthorization.findUnique({ where: { id: pre.id } }))?.usedAt).not.toBeNull();
    });
});
