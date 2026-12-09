import { afterAll, beforeAll, beforeEach, describe, expect, it, jest } from '@jest/globals';
import crypto from 'node:crypto';
import bcrypt from 'bcryptjs';
import request from 'supertest';
import { InvalidGrantError } from '@modelcontextprotocol/sdk/server/auth/errors.js';
import type { Express } from 'express';
import prisma from '../../../utils/prisma';
import { loadDotConfig } from '../../../dot-connector/config';
import { newOpaqueToken, sha256Hex } from '../../../dot-connector/crypto';
import { createCode, createPreAuth, findActiveGrantOfCompany, findToken, purgeExpired, revokeGrantsOfCompany, rotateRefresh, upsertClient } from '../../../dot-connector/repo';
import { revokeDotGrantsForUser } from '../../../dot-connector/revocation';
import { AuditLogService } from '../../../services/audit-log.service';
import { REDIRECT, makeTestApp, type TestApp } from './test-app';

const RUN = `${Date.now()}_${process.pid}`;
const CLIENT = `dot-tokens-${RUN}`;
const OTHER_CLIENT = `dot-tokens-otro-${RUN}`;
const RESOURCE = 'https://dot.test/mcp';
const PW = 'Clave-Correcta-123';
const SEC = 1000;

let pwHash = '';
let seq = 0;
const companies: number[] = [];

// Reloj inyectado y mutable.
let nowMs = Date.now();
const clock = () => new Date(nowMs);
const advance = (ms: number) => { nowMs += ms; };

interface Seeded { userId: number; companyId: number; username: string }

async function seedUser(opts: { role?: string } = {}): Promise<Seeded> {
    seq += 1;
    const tag = `${RUN}_${seq}`;
    const company = await prisma.company.create({ data: { name: `DOT_TOKENS_${tag}`, active: true } });
    companies.push(company.id);
    const role = await prisma.role.create({ data: { name: opts.role ?? 'ADMIN', companyId: company.id } });
    const username = `dot_tokens_${tag}`;
    const user = await prisma.user.create({
        data: {
            name: `Dot ${tag}`,
            email: `${username}@example.test`,
            username,
            password: pwHash,
            roleId: role.id,
            companyId: company.id,
            status: 'ACTIVE',
            mustChangePassword: false,
            passwordChangedAt: new Date(),
        },
    });
    return { userId: user.id, companyId: company.id, username };
}

function pkce() {
    const verifier = crypto.randomBytes(32).toString('base64url');
    const challenge = crypto.createHash('sha256').update(verifier).digest('base64url');
    return { verifier, challenge };
}

async function newCode(s: Seeded, opts: { replaceExisting?: boolean; clientId?: string; scopes?: string[] } = {}) {
    const code = newOpaqueToken();
    const { verifier, challenge } = pkce();
    const row = await createCode({
        codeHash: sha256Hex(code),
        clientId: opts.clientId ?? CLIENT,
        userId: s.userId,
        companyId: s.companyId,
        scopes: opts.scopes ?? ['dot:read'],
        codeChallenge: challenge,
        redirectUri: REDIRECT,
        resource: RESOURCE,
        replaceExisting: opts.replaceExisting ?? false,
    }, clock());
    return { code, verifier, familyId: row.familyId };
}

function exchange(app: Express, code: string, verifier: string, over: Record<string, string | undefined> = {}) {
    const all: Record<string, string | undefined> = {
        grant_type: 'authorization_code',
        client_id: CLIENT,
        code,
        code_verifier: verifier,
        redirect_uri: REDIRECT,
        resource: RESOURCE,
        ...over,
    };
    const form: Record<string, string> = {};
    for (const [k, v] of Object.entries(all)) if (v !== undefined) form[k] = v;
    return request(app).post('/token').type('form').send(form);
}

function refresh(app: Express, refreshToken: string, over: Record<string, string | undefined> = {}) {
    const all: Record<string, string | undefined> = {
        grant_type: 'refresh_token',
        client_id: CLIENT,
        refresh_token: refreshToken,
        resource: RESOURCE,
        ...over,
    };
    const form: Record<string, string> = {};
    for (const [k, v] of Object.entries(all)) if (v !== undefined) form[k] = v;
    return request(app).post('/token').type('form').send(form);
}

interface Connected { access: string; refresh: string; familyId: string; body: Record<string, unknown> }

async function connect(app: Express, s: Seeded, opts: { replaceExisting?: boolean; scopes?: string[] } = {}): Promise<Connected> {
    const c = await newCode(s, opts);
    const res = await exchange(app, c.code, c.verifier);
    expect(res.status).toBe(200);
    return { access: res.body.access_token, refresh: res.body.refresh_token, familyId: c.familyId, body: res.body };
}

const grantOf = (familyId: string) => prisma.oAuthGrant.findUnique({ where: { familyId } });
const auditsOf = (s: Seeded, action: string) =>
    prisma.auditLog.findMany({ where: { companyId: s.companyId, action }, orderBy: { id: 'asc' } });

let t: TestApp;

beforeAll(async () => {
    pwHash = await bcrypt.hash(PW, 4);
    for (const clientId of [CLIENT, OTHER_CLIENT]) {
        await upsertClient({ clientId, kind: 'DCR', redirectUris: [REDIRECT] }, new Date());
    }
});

beforeEach(() => {
    jest.spyOn(console, 'log').mockImplementation(() => undefined);
    nowMs = Date.now();
    t = makeTestApp({ now: clock });
});

