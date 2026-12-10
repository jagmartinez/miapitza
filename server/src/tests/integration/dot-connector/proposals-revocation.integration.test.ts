import { afterAll, beforeAll, beforeEach, describe, expect, it, jest } from '@jest/globals';
import bcrypt from 'bcryptjs';
import { randomUUID } from 'node:crypto';
import type { Express } from 'express';
import type { DotProposalStatus } from '@prisma/client';
import prisma from '../../../utils/prisma';
import { invalidatePermissionCache } from '../../../middlewares/auth';
import { AuthService } from '../../../services/auth.service';
import { sha256Hex } from '../../../dot-connector/crypto';
import { CLOSED_MESSAGES } from '../../../dot-connector/proposals/cancel';
import { claimProposal, closeProposal, type ProposalScope } from '../../../dot-connector/proposals/repo';
import { createCode, exchangeCodeAtomically, revokeGrant, revokeGrantsOfCompany } from '../../../dot-connector/repo';
import { runDotMaintenance } from '../../../dot-connector/maintenance';
import { revokeToken, type TokenDeps } from '../../../dot-connector/tokens';
import type { DotConnectorHandle } from '../../../dot-connector';
import { makeTestCfg } from './test-app';
import { webLogin } from './helpers';

/**
 * Toda revocación de una familia (cuatro caminos más el vencimiento) deja sus
 * propuestas PENDING_CONFIRMATION en CANCELLED en la misma transacción, sin
 * tocar las APPLYING, y sin deadlocks contra las operaciones de propuestas.
 */

const RUN = `${Date.now()}_${process.pid}`;
const PW = 'Clave-Correcta-123!';
const PW2 = 'Clave-Nueva-456!';
const RESOURCE = 'https://dot.test/mcp';
const REDIRECT = 'https://chatgpt.com/connector/oauth/cb';
const CLIENT = `dot-prrev-${RUN}`;
const HOUR = 3_600_000;
const DAY = 24 * HOUR;

const ENV: Record<string, string> = {
    DOT_CONNECTOR_ENABLED: 'true',
    PUBLIC_BASE_URL: 'https://dot.test',
    DOT_REDIRECT_URI_ALLOWLIST: REDIRECT,
    DOT_CONNECTOR_ENC_KEY: Buffer.alloc(32, 11).toString('base64'),
    DOT_CIMD_HOST_ALLOWLIST: '',
    DOT_REFRESH_GRACE_SECONDS: '60',
    PLATFORM_TENANCY_MODE: 'multi',
    PLATFORM_ADMIN_COMPANY_ID: '',
};
const savedEnv: Record<string, string | undefined> = {};

interface Actor extends ProposalScope { roleId: number; familyId: string; username: string }
const companies: number[] = [];
const cipher = bcrypt.hashSync(PW, 4);
let seq = 0;
let app: Express;
let handle: DotConnectorHandle | null = null;

async function seedCompany(): Promise<number> {
    const c = await prisma.company.create({ data: { name: `DOT_PRREV_${RUN}_${companies.length}`, active: true } });
    companies.push(c.id);
    return c.id;
}

async function seedActor(companyId: number, over: { roleName?: string; withGrant?: boolean; familyExpiresAt?: Date | null } = {}): Promise<Actor> {
    seq += 1;
    const tag = `${RUN}_${seq}`;
    const role = await prisma.role.create({ data: { name: over.roleName ?? `DOT_PRREV_ROLE_${tag}`, companyId } });
    const user = await prisma.user.create({
        data: {
            name: `Dot prrev ${tag}`, email: `dot_prrev_${tag}@example.test`, username: `dot_prrev_${tag}`, password: cipher,
            roleId: role.id, companyId, status: 'ACTIVE', mustChangePassword: false, passwordChangedAt: new Date(),
        },
    });
    const familyId = randomUUID();
    if (over.withGrant !== false) {
        await prisma.oAuthGrant.create({
            data: {
                familyId, clientId: CLIENT, userId: user.id, companyId, scopes: ['dot:read', 'dot:hr.decide'], resource: RESOURCE,
                authStamp: 'a'.repeat(64), familyExpiresAt: over.familyExpiresAt ?? null,
            },
        });
    }
    return { companyId, userId: user.id, roleId: role.id, familyId, username: user.username };
}