afterAll(async () => {
    if (companies.length > 0) {
        await prisma.oAuthToken.deleteMany({ where: { companyId: { in: companies } } });
        await prisma.oAuthAuthorizationCode.deleteMany({ where: { companyId: { in: companies } } });
        await prisma.oAuthGrant.deleteMany({ where: { companyId: { in: companies } } });
        await prisma.oAuthPreAuthorization.deleteMany({ where: { companyId: { in: companies } } });
        await prisma.loginAttempt.deleteMany({ where: { user: { companyId: { in: companies } } } });
        await prisma.auditLog.deleteMany({ where: { companyId: { in: companies } } });
        await prisma.user.deleteMany({ where: { companyId: { in: companies } } });
        await prisma.role.deleteMany({ where: { companyId: { in: companies } } });
        await prisma.company.deleteMany({ where: { id: { in: companies } } });
    }
    await prisma.oAuthAuthorizationRequest.deleteMany({ where: { clientId: { in: [CLIENT, OTHER_CLIENT] } } });
    await prisma.oAuthClient.deleteMany({ where: { clientId: { in: [CLIENT, OTHER_CLIENT] } } });
});

// ------------------------------------------------------------------ Canje

describe('canje de código (authorization_code)', () => {
    it('verifier PKCE incorrecto → 400 invalid_grant', async () => {
        const s = await seedUser();
        const c = await newCode(s);
        const res = await exchange(t.app, c.code, pkce().verifier);
        expect(res.status).toBe(400);
        expect(res.body.error).toBe('invalid_grant');
        expect(await grantOf(c.familyId)).toBeNull();
    });

    it('respuesta: Bearer, expires_in 3600, scope dot:read; tokens guardados solo como hash', async () => {
        const s = await seedUser();
        const c = await newCode(s);
        const res = await exchange(t.app, c.code, c.verifier);
        expect(res.status).toBe(200);
        expect(res.headers['cache-control']).toBe('no-store');
        expect(res.body).toEqual({
            access_token: expect.any(String),
            refresh_token: expect.any(String),
            token_type: 'Bearer',
            expires_in: 3600,
            scope: 'dot:read',
        });
        expect(res.body.access_token).toMatch(/^[A-Za-z0-9_-]{43}$/);
        const rows = await prisma.oAuthToken.findMany({ where: { familyId: c.familyId } });
        expect(rows.map(r => r.type).sort()).toEqual(['ACCESS', 'REFRESH']);
        const hashes = rows.map(r => r.tokenHash);
        expect(hashes).toContain(sha256Hex(res.body.access_token));
        expect(hashes).toContain(sha256Hex(res.body.refresh_token));
        expect(hashes).not.toContain(res.body.access_token);
        const grant = await grantOf(c.familyId);
        expect(grant?.clientId).toBe(CLIENT);
        expect(grant?.resource).toBe(RESOURCE);
        expect(grant?.revokedAt).toBeNull();
    });

    it('segundo canje del mismo código → invalid_grant y el access del primero deja de valer', async () => {
        const s = await seedUser();
        const c = await newCode(s);
        const first = await exchange(t.app, c.code, c.verifier);
        expect(first.status).toBe(200);
        await expect(t.provider.verifyAccessToken(first.body.access_token)).resolves.toBeDefined();
        const second = await exchange(t.app, c.code, c.verifier);
        expect(second.status).toBe(400);
        expect(second.body.error).toBe('invalid_grant');
        expect((await grantOf(c.familyId))?.revokedReason).toBe('REUSO');
        await expect(t.provider.verifyAccessToken(first.body.access_token)).rejects.toThrow();
    });

    it('dos canjes simultáneos del mismo código → uno ok y la familia termina revocada', async () => {
        const s = await seedUser();
        const c = await newCode(s);
        const results = await Promise.all([
            exchange(t.app, c.code, c.verifier),
            exchange(t.app, c.code, c.verifier),
        ]);
        const statuses = results.map(r => r.status).sort();
        expect(statuses).toEqual([200, 400]);
        expect(results.find(r => r.status === 400)?.body.error).toBe('invalid_grant');
        const grant = await grantOf(c.familyId);
        expect(grant?.revokedReason).toBe('REUSO');
        expect(grant?.revokedAt).not.toBeNull();
    });

    it('sin redirect_uri u otra → invalid_grant', async () => {
        const s = await seedUser();
        const c = await newCode(s);
        const none = await exchange(t.app, c.code, c.verifier, { redirect_uri: undefined });
        expect(none.status).toBe(400);
        expect(none.body.error).toBe('invalid_grant');
        const other = await exchange(t.app, c.code, c.verifier, { redirect_uri: 'https://chatgpt.com/otro/cb' });
        expect(other.status).toBe(400);
        expect(other.body.error).toBe('invalid_grant');
        expect(await grantOf(c.familyId)).toBeNull();
    });

    it('resource ajeno → invalid_grant', async () => {
        const s = await seedUser();
        const c = await newCode(s);
        const res = await exchange(t.app, c.code, c.verifier, { resource: 'https://otro.test/mcp' });
        expect(res.status).toBe(400);
        expect(res.body.error).toBe('invalid_grant');
        expect(await grantOf(c.familyId)).toBeNull();
    });

    it('sin resource usa el del código', async () => {
        const s = await seedUser();
        const c = await newCode(s);
        const res = await exchange(t.app, c.code, c.verifier, { resource: undefined });
        expect(res.status).toBe(200);
        const info = await t.provider.verifyAccessToken(res.body.access_token);
        expect(info.resource?.href).toBe(RESOURCE);
    });

    it('código de 61 s → invalid_grant', async () => {
        const s = await seedUser();
        const c = await newCode(s);
        advance(61 * SEC);
        const res = await exchange(t.app, c.code, c.verifier);
        expect(res.status).toBe(400);
        expect(res.body.error).toBe('invalid_grant');
        expect(await grantOf(c.familyId)).toBeNull();
    });

    it('otro client_id → invalid_grant', async () => {
        const s = await seedUser();
        const c = await newCode(s);
        const res = await exchange(t.app, c.code, c.verifier, { client_id: OTHER_CLIENT });
        expect(res.status).toBe(400);
        expect(res.body.error).toBe('invalid_grant');
        expect(await grantOf(c.familyId)).toBeNull();
    });

    it('usuario ya no elegible al canjear → invalid_grant sin familia', async () => {
        const s = await seedUser();
        const c = await newCode(s);
        await prisma.user.update({ where: { id: s.userId }, data: { status: 'INACTIVE' } });
        const res = await exchange(t.app, c.code, c.verifier);
        expect(res.status).toBe(400);
        expect(res.body.error).toBe('invalid_grant');
        expect(await grantOf(c.familyId)).toBeNull();
    });

    it('canje con replaceExisting revoca la familia anterior (REEMPLAZADA) y audita DOT_CONNECTED', async () => {
        const s = await seedUser();
        const first = await connect(t.app, s);
        const second = await connect(t.app, s, { replaceExisting: true });
        expect((await grantOf(first.familyId))?.revokedReason).toBe('REEMPLAZADA');
        expect((await grantOf(second.familyId))?.revokedAt).toBeNull();
        const audits = await auditsOf(s, 'DOT_CONNECTED');
        expect(audits).toHaveLength(2);
        const last = audits[1];
        expect(last.userId).toBe(s.userId);
        expect(last.entityType).toBe('OAuthGrant');
        expect(last.entityId).toBe((await grantOf(second.familyId))?.id);
        expect(last.details).toEqual({
            via: 'dot',
            clientId: CLIENT,
            familyId: second.familyId,
            reemplazadas: [first.familyId],
        });
    });

    it('la auditoría DOT_CONNECTED falla tras confirmar el canje → igual 200 con tokens válidos y queda en el log', async () => {
        const s = await seedUser();
        const logs: string[] = [];
        jest.spyOn(console, 'log').mockImplementation((line: unknown) => { logs.push(String(line)); });
        jest.spyOn(AuditLogService, 'log').mockRejectedValue(new Error('auditoria caida'));
        const c = await newCode(s);
        const res = await exchange(t.app, c.code, c.verifier);
        expect(res.status).toBe(200);
        expect(typeof res.body.access_token).toBe('string');
        expect((await grantOf(c.familyId))?.revokedAt).toBeNull();
        await expect(t.provider.verifyAccessToken(res.body.access_token)).resolves.toBeTruthy();
        expect(logs.some(l => l.includes('auditoria_no_guardada') && l.includes('DOT_CONNECTED'))).toBe(true);
    });

    it('sin replaceExisting y con otra familia activa → invalid_grant y el código queda consumido', async () => {
        const s = await seedUser();
        const first = await connect(t.app, s);
        const c = await newCode(s);
        const res = await exchange(t.app, c.code, c.verifier);
        expect(res.status).toBe(400);
        expect(res.body.error).toBe('invalid_grant');
        expect(await grantOf(c.familyId)).toBeNull();
        expect((await grantOf(first.familyId))?.revokedAt).toBeNull();
        const code = await prisma.oAuthAuthorizationCode.findUnique({ where: { codeHash: sha256Hex(c.code) } });
        expect(code?.usedAt).not.toBeNull();
    });

    it('código pendiente tras revocar toda la empresa → invalid_grant sin familia', async () => {
        const s = await seedUser();
        const c = await newCode(s);
        await revokeGrantsOfCompany(s.companyId, 'MANUAL', clock());
        const res = await exchange(t.app, c.code, c.verifier);
        expect(res.status).toBe(400);
        expect(res.body.error).toBe('invalid_grant');
        expect(await grantOf(c.familyId)).toBeNull();
    });

    it('flujo completo: consentimiento → código → token', async () => {
        const s = await seedUser();
        await createPreAuth({ userId: s.userId, companyId: s.companyId }, new Date(nowMs - SEC));
        const { verifier, challenge } = pkce();
        const page = await request(t.app).get('/authorize').query({
            response_type: 'code',
            client_id: CLIENT,
            redirect_uri: REDIRECT,
            code_challenge: challenge,
            code_challenge_method: 'S256',
            state: 'st1',
            resource: RESOURCE,
        });
        expect(page.status).toBe(200);
        const req = /name="req" value="([^"]+)"/.exec(page.text)?.[1] ?? '';
        const csrf = /name="csrf" value="([^"]+)"/.exec(page.text)?.[1] ?? '';
        const consent = await request(t.app).post('/authorize/consent').type('form')
            .set('Origin', 'https://dot.test')
            .send({ req, csrf, usuario: s.username, password: PW, codigo: '' });
        expect(consent.status).toBe(302);
        const code = new URL(consent.headers.location).searchParams.get('code') ?? '';
        const res = await exchange(t.app, code, verifier);
        expect(res.status).toBe(200);
        const info = await t.provider.verifyAccessToken(res.body.access_token);
        expect(info.clientId).toBe(CLIENT);
        expect((info.extra as { ctx: { userId: number } }).ctx.userId).toBe(s.userId);
    });
});

// ---------------------------------------------------------------- Refresh

describe('refresh', () => {
    it('refresh rota; reúso inmediato devuelve el mismo par', async () => {
        const s = await seedUser();
        const conn = await connect(t.app, s);
        const r1 = await refresh(t.app, conn.refresh);
        expect(r1.status).toBe(200);
        expect(r1.body.token_type).toBe('Bearer');
        expect(r1.body.scope).toBe('dot:read');
        expect(r1.body.refresh_token).not.toBe(conn.refresh);
        expect(r1.body.access_token).not.toBe(conn.access);
        advance(5 * SEC);
        const r2 = await refresh(t.app, conn.refresh);
        expect(r2.status).toBe(200);
        expect(r2.body.access_token).toBe(r1.body.access_token);
        expect(r2.body.refresh_token).toBe(r1.body.refresh_token);
        expect(r2.body.expires_in).toBe(3595);
        expect((await grantOf(conn.familyId))?.revokedAt).toBeNull();
        // La gracia se guarda cifrada, nunca en claro.
        const old = await findToken(sha256Hex(conn.refresh));
        expect(old?.graceEnc).toMatch(/^v1\./);
        expect(old?.graceEnc).not.toContain(r1.body.refresh_token);
        await expect(t.provider.verifyAccessToken(r1.body.access_token)).resolves.toBeDefined();
    });

    it('reúso de una petición que empezó antes que la que rotó (usedAt posterior a su now) → mismo par', async () => {
        const s = await seedUser();
        const conn = await connect(t.app, s);
        advance(50);
        const r1 = await refresh(t.app, conn.refresh);
        expect(r1.status).toBe(200);
        nowMs -= 50;
        const r2 = await refresh(t.app, conn.refresh);
        expect(r2.status).toBe(200);
        expect(r2.body.access_token).toBe(r1.body.access_token);
        expect(r2.body.refresh_token).toBe(r1.body.refresh_token);
        expect(r2.body.expires_in).toBe(3600);
        expect((await grantOf(conn.familyId))?.revokedAt).toBeNull();
    });

    it('reúso fuera de la gracia con resource o scope inválidos igual revoca con REUSO', async () => {
        const s = await seedUser();
        const conn = await connect(t.app, s);
        expect((await refresh(t.app, conn.refresh)).status).toBe(200);
        advance(61 * SEC);
        const res = await refresh(t.app, conn.refresh, { resource: 'https://otro.test/mcp', scope: 'dot:hr.decide' });
        expect(res.status).toBe(400);
        expect(res.body.error).toBe('invalid_grant');
        expect((await grantOf(conn.familyId))?.revokedReason).toBe('REUSO');
    });

    it('rotación ganada por otra petición entre la lectura y rotateRefresh → already_used, relectura y mismo par', async () => {
        const s = await seedUser();
        const conn = await connect(t.app, s);
        const deps = t.provider.consentDeps;
        const real = deps.buildAuthContext;
        let winner: Record<string, unknown> | null = null;
        // La petición B ya leyó el refresh sin usar; antes de que rote, A rota.
        deps.buildAuthContext = async (userId: number) => {
            deps.buildAuthContext = real;
            const a = await refresh(t.app, conn.refresh);
            expect(a.status).toBe(200);
            winner = a.body;
            return real(userId);
        };
        const b = await refresh(t.app, conn.refresh);
        expect(b.status).toBe(200);
        expect(winner).not.toBeNull();
        expect(b.body.access_token).toBe(winner!.access_token);
        expect(b.body.refresh_token).toBe(winner!.refresh_token);
        expect((await grantOf(conn.familyId))?.revokedAt).toBeNull();
        expect(await prisma.oAuthToken.count({ where: { familyId: conn.familyId } })).toBe(4);
        const logged = (console.log as jest.Mock).mock.calls.map(args => String(args[0])).join(' ');
        expect(logged).toContain('dot_refresh_gracia');
    });

    it('familia revocada entre la lectura y la rotación → invalid_grant sin consumir el refresh ni crear sucesores', async () => {
        const s = await seedUser();
        const conn = await connect(t.app, s);
        const deps = t.provider.consentDeps;
        const real = deps.buildAuthContext;
        deps.buildAuthContext = async (userId: number) => {
            deps.buildAuthContext = real;
            await prisma.oAuthGrant.update({
                where: { familyId: conn.familyId },
                data: { revokedAt: clock(), revokedReason: 'MANUAL' },
            });
            return real(userId);
        };
        const res = await refresh(t.app, conn.refresh);
        expect(res.status).toBe(400);
        expect(res.body.error).toBe('invalid_grant');
        expect((await grantOf(conn.familyId))?.revokedReason).toBe('MANUAL');
        expect((await findToken(sha256Hex(conn.refresh)))?.usedAt).toBeNull();
        expect(await prisma.oAuthToken.count({ where: { familyId: conn.familyId } })).toBe(2);
        expect(await auditsOf(s, 'DOT_REVOKED')).toHaveLength(0);
    });

    it('rotateRefresh sobre una familia revocada → revoked', async () => {
        const s = await seedUser();
        const conn = await connect(t.app, s);
        await revokeGrantsOfCompany(s.companyId, 'MANUAL', clock());
        const outcome = await rotateRefresh(sha256Hex(conn.refresh), clock(), { tokens: [], graceEnc: null });
        expect(outcome).toBe('revoked');
        expect((await findToken(sha256Hex(conn.refresh)))?.usedAt).toBeNull();
    });

    it('refresh en carrera con revocaciones de empresa y de usuario: sin deadlock ni 500 y estado consistente (30 vueltas)', async () => {
        // Directo al proveedor: por HTTP, 60 llamadas a /token chocan con el limitador del SDK (50 / 15 min).
        const client = await t.provider.clientsStore.getClient(CLIENT);
        if (!client) throw new Error('cliente no encontrado');
        const s = await seedUser();
        for (let i = 0; i < 30; i += 1) {
            const c = await newCode(s);
            const issued = await t.provider.exchangeAuthorizationCode(client, c.code, undefined, REDIRECT, new URL(RESOURCE));
            const refreshToken = issued.refresh_token ?? '';
            const revoke = i % 2 === 0
                ? revokeGrantsOfCompany(s.companyId, 'MANUAL', clock()).then(ids => ids.length)
                : prisma.$transaction(tx => revokeDotGrantsForUser(s.userId, 'CAMBIO_CONTRASENA', tx));
            const [outcome, revoked] = await Promise.all([
                t.provider.exchangeRefreshToken(client, refreshToken).then(
                    tokens => ({ ok: true as const, tokens }),
                    (error: unknown) => ({ ok: false as const, error }),
                ),
                revoke,
            ]);
            if (!outcome.ok) expect(outcome.error).toBeInstanceOf(InvalidGrantError);
            expect(revoked).toBe(1);
            const grant = await grantOf(c.familyId);
            expect(grant?.revokedAt).not.toBeNull();
            expect(grant?.revokedReason).toBe(i % 2 === 0 ? 'MANUAL' : 'SEGURIDAD');
            const tokens = await prisma.oAuthToken.count({ where: { familyId: c.familyId } });
            const used = (await findToken(sha256Hex(refreshToken)))?.usedAt ?? null;
            if (outcome.ok) {
                expect(used).not.toBeNull();
                expect(tokens).toBe(4);
                await expect(t.provider.verifyAccessToken(outcome.tokens.access_token)).rejects.toThrow();
            } else {
                expect(used).toBeNull();
                expect(tokens).toBe(2);
            }
        }
    });

    it('rotateRefresh en carrera con revocaciones de empresa y de usuario: sin deadlock (30 vueltas)', async () => {
        const client = await t.provider.clientsStore.getClient(CLIENT);
        if (!client) throw new Error('cliente no encontrado');
        const s = await seedUser();
        const resource = RESOURCE;
        for (let i = 0; i < 30; i += 1) {
            const c = await newCode(s);
            const issued = await t.provider.exchangeAuthorizationCode(client, c.code, undefined, REDIRECT, new URL(RESOURCE));
            const oldHash = sha256Hex(issued.refresh_token ?? '');
            const successor = {
                graceEnc: null,
                tokens: [
                    { tokenHash: sha256Hex(newOpaqueToken()), type: 'ACCESS' as const, scopes: ['dot:read'], resource, expiresAt: new Date(nowMs + 3600 * SEC) },
                    { tokenHash: sha256Hex(newOpaqueToken()), type: 'REFRESH' as const, scopes: ['dot:read'], resource, expiresAt: new Date(nowMs + 3600 * SEC) },
                ],
            };
            const revoke = i % 2 === 0
                ? revokeGrantsOfCompany(s.companyId, 'MANUAL', clock()).then(ids => ids.length)
                : prisma.$transaction(tx => revokeDotGrantsForUser(s.userId, 'CAMBIO_CONTRASENA', tx));
            const [outcome, revoked] = await Promise.all([rotateRefresh(oldHash, clock(), successor), revoke]);
            expect(['rotated', 'revoked']).toContain(outcome);
            expect(revoked).toBe(1);
            expect((await grantOf(c.familyId))?.revokedAt).not.toBeNull();
            const tokens = await prisma.oAuthToken.count({ where: { familyId: c.familyId } });
            expect(tokens).toBe(outcome === 'rotated' ? 4 : 2);
        }
    });

    it('refresh con scope= vacío conserva [dot:read]', async () => {
        const s = await seedUser();
        const conn = await connect(t.app, s);
        const res = await refresh(t.app, conn.refresh, { scope: '' });
        expect(res.status).toBe(200);
        expect(res.body.scope).toBe('dot:read');
        const info = await t.provider.verifyAccessToken(res.body.access_token);
        expect(info.scopes).toEqual(['dot:read']);
    });

    it('pedir dot:hr.decide → invalid_scope', async () => {
        const s = await seedUser();
        const conn = await connect(t.app, s);
        const res = await refresh(t.app, conn.refresh, { scope: 'dot:read dot:hr.decide' });
        expect(res.status).toBe(400);
        expect(res.body.error).toBe('invalid_scope');
        const old = await findToken(sha256Hex(conn.refresh));
        expect(old?.usedAt).toBeNull();
    });

    it('reúso pasada la gracia (61 s con DOT_REFRESH_GRACE_SECONDS=60) revoca la familia con REUSO', async () => {
        const { refreshGraceMs } = loadDotConfig({
            PUBLIC_BASE_URL: 'https://dot.test',
            DOT_CONNECTOR_ENC_KEY: Buffer.alloc(32, 7).toString('base64'),
            DOT_REFRESH_GRACE_SECONDS: '60',
        });
        expect(refreshGraceMs).toBe(60_000);
        const app = makeTestApp({ now: clock, cfg: { refreshGraceMs } });
        const s = await seedUser();
        const conn = await connect(app.app, s);
        const r1 = await refresh(app.app, conn.refresh);
        expect(r1.status).toBe(200);
        advance(61 * SEC);
        const r2 = await refresh(app.app, conn.refresh);
        expect(r2.status).toBe(400);
        expect(r2.body.error).toBe('invalid_grant');
        expect((await grantOf(conn.familyId))?.revokedReason).toBe('REUSO');
        await expect(app.provider.verifyAccessToken(r1.body.access_token)).rejects.toThrow();
        const next = await refresh(app.app, r1.body.refresh_token);
        expect(next.status).toBe(400);
    });

    it('la gracia es configurable: 10 s → reúso a los 11 s revoca', async () => {
        const app = makeTestApp({ now: clock, cfg: { refreshGraceMs: 10_000 } });
        const s = await seedUser();
        const conn = await connect(app.app, s);
        expect((await refresh(app.app, conn.refresh)).status).toBe(200);
        advance(11 * SEC);
        const res = await refresh(app.app, conn.refresh);
        expect(res.body.error).toBe('invalid_grant');
        expect((await grantOf(conn.familyId))?.revokedReason).toBe('REUSO');
    });

    it('reúso en gracia por otro cliente revoca', async () => {
        const s = await seedUser();
        const conn = await connect(t.app, s);
        expect((await refresh(t.app, conn.refresh)).status).toBe(200);
        const res = await refresh(t.app, conn.refresh, { client_id: OTHER_CLIENT });
        expect(res.status).toBe(400);
        expect(res.body.error).toBe('invalid_grant');
        expect((await grantOf(conn.familyId))?.revokedReason).toBe('REUSO');
    });

    it('refresh sin usar por otro cliente revoca', async () => {
        const s = await seedUser();
        const conn = await connect(t.app, s);
        const res = await refresh(t.app, conn.refresh, { client_id: OTHER_CLIENT });
        expect(res.body.error).toBe('invalid_grant');
        expect((await grantOf(conn.familyId))?.revokedReason).toBe('REUSO');
    });

    it('resource ajeno en refresh → invalid_grant', async () => {
        const s = await seedUser();
        const conn = await connect(t.app, s);
        const res = await refresh(t.app, conn.refresh, { resource: 'https://otro.test/mcp' });
        expect(res.status).toBe(400);
        expect(res.body.error).toBe('invalid_grant');
        expect((await findToken(sha256Hex(conn.refresh)))?.usedAt).toBeNull();
    });

    it('un access token no sirve como refresh', async () => {
        const s = await seedUser();
        const conn = await connect(t.app, s);
        const res = await refresh(t.app, conn.access);
        expect(res.body.error).toBe('invalid_grant');
    });

    it('grant revocado → invalid_grant', async () => {
        const s = await seedUser();
        const conn = await connect(t.app, s);
        await prisma.oAuthGrant.update({ where: { familyId: conn.familyId }, data: { revokedAt: new Date(), revokedReason: 'MANUAL' } });
        const res = await refresh(t.app, conn.refresh);
        expect(res.body.error).toBe('invalid_grant');
    });

    it('refresh tras cambio de contraseña → invalid_grant y grant SEGURIDAD', async () => {
        const s = await seedUser();
        const conn = await connect(t.app, s);
        await prisma.user.update({ where: { id: s.userId }, data: { password: await bcrypt.hash('Otra-Clave-456', 4) } });
        const res = await refresh(t.app, conn.refresh);
        expect(res.status).toBe(400);
        expect(res.body.error).toBe('invalid_grant');
        expect((await grantOf(conn.familyId))?.revokedReason).toBe('SEGURIDAD');
        const revoked = await auditsOf(s, 'DOT_REVOKED');
        expect(revoked).toHaveLength(1);
        expect(revoked[0].userId).toBe(s.userId);
        expect(revoked[0].details).toMatchObject({ via: 'dot', motivo: 'SEGURIDAD', familyId: conn.familyId });
    });

    it('graceEnc queda en NULL después de purgeExpired pasada la gracia', async () => {
        const s = await seedUser();
        const conn = await connect(t.app, s);
        expect((await refresh(t.app, conn.refresh)).status).toBe(200);
        const hash = sha256Hex(conn.refresh);
        await purgeExpired(new Date(nowMs + 30 * SEC), t.cfg.refreshGraceMs);
        expect((await findToken(hash))?.graceEnc).not.toBeNull();
        await purgeExpired(new Date(nowMs + 61 * SEC), t.cfg.refreshGraceMs);
        expect((await findToken(hash))?.graceEnc).toBeNull();
    });

    it('dos refresh simultáneos reciben el mismo par y la familia sigue viva', async () => {
        const s = await seedUser();
        const conn = await connect(t.app, s);
        const [a, b] = await Promise.all([refresh(t.app, conn.refresh), refresh(t.app, conn.refresh)]);
        expect(a.status).toBe(200);
        expect(b.status).toBe(200);
        expect(a.body.access_token).toBe(b.body.access_token);
        expect(a.body.refresh_token).toBe(b.body.refresh_token);
        expect((await grantOf(conn.familyId))?.revokedAt).toBeNull();
        const rows = await prisma.oAuthToken.findMany({ where: { familyId: conn.familyId } });
        expect(rows).toHaveLength(4);
    });
});