let reqSeq = 1000;
async function pending(a: Actor, status: DotProposalStatus = 'PENDING_CONFIRMATION') {
    reqSeq += 1;
    return prisma.dotDecisionProposal.create({
        data: {
            companyId: a.companyId, userId: a.userId, familyId: a.familyId, clientId: CLIENT, kind: 'OVERTIME', requestId: reqSeq,
            decision: 'APPROVED', reason: 'Cumple el horario', fingerprint: 'f'.repeat(64),
            pendingKey: `${a.userId}:OVERTIME:${reqSeq}`, status, expiresAt: new Date(Date.now() + DAY),
            ...(status === 'APPLYING' ? { applyingAt: new Date(), firstApplyingAt: new Date() } : {}),
        },
    });
}

const rowOf = (id: number) => prisma.dotDecisionProposal.findUniqueOrThrow({ where: { id } });
const auditCount = (entityId: number, actions: string[]) =>
    prisma.auditLog.count({ where: { entityType: 'DotDecisionProposal', entityId, action: { in: actions as never[] } } });

async function expectCancelled(id: number, code: 'CONEXION_REVOCADA' | 'CONEXION_VENCIDA') {
    expect(await rowOf(id)).toMatchObject({
        status: 'CANCELLED', closedCode: code, closedMessage: CLOSED_MESSAGES[code], pendingKey: null,
    });
    expect(await auditCount(id, ['DOT_DECISION_CANCELLED'])).toBe(1);
}

beforeAll(async () => {
    for (const [k, v] of Object.entries(ENV)) {
        savedEnv[k] = process.env[k];
        process.env[k] = v;
    }
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const mod = require('../../../app') as typeof import('../../../app');
    app = mod.default;
    handle = mod.dotConnector;
});

beforeEach(() => {
    jest.spyOn(console, 'log').mockImplementation(() => undefined);
    jest.spyOn(console, 'warn').mockImplementation(() => undefined);
    invalidatePermissionCache();
});

afterAll(async () => {
    handle?.stop();
    if (companies.length > 0) {
        const users = (await prisma.user.findMany({ where: { companyId: { in: companies } }, select: { id: true } })).map(u => u.id);
        await prisma.userSession.deleteMany({ where: { userId: { in: users } } });
        await prisma.auditLog.deleteMany({ where: { OR: [{ companyId: { in: companies } }, { userId: { in: users } }] } });
        await prisma.dotDecisionProposal.deleteMany({ where: { companyId: { in: companies } } });
        await prisma.oAuthToken.deleteMany({ where: { companyId: { in: companies } } });
        await prisma.oAuthAuthorizationCode.deleteMany({ where: { companyId: { in: companies } } });
        await prisma.oAuthGrant.deleteMany({ where: { companyId: { in: companies } } });
        await prisma.user.deleteMany({ where: { companyId: { in: companies } } });
        await prisma.role.deleteMany({ where: { companyId: { in: companies } } });
        await prisma.company.deleteMany({ where: { id: { in: companies } } });
    }
    for (const [k, v] of Object.entries(savedEnv)) {
        if (v === undefined) delete process.env[k];
        else process.env[k] = v;
    }
});

describe('la revocación cancela las propuestas pendientes', () => {
    it('revokeGrant (MANUAL, desde tokens.revokeToken) cancela con CONEXION_REVOCADA', async () => {
        const co = await seedCompany(); const u = await seedActor(co);
        const p = await pending(u);
        const token = `tok-${RUN}-${randomUUID()}`;
        await prisma.oAuthToken.create({
            data: {
                tokenHash: sha256Hex(token), type: 'ACCESS', familyId: u.familyId, clientId: CLIENT, userId: u.userId, companyId: co,
                scopes: ['dot:read'], resource: RESOURCE, expiresAt: new Date(Date.now() + HOUR),
            },
        });
        const deps = { cfg: makeTestCfg(), now: () => new Date() } as unknown as TokenDeps;
        await revokeToken(deps, { client_id: CLIENT } as never, token);
        expect((await prisma.oAuthGrant.findUniqueOrThrow({ where: { familyId: u.familyId } })).revokedReason).toBe('MANUAL');
        await expectCancelled(p.id, 'CONEXION_REVOCADA');
    });

    it('POST /api/dot-connector/revoke cancela', async () => {
        const co = await seedCompany();
        const perms = ['hr.workforce.self', 'hr.workforce.read', 'surveys.view', 'hr.payroll.read'];
        for (const name of perms) await prisma.permission.upsert({ where: { name }, update: {}, create: { name, description: name } });
        const u = await seedActor(co, { roleName: 'ADMIN' });
        await prisma.role.update({ where: { id: u.roleId }, data: { permissions: { connect: perms.map(name => ({ name })) } } });
        const p = await pending(u);
        const s = await webLogin(app, u.username, PW);
        const res = await s.agent.post('/api/dot-connector/revoke').set('X-CSRF-Token', s.csrf).send({});
        expect(res.status).toBe(200);
        expect(res.body.revocadas).toBe(1);
        await expectCancelled(p.id, 'CONEXION_REVOCADA');
    });

    it('AuthService.changePassword cancela', async () => {
        const co = await seedCompany(); const u = await seedActor(co);
        const p = await pending(u);
        await AuthService.changePassword(u.userId, PW, PW2);
        expect((await prisma.oAuthGrant.findUniqueOrThrow({ where: { familyId: u.familyId } })).revokedReason).toBe('SEGURIDAD');
        await expectCancelled(p.id, 'CONEXION_REVOCADA');
    });

    it('canje con replaceExisting cancela las de la familia reemplazada', async () => {
        const co = await seedCompany(); const u = await seedActor(co);
        const p = await pending(u);
        const newFamily = randomUUID();
        const code = await createCode({
            codeHash: sha256Hex(randomUUID()), familyId: newFamily, clientId: CLIENT, userId: u.userId, companyId: co,
            scopes: ['dot:read'], codeChallenge: 'c'.repeat(43), redirectUri: REDIRECT, resource: RESOURCE, replaceExisting: true,
        }, new Date());
        const now = new Date();
        const r = await exchangeCodeAtomically(code.codeHash, now, () => ({
            grant: { scopes: ['dot:read'], resource: RESOURCE, authStamp: 'b'.repeat(64) }, tokens: [], revokeOthers: true,
        }));
        expect(r).toMatchObject({ status: 'ok', revokedFamilyIds: [u.familyId] });
        expect((await prisma.oAuthGrant.findUniqueOrThrow({ where: { familyId: u.familyId } })).revokedReason).toBe('REEMPLAZADA');
        await expectCancelled(p.id, 'CONEXION_REVOCADA');
    });

    it('revocación VENCIDA desde el mantenimiento: CANCELLED CONEXION_VENCIDA con su texto', async () => {
        const co = await seedCompany();
        const u = await seedActor(co, { familyExpiresAt: new Date(Date.now() - HOUR) });
        const p = await pending(u);
        await runDotMaintenance(new Date(), makeTestCfg());
        expect((await prisma.oAuthGrant.findUniqueOrThrow({ where: { familyId: u.familyId } })).revokedReason).toBe('VENCIDA');
        await expectCancelled(p.id, 'CONEXION_VENCIDA');
        expect((await rowOf(p.id)).closedMessage).toBe(CLOSED_MESSAGES.CONEXION_VENCIDA);
    });

    it('vencida al canjear: la familia vencida cancela con CONEXION_VENCIDA', async () => {
        const co = await seedCompany();
        const u = await seedActor(co, { familyExpiresAt: new Date(Date.now() - HOUR) });
        const p = await pending(u);
        const code = await createCode({
            codeHash: sha256Hex(randomUUID()), familyId: randomUUID(), clientId: CLIENT, userId: u.userId, companyId: co,
            scopes: ['dot:read'], codeChallenge: 'c'.repeat(43), redirectUri: REDIRECT, resource: RESOURCE, replaceExisting: false,
        }, new Date());
        const r = await exchangeCodeAtomically(code.codeHash, new Date(), () => ({
            grant: { scopes: ['dot:read'], resource: RESOURCE, authStamp: 'b'.repeat(64) }, tokens: [], revokeOthers: false,
        }));
        expect(r).toMatchObject({ status: 'ok', expiredFamilyIds: [u.familyId] });
        await expectCancelled(p.id, 'CONEXION_VENCIDA');
    });

    it('otra empresa y la familia de otro ADMIN de la misma empresa no cambian', async () => {
        const a = await seedCompany(); const b = await seedCompany();
        const u1 = await seedActor(a); const u2 = await seedActor(a); const other = await seedActor(b);
        const p1 = await pending(u1); const p2 = await pending(u2); const p3 = await pending(other);
        await revokeGrant(u1.familyId, 'MANUAL', new Date());
        await expectCancelled(p1.id, 'CONEXION_REVOCADA');
        expect((await rowOf(p2.id)).status).toBe('PENDING_CONFIRMATION');
        expect((await rowOf(p3.id)).status).toBe('PENDING_CONFIRMATION');
        await revokeGrantsOfCompany(a, 'MANUAL', new Date());
        await expectCancelled(p2.id, 'CONEXION_REVOCADA');
        expect((await rowOf(p3.id)).status).toBe('PENDING_CONFIRMATION');
    });

    it('APPLYING no se cancela', async () => {
        const co = await seedCompany(); const u = await seedActor(co);
        const p = await pending(u, 'APPLYING');
        await revokeGrant(u.familyId, 'MANUAL', new Date());
        expect((await rowOf(p.id)).status).toBe('APPLYING');
        expect(await auditCount(p.id, ['DOT_DECISION_CANCELLED'])).toBe(0);
    });
});