// ------------------------------------------------------- verifyAccessToken

describe('verifyAccessToken', () => {
    it('vencido o grant revocado → lanza', async () => {
        const s = await seedUser();
        const conn = await connect(t.app, s);
        advance(3601 * SEC);
        await expect(t.provider.verifyAccessToken(conn.access)).rejects.toThrow();
        nowMs -= 3601 * SEC;
        await expect(t.provider.verifyAccessToken(conn.access)).resolves.toBeDefined();
        await prisma.oAuthGrant.update({ where: { familyId: conn.familyId }, data: { revokedAt: new Date(), revokedReason: 'MANUAL' } });
        await expect(t.provider.verifyAccessToken(conn.access)).rejects.toThrow();
        await expect(t.provider.verifyAccessToken(conn.refresh)).rejects.toThrow();
        await expect(t.provider.verifyAccessToken('no-existe')).rejects.toThrow();
    });

    it('usuario INACTIVE → lanza y SEGURIDAD', async () => {
        const s = await seedUser();
        const conn = await connect(t.app, s);
        await prisma.user.update({ where: { id: s.userId }, data: { status: 'INACTIVE' } });
        await expect(t.provider.verifyAccessToken(conn.access)).rejects.toThrow('Token revocado');
        expect((await grantOf(conn.familyId))?.revokedReason).toBe('SEGURIDAD');
        expect(await auditsOf(s, 'DOT_REVOKED')).toHaveLength(1);
    });

    it('authStamp distinto → SEGURIDAD', async () => {
        const s = await seedUser();
        const conn = await connect(t.app, s);
        await prisma.oAuthGrant.update({ where: { familyId: conn.familyId }, data: { authStamp: 'f'.repeat(64) } });
        await expect(t.provider.verifyAccessToken(conn.access)).rejects.toThrow('Token revocado');
        expect((await grantOf(conn.familyId))?.revokedReason).toBe('SEGURIDAD');
    });

    it('ya no company-wide → SEGURIDAD', async () => {
        const s = await seedUser();
        const conn = await connect(t.app, s);
        const cajero = await prisma.role.create({ data: { name: 'CAJERO', companyId: s.companyId } });
        await prisma.user.update({ where: { id: s.userId }, data: { roleId: cajero.id } });
        await expect(t.provider.verifyAccessToken(conn.access)).rejects.toThrow('Token revocado');
        expect((await grantOf(conn.familyId))?.revokedReason).toBe('SEGURIDAD');
    });

    it('correcto → expiresAt numérico en segundos, resource.href === RESOURCE, extra.familyId', async () => {
        const s = await seedUser();
        const issuedAt = nowMs;
        const conn = await connect(t.app, s);
        const info = await t.provider.verifyAccessToken(conn.access);
        expect(info.token).toBe(conn.access);
        expect(info.clientId).toBe(CLIENT);
        expect(info.scopes).toEqual(['dot:read']);
        expect(info.expiresAt).toBe(Math.floor((issuedAt + 3600 * SEC) / 1000));
        expect(info.resource?.href).toBe(RESOURCE);
        const extra = info.extra as { familyId: string; clientId: string; scopes: string[]; familyScopes: string[]; ctx: { companyId: number } };
        expect(extra.familyId).toBe(conn.familyId);
        expect(extra.clientId).toBe(CLIENT);
        expect(extra.scopes).toEqual(['dot:read']);
        expect(extra.familyScopes).toEqual(['dot:read']);
        expect(extra.ctx.companyId).toBe(s.companyId);
        expect((await grantOf(conn.familyId))?.lastUsedAt?.getTime()).toBe(issuedAt);
    });
});