describe('concurrencia sin deadlocks', () => {
    it('una propuesta confirmada mientras changePassword espera el candado de Company también se cancela', async () => {
        const co = await seedCompany(); const u = await seedActor(co);
        let release!: () => void;
        const released = new Promise<void>(resolve => { release = resolve; });
        let locked!: () => void;
        const isLocked = new Promise<void>(resolve => { locked = resolve; });
        let proposalId = 0;
        // Como un proponente que ya tiene `Company` y aún no confirma su transacción.
        const holder = prisma.$transaction(async tx => {
            await tx.$queryRaw`SELECT id FROM \`Company\` WHERE id = ${co} FOR UPDATE`;
            reqSeq += 1;
            const row = await tx.dotDecisionProposal.create({
                data: {
                    companyId: co, userId: u.userId, familyId: u.familyId, clientId: CLIENT, kind: 'OVERTIME', requestId: reqSeq,
                    decision: 'APPROVED', reason: 'Cumple el horario', fingerprint: 'f'.repeat(64),
                    pendingKey: `${u.userId}:OVERTIME:${reqSeq}`, status: 'PENDING_CONFIRMATION', expiresAt: new Date(Date.now() + DAY),
                },
            });
            proposalId = row.id;
            locked();
            await released;
        }, { timeout: 30_000 });
        await isLocked;
        const change = AuthService.changePassword(u.userId, PW, PW2);
        // changePassword ya hizo su lectura previa y espera el candado de Company.
        await new Promise(r => setTimeout(r, 1500));
        release();
        await holder;
        await change;
        const p = { id: proposalId };
        await expectCancelled(p.id, 'CONEXION_REVOCADA');
    }, 60_000);

    it('revocación y claimProposal simultáneos (10 veces) → CANCELLED, o APPLYING con applyingAt < revokedAt', async () => {
        for (let i = 0; i < 10; i += 1) {
            const co = await seedCompany(); const u = await seedActor(co);
            const p = await pending(u);
            const claimNow = new Date();
            const revokeNow = new Date(claimNow.getTime() + 1000);
            await Promise.all([revokeGrant(u.familyId, 'MANUAL', revokeNow), claimProposal(p.id, u, claimNow)]);
            const row = await rowOf(p.id);
            const grant = await prisma.oAuthGrant.findUniqueOrThrow({ where: { familyId: u.familyId } });
            expect(grant.revokedAt).not.toBeNull();
            if (row.status === 'APPLYING') {
                expect(row.applyingAt!.getTime()).toBeLessThan(grant.revokedAt!.getTime());
            } else {
                expect(row).toMatchObject({ status: 'CANCELLED', closedCode: 'CONEXION_REVOCADA' });
            }
        }
    }, 120_000);

    it("changePassword y closeProposal('DECLINED') simultáneos (10 veces) → sin deadlock; DECLINED o CANCELLED; la contraseña cambia", async () => {
        for (let i = 0; i < 10; i += 1) {
            const co = await seedCompany(); const u = await seedActor(co);
            const p = await pending(u);
            await Promise.all([
                AuthService.changePassword(u.userId, PW, PW2),
                closeProposal(p.id, u, 'DECLINED', ['PENDING_CONFIRMATION'], {}, new Date()),
            ]);
            const row = await rowOf(p.id);
            expect(['DECLINED', 'CANCELLED']).toContain(row.status);
            const user = await prisma.user.findUniqueOrThrow({ where: { id: u.userId } });
            expect(await bcrypt.compare(PW2, user.password)).toBe(true);
        }
    }, 180_000);

    it("revokeGrantsOfCompany y closeProposal('EXPIRED') simultáneos (10 veces) → sin deadlock; un solo AuditLog de cierre", async () => {
        for (let i = 0; i < 10; i += 1) {
            const co = await seedCompany(); const u = await seedActor(co);
            const p = await pending(u);
            await Promise.all([
                revokeGrantsOfCompany(co, 'MANUAL', new Date()),
                closeProposal(p.id, u, 'EXPIRED', ['PENDING_CONFIRMATION'], {}, new Date()),
            ]);
            const row = await rowOf(p.id);
            expect(['EXPIRED', 'CANCELLED']).toContain(row.status);
            expect(await auditCount(p.id, ['DOT_DECISION_EXPIRED', 'DOT_DECISION_CANCELLED'])).toBe(1);
        }
    }, 120_000);
});

describe('flag apagado', () => {
    it('cargar auth.service no carga dot-connector/index, proposals/repo ni confirm', () => {
        const loaded: string[] = [];
        const watch = (rel: string, label: string) => jest.doMock(rel, () => {
            loaded.push(label);
            return jest.requireActual(rel);
        });
        const saved = process.env.DOT_CONNECTOR_ENABLED;
        delete process.env.DOT_CONNECTOR_ENABLED;
        try {
            jest.isolateModules(() => {
                watch('../../../dot-connector/index', 'index');
                watch('../../../dot-connector/proposals/repo', 'proposals/repo');
                try { watch('../../../dot-connector/proposals/confirm', 'confirm'); } catch { /* aún no existe */ }
                // eslint-disable-next-line @typescript-eslint/no-require-imports
                const auth = require('../../../services/auth.service') as typeof import('../../../services/auth.service');
                expect(typeof auth.AuthService.changePassword).toBe('function');
            });
        } finally {
            if (saved !== undefined) process.env.DOT_CONNECTOR_ENABLED = saved;
            jest.dontMock('../../../dot-connector/index');
            jest.dontMock('../../../dot-connector/proposals/repo');
        }
        expect(loaded).toEqual([]);
    });
});