// ------------------------------------------------- dot:hr.decide en la familia

const DECIDE = ['dot:read', 'dot:hr.decide'];
const DAY_MS = 24 * 3600 * SEC;
const DECIDE_GRACE_MS = 10 * SEC;

describe('autoridad dot:hr.decide en la familia', () => {
    it('canje con decisión: scope concedido en la respuesta; familyExpiresAt = +30 d; sin decisión null', async () => {
        const s = await seedUser();
        const issuedAt = nowMs;
        const conn = await connect(t.app, s, { scopes: DECIDE });
        // Desviación consciente de RFC 6749 §3.3: el canje devuelve lo concedido.
        expect(conn.body.scope).toBe('dot:read dot:hr.decide');
        const grant = await grantOf(conn.familyId);
        expect(grant?.scopes).toEqual(DECIDE);
        expect(grant?.familyExpiresAt?.getTime()).toBe(issuedAt + 30 * DAY_MS);
        const refreshRow = await findToken(sha256Hex(conn.refresh));
        expect(refreshRow?.expiresAt.getTime()).toBe(issuedAt + 30 * DAY_MS);

        const s2 = await seedUser();
        const plain = await connect(t.app, s2);
        expect(plain.body.scope).toBe('dot:read');
        expect((await grantOf(plain.familyId))?.familyExpiresAt).toBeNull();
    });

    it("refresh con scope=dot:read en familia de decisión: token 'dot:read', grant.scopes intacto y familyScopes con decisión", async () => {
        const s = await seedUser();
        const conn = await connect(t.app, s, { scopes: DECIDE });
        const res = await refresh(t.app, conn.refresh, { scope: 'dot:read' });
        expect(res.status).toBe(200);
        expect(res.body.scope).toBe('dot:read');
        expect((await grantOf(conn.familyId))?.scopes).toEqual(DECIDE);
        const info = await t.provider.verifyAccessToken(res.body.access_token);
        expect(info.scopes).toEqual(['dot:read']);
        const extra = info.extra as { scopes: string[]; familyScopes: string[] };
        expect(extra.scopes).toEqual(['dot:read']);
        expect(extra.familyScopes).toEqual(DECIDE);
        // Un refresh sin scope tras la reducción no amplía el token.
        const next = await refresh(t.app, res.body.refresh_token);
        expect(next.body.scope).toBe('dot:read');
        expect(((await t.provider.verifyAccessToken(next.body.access_token)).extra as { familyScopes: string[] }).familyScopes).toEqual(DECIDE);
    });

    it('el refresh sucesor nunca vence después de familyExpiresAt', async () => {
        const s = await seedUser();
        const conn = await connect(t.app, s, { scopes: DECIDE });
        const grant = await grantOf(conn.familyId);
        advance(5 * DAY_MS);
        const res = await refresh(t.app, conn.refresh);
        expect(res.status).toBe(200);
        const successor = await findToken(sha256Hex(res.body.refresh_token));
        expect(successor?.expiresAt.getTime()).toBe(grant!.familyExpiresAt!.getTime());
    });

    it('refresh pasado familyExpiresAt → invalid_grant y grant VENCIDA con DOT_REVOKED VENCIDA_30_DIAS', async () => {
        const s = await seedUser();
        const conn = await connect(t.app, s, { scopes: DECIDE });
        advance(30 * DAY_MS + SEC);
        const res = await refresh(t.app, conn.refresh);
        expect(res.status).toBe(400);
        expect(res.body.error).toBe('invalid_grant');
        const grant = await grantOf(conn.familyId);
        expect(grant?.revokedReason).toBe('VENCIDA');
        const audits = await auditsOf(s, 'DOT_REVOKED');
        expect(audits).toHaveLength(1);
        expect(audits[0].details).toMatchObject({ detalle: 'VENCIDA_30_DIAS', motivo: 'VENCIDA', familyId: conn.familyId });
    });

    it('verifyAccessToken pasado familyExpiresAt (access aún vigente) → lanza y grant VENCIDA', async () => {
        const s = await seedUser();
        const conn = await connect(t.app, s, { scopes: DECIDE });
        await prisma.oAuthGrant.update({ where: { familyId: conn.familyId }, data: { familyExpiresAt: new Date(nowMs - 1) } });
        await expect(t.provider.verifyAccessToken(conn.access)).rejects.toThrow();
        expect((await grantOf(conn.familyId))?.revokedReason).toBe('VENCIDA');
        expect(await auditsOf(s, 'DOT_REVOKED')).toHaveLength(1);
        // Segunda verificación: ya revocada, sin otra auditoría.
        await expect(t.provider.verifyAccessToken(conn.access)).rejects.toThrow();
        expect(await auditsOf(s, 'DOT_REVOKED')).toHaveLength(1);
    });

    it('familyExpiresAt justo en now ya cuenta como vencida', async () => {
        const s = await seedUser();
        const conn = await connect(t.app, s, { scopes: DECIDE });
        await prisma.oAuthGrant.update({ where: { familyId: conn.familyId }, data: { familyExpiresAt: new Date(nowMs) } });
        await expect(t.provider.verifyAccessToken(conn.access)).rejects.toThrow();
        expect((await grantOf(conn.familyId))?.revokedReason).toBe('VENCIDA');
    });

    it('gracia de 10 s en familia de decisión aunque DOT_REFRESH_GRACE_SECONDS=60: a los 9 s mismo par; a los 11 s REUSO', async () => {
        const s = await seedUser();
        const conn = await connect(t.app, s, { scopes: DECIDE });
        const r1 = await refresh(t.app, conn.refresh);
        expect(r1.status).toBe(200);
        advance(9 * SEC);
        const replay = await refresh(t.app, conn.refresh);
        expect(replay.status).toBe(200);
        expect(replay.body.refresh_token).toBe(r1.body.refresh_token);
        expect(replay.body.access_token).toBe(r1.body.access_token);

        const s2 = await seedUser();
        const c2 = await connect(t.app, s2, { scopes: DECIDE });
        expect((await refresh(t.app, c2.refresh)).status).toBe(200);
        advance(DECIDE_GRACE_MS + SEC);
        const late = await refresh(t.app, c2.refresh);
        expect(late.status).toBe(400);
        expect(late.body.error).toBe('invalid_grant');
        expect((await grantOf(c2.familyId))?.revokedReason).toBe('REUSO');
    });

    it('la gracia nunca crece: con DOT_REFRESH_GRACE_SECONDS=5 una familia de decisión conserva 5 s', async () => {
        const app = makeTestApp({ now: clock, cfg: { refreshGraceMs: 5_000 } });
        const s = await seedUser();
        const conn = await connect(app.app, s, { scopes: DECIDE });
        expect((await refresh(app.app, conn.refresh)).status).toBe(200);
        advance(7 * SEC);
        expect((await refresh(app.app, conn.refresh)).status).toBe(400);
        expect((await grantOf(conn.familyId))?.revokedReason).toBe('REUSO');
    });

    it('canje con replaceExisting=false y otra familia vencida: la vencida queda VENCIDA y el canje procede', async () => {
        const s = await seedUser();
        const old = await connect(t.app, s, { scopes: DECIDE });
        advance(30 * DAY_MS + SEC);
        // Vencida pero aún sin revocar: no cuenta como conexión activa.
        expect(await findActiveGrantOfCompany(s.companyId, clock())).toBeNull();
        expect((await grantOf(old.familyId))?.revokedAt).toBeNull();
        const next = await newCode(s, { replaceExisting: false });
        const res = await exchange(t.app, next.code, next.verifier);
        expect(res.status).toBe(200);
        expect((await grantOf(old.familyId))?.revokedReason).toBe('VENCIDA');
        expect((await grantOf(next.familyId))?.revokedAt).toBeNull();
        expect((await findActiveGrantOfCompany(s.companyId, clock()))?.familyId).toBe(next.familyId);
        // La auditoría de la vencida queda a nombre de su dueño.
        const audits = await auditsOf(s, 'DOT_REVOKED');
        expect(audits.map(a => (a.details as { familyId?: string }).familyId)).toContain(old.familyId);
    });

    it('canje con otra familia vigente de decisión y sin reemplazo → sigue siendo conflicto', async () => {
        const s = await seedUser();
        const old = await connect(t.app, s, { scopes: DECIDE });
        advance(DAY_MS);
        const next = await newCode(s, { replaceExisting: false });
        const res = await exchange(t.app, next.code, next.verifier);
        expect(res.status).toBe(400);
        expect((await grantOf(old.familyId))?.revokedAt).toBeNull();
    });
});

// ---------------------------------------------------------------- Revocar

describe('revokeToken', () => {
    it('revokeToken de otro cliente no revoca; del mismo revoca (MANUAL)', async () => {
        const s = await seedUser();
        const conn = await connect(t.app, s);
        const foreign = await request(t.app).post('/revoke').type('form').send({ client_id: OTHER_CLIENT, token: conn.refresh });
        expect(foreign.status).toBe(200);
        expect((await grantOf(conn.familyId))?.revokedAt).toBeNull();
        const own = await request(t.app).post('/revoke').type('form').send({ client_id: CLIENT, token: conn.access });
        expect(own.status).toBe(200);
        expect((await grantOf(conn.familyId))?.revokedReason).toBe('MANUAL');
        await expect(t.provider.verifyAccessToken(conn.access)).rejects.toThrow();
        expect((await refresh(t.app, conn.refresh)).body.error).toBe('invalid_grant');
    });

    it('token desconocido → éxito', async () => {
        const res = await request(t.app).post('/revoke').type('form').send({ client_id: CLIENT, token: 'no-existe' });
        expect(res.status).toBe(200);
    });
});

// ----------------------------------------------------------------- Logs

describe('logs', () => {
    it('ningún log contiene códigos, verifiers ni tokens', async () => {
        const s = await seedUser();
        const c = await newCode(s);
        const ex = await exchange(t.app, c.code, c.verifier);
        const r1 = await refresh(t.app, ex.body.refresh_token);
        await refresh(t.app, ex.body.refresh_token);
        await exchange(t.app, c.code, c.verifier);
        const secrets = [c.code, c.verifier, ex.body.access_token, ex.body.refresh_token, r1.body.access_token, r1.body.refresh_token];
        const logged = (console.log as jest.Mock).mock.calls.map(args => args.map(String).join(' ')).join('\n');
        expect(logged.length).toBeGreaterThan(0);
        for (const secret of secrets) expect(logged).not.toContain(secret);
    });
});
