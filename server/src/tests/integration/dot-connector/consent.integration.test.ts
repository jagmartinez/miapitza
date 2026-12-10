import { afterAll, beforeAll, beforeEach, describe, expect, it, jest } from '@jest/globals';
import { randomUUID } from 'node:crypto';
import bcrypt from 'bcryptjs';
import request from 'supertest';
import type { Express } from 'express';
import prisma from '../../../utils/prisma';
import { sha256Hex } from '../../../dot-connector/crypto';
import { esc } from '../../../dot-connector/pages';
import { createPreAuth, upsertClient } from '../../../dot-connector/repo';
import { LOOPBACK, REDIRECT, makeTestApp, type TestApp } from './test-app';

const RUN = `${Date.now()}_${process.pid}`;
const CLIENT = `dot-consent-${RUN}`;
const RESOURCE = 'https://dot.test/mcp';
const ORIGIN = 'https://dot.test';
const CHALLENGE = 'E9Melhoa2OwvFrEMTJguCHaoeK1t8URWbuGJSstw-cM';
const PW = 'Clave-Correcta-123';
const GENERIC = 'Usuario o contraseña incorrectos';
const MIN = 60_000;

let pwHash = '';
let seq = 0;
const companies: number[] = [];

interface Seeded { userId: number; companyId: number; username: string }

async function seedUser(opts: {
    role?: string;
    status?: 'ACTIVE' | 'INACTIVE';
    companyActive?: boolean;
    recoveryCode?: string;
    /** Concede `hr.workforce.approve` al rol (necesario para marcar «Proponer decisiones»). */
    approve?: boolean;
} = {}): Promise<Seeded> {
    seq += 1;
    const tag = `${RUN}_${seq}`;
    const company = await prisma.company.create({
        data: { name: `DOT_CONSENT_${tag}`, active: opts.companyActive ?? true },
    });
    companies.push(company.id);
    if (opts.approve) {
        await prisma.permission.upsert({
            where: { name: 'hr.workforce.approve' }, update: {}, create: { name: 'hr.workforce.approve', description: 'hr.workforce.approve' },
        });
    }
    const role = await prisma.role.create({
        data: {
            name: opts.role ?? 'ADMIN',
            companyId: company.id,
            ...(opts.approve ? { permissions: { connect: [{ name: 'hr.workforce.approve' }] } } : {}),
        },
    });
    const username = `dot_consent_${tag}`;
    const user = await prisma.user.create({
        data: {
            name: `Dot ${tag}`,
            email: `${username}@example.test`,
            username,
            password: pwHash,
            roleId: role.id,
            companyId: company.id,
            status: opts.status ?? 'ACTIVE',
            mustChangePassword: false,
            passwordChangedAt: new Date(),
            ...(opts.recoveryCode
                ? {
                    twoFactorEnabled: true,
                    twoFactorRecoveryCodes: [await bcrypt.hash(opts.recoveryCode, 4)],
                }
                : {}),
        },
    });
    return { userId: user.id, companyId: company.id, username };
}

async function start(app: Express, over: Record<string, string | undefined> = {}) {
    const query: Record<string, string> = {};
    const all: Record<string, string | undefined> = {
        response_type: 'code',
        client_id: CLIENT,
        redirect_uri: REDIRECT,
        code_challenge: CHALLENGE,
        code_challenge_method: 'S256',
        state: 'st1',
        resource: RESOURCE,
        ...over,
    };
    for (const [k, v] of Object.entries(all)) if (v !== undefined) query[k] = v;
    return request(app).get('/authorize').query(query);
}

function formOf(text: string): { req: string; csrf: string } {
    const req = /name="req" value="([^"]+)"/.exec(text)?.[1];
    const csrf = /name="csrf" value="([^"]+)"/.exec(text)?.[1];
    if (!req || !csrf) throw new Error('la página no trae el formulario');
    return { req, csrf };
}

async function begin(app: Express) {
    const res = await start(app);
    expect(res.status).toBe(200);
    return formOf(res.text);
}

function post(app: Express, fields: Record<string, string> | string, headers: Record<string, string> = { Origin: ORIGIN }) {
    let r = request(app).post('/authorize/consent').type('form');
    for (const [k, v] of Object.entries(headers)) r = r.set(k, v);
    return r.send(fields);
}

const findRequest = (req: string) => prisma.oAuthAuthorizationRequest.findUnique({ where: { idHash: sha256Hex(req) } });
const preAuth = (s: Seeded, at = new Date(Date.now() - 1000)) => createPreAuth({ userId: s.userId, companyId: s.companyId }, at);
const creds = (s: Seeded, extra: Record<string, string> = {}) => ({ usuario: s.username, password: PW, codigo: '', ...extra });

let t: TestApp;

beforeAll(async () => {
    pwHash = await bcrypt.hash(PW, 4);
    await upsertClient(
        { clientId: CLIENT, kind: 'DCR', redirectUris: [REDIRECT, LOOPBACK], clientName: '<b>Nombre Malicioso</b>' },
        new Date(),
    );
});

beforeEach(() => {
    jest.spyOn(console, 'log').mockImplementation(() => undefined);
    t = makeTestApp();
});

afterAll(async () => {
    if (companies.length > 0) {
        await prisma.oAuthAuthorizationCode.deleteMany({ where: { companyId: { in: companies } } });
        await prisma.oAuthGrant.deleteMany({ where: { companyId: { in: companies } } });
        await prisma.oAuthPreAuthorization.deleteMany({ where: { companyId: { in: companies } } });
        await prisma.loginAttempt.deleteMany({ where: { user: { companyId: { in: companies } } } });
        await prisma.auditLog.deleteMany({ where: { user: { companyId: { in: companies } } } });
        await prisma.user.deleteMany({ where: { companyId: { in: companies } } });
        await prisma.role.deleteMany({ where: { companyId: { in: companies } } });
        await prisma.company.deleteMany({ where: { id: { in: companies } } });
    }
    await prisma.oAuthAuthorizationRequest.deleteMany({ where: { clientId: CLIENT } });
    await prisma.oAuthClient.deleteMany({ where: { clientId: CLIENT } });
});

describe('GET /authorize (startAuthorization)', () => {
    it('code_challenge_method=plain no muestra consentimiento', async () => {
        const res = await start(t.app, { code_challenge_method: 'plain' });
        expect(res.text ?? '').not.toContain('<form');
        expect(res.status).not.toBe(200);
    });

    it('redirect_uri no registrada → 400 sin Location', async () => {
        const res = await start(t.app, { redirect_uri: 'https://chatgpt.com/otro/cb' });
        expect(res.status).toBe(400);
        expect(res.headers.location).toBeUndefined();
    });

    it('redirect loopback con otro puerto (allowlist :6274, pedida :9999) → página 400', async () => {
        const otherPort = 'http://localhost:9999/cb';
        const res = await start(t.app, { redirect_uri: otherPort });
        expect(res.status).toBe(400);
        expect(res.headers.location).toBeUndefined();
        expect(res.headers['content-type']).toContain('text/html');
        expect(res.text).not.toContain('<form');
        const rejection = await prisma.dotRejectedAttempt.findFirst({ where: { kind: 'REDIRECT_URI', value: otherPort } });
        expect(rejection).not.toBeNull();
    });

    it('loopback con otro puerto y otro parámetro inválido → página 400, nunca redirección', async () => {
        const otherPort = 'http://localhost:9999/cb';
        const res = await start(t.app, { redirect_uri: otherPort, code_challenge_method: 'plain' });
        expect(res.status).toBe(400);
        expect(res.headers.location).toBeUndefined();
        expect(res.headers['content-type']).toContain('text/html');
        expect(res.headers['content-security-policy']).toContain("frame-ancestors 'none'");
    });

    it('POST /authorize con redirect_uri fuera de la allowlist → página 400 sin Location', async () => {
        const res = await request(t.app).post('/authorize').type('form').send({
            response_type: 'code', client_id: CLIENT, redirect_uri: 'http://localhost:9999/cb',
            code_challenge: CHALLENGE, code_challenge_method: 'plain', state: 'st1',
        });
        expect(res.status).toBe(400);
        expect(res.headers.location).toBeUndefined();
    });

    it('limitador de /authorize: N+1 redirect_uri basura distintas → 429 y a lo más N rechazos guardados', async () => {
        const limited = makeTestApp({ router: { authorizeRateLimit: { windowMs: 15 * MIN, limit: 3 } } });
        const junk = [0, 1, 2, 3].map(i => `https://junk-${RUN}-${i}.example/cb`);
        const statuses: number[] = [];
        for (const uri of junk) statuses.push((await start(limited.app, { redirect_uri: uri })).status);
        expect(statuses).toEqual([400, 400, 400, 429]);
        const rows = await prisma.dotRejectedAttempt.count({ where: { kind: 'REDIRECT_URI', value: { in: junk } } });
        expect(rows).toBe(3);
        const consent = await post(limited.app, { req: 'a', csrf: 'b' });
        expect(consent.status).toBe(429);
    });

    it('redirect_uri duplicada en la query (arreglo) → página 400 sin redirección', async () => {
        const res = await request(t.app).get(
            `/authorize?response_type=code&client_id=${CLIENT}&redirect_uri=${encodeURIComponent(REDIRECT)}`
            + `&redirect_uri=${encodeURIComponent('http://localhost:9999/cb')}&code_challenge=${CHALLENGE}`
            + '&code_challenge_method=plain&state=st1',
        );
        expect(res.status).toBe(400);
        expect(res.headers.location).toBeUndefined();
        expect(res.headers['content-type']).toContain('text/html');
        expect(res.text).not.toContain('<form');
    });

    it('POST /authorize válido sigue mostrando el consentimiento', async () => {
        const res = await request(t.app).post('/authorize').type('form').send({
            response_type: 'code', client_id: CLIENT, redirect_uri: REDIRECT,
            code_challenge: CHALLENGE, code_challenge_method: 'S256', state: 'st1', resource: RESOURCE,
        });
        expect(res.status).toBe(200);
        expect((await findRequest(formOf(res.text).req))?.state).toBe('st1');
    });

    it("scope= vacío → solicitud con ['dot:read']", async () => {
        const res = await start(t.app, { scope: '' });
        expect(res.status).toBe(200);
        const row = await findRequest(formOf(res.text).req);
        expect(row?.scopes).toEqual(['dot:read']);
        expect(row?.resource).toBe(RESOURCE);
        expect(row?.state).toBe('st1');
        expect(row?.expiresAt.getTime()! - row?.createdAt.getTime()!).toBe(10 * MIN);
    });

    it('sin resource usa cfg.resourceUrl', async () => {
        const res = await start(t.app, { resource: undefined });
        expect(res.status).toBe(200);
        expect((await findRequest(formOf(res.text).req))?.resource).toBe(RESOURCE);
    });

    it('resource ajeno → página 400 sin formulario', async () => {
        const res = await start(t.app, { resource: 'https://evil.example/mcp' });
        expect(res.status).toBe(400);
        expect(res.headers.location).toBeUndefined();
        expect(res.text).not.toContain('<form');
    });

    it('code_challenge con formato inválido → página 400', async () => {
        const res = await start(t.app, { code_challenge: 'x'.repeat(200) });
        expect(res.status).toBe(400);
        expect(res.headers.location).toBeUndefined();
        expect(res.text).not.toContain('<form');
    });

    it('CSP con form-action del callback y frame-ancestors none; demás headers', async () => {
        const res = await start(t.app);
        expect(res.status).toBe(200);
        expect(res.headers['content-security-policy']).toBe(
            "default-src 'none'; style-src 'unsafe-inline'; form-action 'self' https://chatgpt.com http://localhost:6274; frame-ancestors 'none'; base-uri 'none'",
        );
        expect(res.headers['x-frame-options']).toBe('DENY');
        expect(res.headers['cache-control']).toBe('no-store');
        expect(res.headers['referrer-policy']).toBe('same-origin');
    });

    it('la página trae nombre fijo, textos y campos; nunca client_name', async () => {
        const res = await start(t.app);
        expect(res.text).toContain('ChatGPT (chatgpt.com)');
        expect(res.text).toContain('Leer informes y pendientes');
        expect(res.text).toContain('Si no iniciaste esto tú desde ChatGPT, pulsa Cancelar');
        expect(res.text).not.toContain('cierra esta ventana');
        expect(res.text).toContain('action="/authorize/cancel"');
        expect(res.text).toContain('Código de verificación (si tienes 2FA)');
        for (const name of ['usuario', 'password', 'codigo', 'req', 'csrf']) {
            expect(res.text).toContain(`name="${name}"`);
        }
        expect(res.text).not.toContain('Nombre Malicioso');
        expect(res.text).not.toContain(CLIENT);
    });
});

describe('metadatos', () => {
    it('sin CIMD cuando la allowlist CIMD está vacía; con CIMD cuando no', async () => {
        const off = await request(t.app).get('/.well-known/oauth-authorization-server');
        expect(off.status).toBe(200);
        expect(off.body.client_id_metadata_document_supported).toBeUndefined();
        expect(off.body.token_endpoint_auth_methods_supported).toEqual(['none']);
        expect(off.body.revocation_endpoint_auth_methods_supported).toEqual(['none']);
        expect(off.body.scopes_supported).toEqual(['dot:read', 'dot:hr.decide']);
        expect(off.body.code_challenge_methods_supported).toEqual(['S256']);

        const on = await request(makeTestApp({ cfg: { cimdHostAllowlist: ['chatgpt.com'] } }).app)
            .get('/.well-known/oauth-authorization-server');
        expect(on.body.client_id_metadata_document_supported).toBe(true);
    });
});

describe('POST /authorize/consent: cuerpo, origen y csrf', () => {
    it('sin Origin ni Referer → 403', async () => {
        const s = await seedUser();
        const f = await begin(t.app);
        const res = await post(t.app, { ...f, ...creds(s) }, {});
        expect(res.status).toBe(403);
    });

    it('Origin ajeno → 403', async () => {
        const s = await seedUser();
        const f = await begin(t.app);
        const res = await post(t.app, { ...f, ...creds(s) }, { Origin: 'https://evil.example' });
        expect(res.status).toBe(403);
    });

    it('Referer ajeno (sin Origin) → 403', async () => {
        const s = await seedUser();
        const f = await begin(t.app);
        const res = await post(t.app, { ...f, ...creds(s) }, { Referer: 'https://dot.test.evil.example/authorize' });
        expect(res.status).toBe(403);
    });

    it('csrf incorrecto → 403', async () => {
        const s = await seedUser();
        const f = await begin(t.app);
        const res = await post(t.app, { ...f, csrf: 'x'.repeat(43), ...creds(s) });
        expect(res.status).toBe(403);
        expect((await findRequest(f.req))?.usedAt).toBeNull();
    });

    it('redirect_uri en el cuerpo → 400', async () => {
        const s = await seedUser();
        const f = await begin(t.app);
        const res = await post(t.app, { ...f, ...creds(s), redirect_uri: 'https://evil.example/cb' });
        expect(res.status).toBe(400);
    });

    it('usuario[]=a (no string) → 400', async () => {
        const f = await begin(t.app);
        const res = await post(t.app, `req=${f.req}&csrf=${f.csrf}&usuario[]=a&password=x&codigo=`);
        expect(res.status).toBe(400);
    });

    it('reemplazar distinto de 1 → 400', async () => {
        const s = await seedUser();
        const f = await begin(t.app);
        const res = await post(t.app, { ...f, ...creds(s, { reemplazar: 'si' }) });
        expect(res.status).toBe(400);
    });

    it('solicitud inexistente → 400', async () => {
        const s = await seedUser();
        const res = await post(t.app, { req: 'a'.repeat(43), csrf: 'b'.repeat(43), ...creds(s) });
        expect(res.status).toBe(400);
    });

    it('limitador: 20 cada 15 min por IP', async () => {
        let last = 0;
        for (let i = 0; i < 21; i += 1) last = (await post(t.app, { req: 'a', csrf: 'b' }, {})).status;
        expect(last).toBe(429);
    });
});

describe('POST /authorize/consent: credenciales', () => {
    it('contraseña incorrecta → recordFailure(userId, ip) y 401 genérico', async () => {
        const s = await seedUser();
        const failure = jest.spyOn(t.deps.loginAttempts, 'recordFailure');
        const f = await begin(t.app);
        const res = await post(t.app, { ...f, ...creds(s, { password: 'mala' }) });
        expect(res.status).toBe(401);
        expect(res.text).toContain(GENERIC);
        expect(failure).toHaveBeenCalledWith(s.userId, expect.stringContaining('127.0.0.1'));
        expect(res.text).not.toContain('mala');
        expect((await findRequest(f.req))?.attempts).toBe(1);
    });

    it('usuario inexistente → mismo status y texto', async () => {
        const f = await begin(t.app);
        const res = await post(t.app, { ...f, usuario: `nadie_${RUN}`, password: PW, codigo: '' });
        expect(res.status).toBe(401);
        expect(res.text).toContain(GENERIC);
        expect((await findRequest(f.req))?.attempts).toBe(1);
    });

    it('bloqueado → genérico y bcrypt.compare llamado una vez', async () => {
        const s = await seedUser();
        await prisma.loginAttempt.create({
            data: { userId: s.userId, ipKey: '*', failedCount: 50, lockedUntil: new Date(Date.now() + 15 * MIN) },
        });
        const compare = jest.spyOn(bcrypt, 'compare');
        const f = await begin(t.app);
        const res = await post(t.app, { ...f, ...creds(s) });
        expect(res.status).toBe(401);
        expect(res.text).toContain(GENERIC);
        expect(compare).toHaveBeenCalledTimes(1);
        expect((await findRequest(f.req))?.attempts).toBe(1);
    });

    it('usuario INACTIVE con contraseña correcta → mismo 401 genérico, recordFailure y sin recordSuccess', async () => {
        const s = await seedUser({ status: 'INACTIVE' });
        await preAuth(s);
        const failure = jest.spyOn(t.deps.loginAttempts, 'recordFailure');
        const success = jest.spyOn(t.deps.loginAttempts, 'recordSuccess');
        const f = await begin(t.app);
        const res = await post(t.app, { ...f, ...creds(s) });
        expect(res.status).toBe(401);
        expect(res.text).toContain(GENERIC);
        expect(failure).toHaveBeenCalledWith(s.userId, expect.any(String));
        expect(success).not.toHaveBeenCalled();
        expect((await findRequest(f.req))?.attempts).toBe(1);
    });

    it('empresa inactiva con contraseña correcta → genérico', async () => {
        const s = await seedUser({ companyActive: false });
        await preAuth(s);
        const f = await begin(t.app);
        const res = await post(t.app, { ...f, ...creds(s) });
        expect(res.status).toBe(401);
        expect(res.text).toContain(GENERIC);
        expect((await findRequest(f.req))?.attempts).toBe(1);
    });

    it('2FA sin código pide el código', async () => {
        const s = await seedUser({ recoveryCode: 'abcd-efgh-ijkl' });
        await preAuth(s);
        const f = await begin(t.app);
        const res = await post(t.app, { ...f, ...creds(s) });
        expect(res.status).toBe(200);
        expect(res.text).toContain('Escribe tu código de verificación');
        expect(res.text).not.toContain(PW);
        expect((await findRequest(f.req))?.usedAt).toBeNull();
    });

    it('2FA inválido → recordFailure', async () => {
        const s = await seedUser({ recoveryCode: 'abcd-efgh-ijkl' });
        await preAuth(s);
        const failure = jest.spyOn(t.deps.loginAttempts, 'recordFailure');
        const f = await begin(t.app);
        const res = await post(t.app, { ...f, ...creds(s, { codigo: '123456' }) });
        expect(res.status).toBe(401);
        expect(res.text).toContain('Código inválido');
        expect(failure).toHaveBeenCalledWith(s.userId, expect.any(String));
        expect((await findRequest(f.req))?.attempts).toBe(1);
    });

    it('2FA con código de recuperación válido → 302', async () => {
        const s = await seedUser({ recoveryCode: 'abcd-efgh-ijkl' });
        await preAuth(s);
        const f = await begin(t.app);
        const res = await post(t.app, { ...f, ...creds(s, { codigo: 'abcd-efgh-ijkl' }) });
        expect(res.status).toBe(302);
        expect(res.headers.location).toMatch(/^https:\/\/chatgpt\.com\/connector\/oauth\/cb\?/);
    });

    it('5 intentos fallidos consumen la solicitud', async () => {
        const s = await seedUser();
        await preAuth(s);
        const f = await begin(t.app);
        for (let i = 0; i < 5; i += 1) {
            const bad = await post(t.app, { ...f, usuario: `nadie_${RUN}`, password: 'mala', codigo: '' });
            expect(bad.status).toBe(401);
        }
        const res = await post(t.app, { ...f, ...creds(s) });
        expect(res.text).toContain('Demasiados intentos');
        expect(res.headers.location).toBeUndefined();
        expect((await findRequest(f.req))?.usedAt).not.toBeNull();
    });
});

describe('POST /authorize/consent: elegibilidad y pre-autorización', () => {
    it('CAJERO → 403 con mensaje de alcance y la solicitud queda consumida', async () => {
        const s = await seedUser({ role: 'CAJERO' });
        await preAuth(s);
        const success = jest.spyOn(t.deps.loginAttempts, 'recordSuccess');
        const f = await begin(t.app);
        const res = await post(t.app, { ...f, ...creds(s) });
        expect(res.status).toBe(403);
        expect(res.text).toContain('Solo un administrador con alcance de toda la empresa puede conectar dot.');
        expect((await findRequest(f.req))?.usedAt).not.toBeNull();
        expect(success).not.toHaveBeenCalled();
    });

    it('sin pre-autorización → no emite, la solicitud queda consumida y la página enlaza a la web', async () => {
        const s = await seedUser();
        const f = await begin(t.app);
        const res = await post(t.app, { ...f, ...creds(s) });
        expect(res.status).toBe(403);
        expect(res.headers.location).toBeUndefined();
        expect(res.text).toContain('Este enlace no se inició desde MiaPitza');
        expect(res.text).toContain('href="https://app.dot.test/configuracion/asistente-ia"');
        expect((await findRequest(f.req))?.usedAt).not.toBeNull();
        expect(await prisma.oAuthAuthorizationCode.count({ where: { companyId: s.companyId } })).toBe(0);
    });

    it('pre-autorización creada después de la solicitud → no emite', async () => {
        const s = await seedUser();
        const f = await begin(t.app);
        await preAuth(s, new Date(Date.now() + 1000));
        const res = await post(t.app, { ...f, ...creds(s) });
        expect(res.status).toBe(403);
        expect(await prisma.oAuthAuthorizationCode.count({ where: { companyId: s.companyId } })).toBe(0);
    });

    it('pre-autorización de otro usuario → no emite', async () => {
        const s = await seedUser();
        const other = await seedUser();
        await preAuth(other);
        const f = await begin(t.app);
        const res = await post(t.app, { ...f, ...creds(s) });
        expect(res.status).toBe(403);
        expect(await prisma.oAuthAuthorizationCode.count({ where: { companyId: s.companyId } })).toBe(0);
    });

    it('pre-autorización de 31 min → no emite', async () => {
        const s = await seedUser();
        await preAuth(s, new Date(Date.now() - 31 * MIN));
        const f = await begin(t.app);
        const res = await post(t.app, { ...f, ...creds(s) });
        expect(res.status).toBe(403);
        expect(await prisma.oAuthAuthorizationCode.count({ where: { companyId: s.companyId } })).toBe(0);
    });

    it('pre-autorización sirve sin sesión web', async () => {
        const s = await seedUser();
        await preAuth(s);
        expect(await prisma.userSession.count({ where: { userId: s.userId } })).toBe(0);
        const f = await begin(t.app);
        const res = await post(t.app, { ...f, ...creds(s) });
        expect(res.status).toBe(302);
    });

    it('conexión activa sin reemplazar → casilla sin código; con reemplazar=1 → 302 y replaceExisting', async () => {
        const s = await seedUser();
        await preAuth(s);
        await prisma.oAuthGrant.create({
            data: {
                familyId: randomUUID(),
                clientId: CLIENT,
                userId: s.userId,
                companyId: s.companyId,
                scopes: ['dot:read'],
                resource: RESOURCE,
                authStamp: 'a'.repeat(64),
                createdAt: new Date('2026-12-01T18:00:00.000Z'),
            },
        });
        const f = await begin(t.app);
        const first = await post(t.app, { ...f, ...creds(s) });
        expect(first.status).toBe(200);
        expect(first.text).toContain('Desconectar el asistente actual (conectado el');
        expect(first.text).toContain('name="reemplazar"');
        expect(first.text).not.toContain(PW);
        expect(await prisma.oAuthAuthorizationCode.count({ where: { companyId: s.companyId } })).toBe(0);
        expect((await findRequest(f.req))?.usedAt).toBeNull();
        expect(await prisma.oAuthPreAuthorization.count({ where: { userId: s.userId, usedAt: null } })).toBe(1);

        const second = await post(t.app, { ...f, ...creds(s, { reemplazar: '1' }) });
        expect(second.status).toBe(302);
        const code = new URL(second.headers.location).searchParams.get('code')!;
        const row = await prisma.oAuthAuthorizationCode.findUnique({ where: { codeHash: sha256Hex(code) } });
        expect(row?.replaceExisting).toBe(true);
    });
});

describe('POST /authorize/consent: flujo correcto', () => {
    it('dos envíos simultáneos válidos → un solo 302, un solo código y una sola pre-autorización usada', async () => {
        const s = await seedUser();
        await preAuth(s, new Date(Date.now() - 2000));
        await preAuth(s, new Date(Date.now() - 1000));
        const f = await begin(t.app);
        const results = await Promise.all([post(t.app, { ...f, ...creds(s) }), post(t.app, { ...f, ...creds(s) })]);
        const statuses = results.map(r => r.status).sort();
        expect(statuses.filter(x => x === 302)).toHaveLength(1);
        expect(statuses.filter(x => x !== 302)).toHaveLength(1);
        expect(await prisma.oAuthAuthorizationCode.count({ where: { companyId: s.companyId } })).toBe(1);
        expect(await prisma.oAuthPreAuthorization.count({ where: { userId: s.userId, usedAt: { not: null } } })).toBe(1);
    });

    it('Location con code y state; repetir da 400; el código guarda todo', async () => {
        const s = await seedUser();
        await preAuth(s);
        const success = jest.spyOn(t.deps.loginAttempts, 'recordSuccess');
        const f = await begin(t.app);
        const res = await post(t.app, { ...f, ...creds(s) }, { Referer: `${ORIGIN}/authorize?x=1` });
        expect(res.status).toBe(302);
        const location = new URL(res.headers.location);
        expect(`${location.origin}${location.pathname}`).toBe(REDIRECT);
        expect(location.searchParams.get('state')).toBe('st1');
        const code = location.searchParams.get('code')!;
        expect(code).toMatch(/^[A-Za-z0-9_-]{43}$/);
        expect(success).toHaveBeenCalledWith(s.userId, expect.any(String));

        const again = await post(t.app, { ...f, ...creds(s) });
        expect(again.status).toBe(400);

        const row = await prisma.oAuthAuthorizationCode.findUnique({ where: { codeHash: sha256Hex(code) } });
        expect(row).toMatchObject({
            clientId: CLIENT,
            redirectUri: REDIRECT,
            resource: RESOURCE,
            codeChallenge: CHALLENGE,
            userId: s.userId,
            companyId: s.companyId,
            scopes: ['dot:read'],
            replaceExisting: false,
        });
        expect(row!.familyId).toMatch(/^[0-9a-f-]{36}$/);
        expect(row!.expiresAt.getTime() - row!.createdAt.getTime()).toBe(60_000);
        const req = await findRequest(f.req);
        expect(req?.usedAt).not.toBeNull();
        expect(req?.preAuthId).not.toBeNull();
    });
});

const DECIDIR_TEXTO = 'Proponer decisiones de horas extra y permisos (tú las confirmas en MiaPitza con tu código de verificación)';
const AVISO_SIN_2FA = 'Activa la verificación en dos pasos para proponer decisiones';
const AVISO_SIN_PERMISO = 'Tu usuario no puede aprobar solicitudes de RH; desmarca «Proponer decisiones»';
const REC = 'abcd-efgh-ijkl';
const checkboxOf = (html: string) => /<input type="checkbox" name="decidir"[^>]*>/.exec(html)?.[0] ?? '';
const codeScopes = async (companyId: number) =>
    (await prisma.oAuthAuthorizationCode.findFirst({ where: { companyId } }))?.scopes;

describe('casilla «Proponer decisiones» (dot:hr.decide)', () => {
    it('scope=dot:read explícito: la casilla se muestra siempre, desmarcada y habilitada', async () => {
        const res = await start(t.app, { scope: 'dot:read' });
        expect(res.status).toBe(200);
        const box = checkboxOf(res.text);
        expect(box).toContain('value="1"');
        expect(box).not.toContain('checked');
        expect(box).not.toContain('disabled');
        expect(res.text).toContain(DECIDIR_TEXTO);
        // Pedir dot:hr.decide en la URL tampoco la marca ni otorga nada.
        const asked = await start(t.app, { scope: 'dot:read dot:hr.decide' });
        expect(asked.status).toBe(200);
        expect(checkboxOf(asked.text)).toContain('value="1"');
        expect(checkboxOf(asked.text)).not.toContain('checked');
    });

    it('decidir=1 con permiso y 2FA: el código trae ambos scopes y el log registra pedidos y otorgados', async () => {
        const s = await seedUser({ recoveryCode: REC, approve: true });
        await preAuth(s);
        const lines: string[] = [];
        jest.spyOn(console, 'log').mockImplementation((...a: unknown[]) => { lines.push(a.join(' ')); });
        const f = await begin(t.app);
        const res = await post(t.app, { ...f, ...creds(s, { codigo: REC, decidir: '1' }) });
        expect(res.status).toBe(302);
        expect(await codeScopes(s.companyId)).toEqual(['dot:read', 'dot:hr.decide']);
        const ok = lines.find(l => l.includes('consentimiento_ok')) ?? '';
        expect(ok).toContain('scopes_otorgados');
        expect(ok).toContain('dot:hr.decide');
        expect(ok).toContain('scopes_pedidos');
    });

    it("sin decidir: ['dot:read'], aunque tenga permiso y 2FA", async () => {
        const s = await seedUser({ recoveryCode: REC, approve: true });
        await preAuth(s);
        const f = await begin(t.app);
        const res = await post(t.app, { ...f, ...creds(s, { codigo: REC }) });
        expect(res.status).toBe(302);
        expect(await codeScopes(s.companyId)).toEqual(['dot:read']);
    });

    it('decidir=1 se conserva al pedir 2FA y en la página de reemplazo', async () => {
        const s = await seedUser({ recoveryCode: REC, approve: true });
        await preAuth(s);
        const f = await begin(t.app);
        const ask = await post(t.app, { ...f, ...creds(s, { decidir: '1' }) });
        expect(ask.status).toBe(200);
        expect(ask.text).toContain('Escribe tu código de verificación');
        expect(checkboxOf(ask.text)).toContain('value="1"');
        expect(checkboxOf(ask.text)).toContain('checked');
        expect(checkboxOf(ask.text)).not.toContain('disabled');

        await prisma.oAuthGrant.create({
            data: {
                familyId: randomUUID(), clientId: CLIENT, userId: s.userId, companyId: s.companyId, scopes: ['dot:read'],
                resource: RESOURCE, authStamp: 'a'.repeat(64), createdAt: new Date('2026-12-01T18:00:00.000Z'),
            },
        });
        const replace = await post(t.app, { ...f, ...creds(s, { decidir: '1' }) });
        expect(replace.status).toBe(200);
        expect(replace.text).toContain('name="reemplazar"');
        expect(checkboxOf(replace.text)).toContain('checked');
        // Nada se consumió.
        expect((await findRequest(f.req))?.usedAt).toBeNull();
        expect(await prisma.oAuthAuthorizationCode.count({ where: { companyId: s.companyId } })).toBe(0);
    });

    it('decidir=x o decidir repetido/vacío → 400', async () => {
        const s = await seedUser({ recoveryCode: REC, approve: true });
        await preAuth(s);
        const f = await begin(t.app);
        for (const decidir of ['x', '0', '', 'true']) {
            const res = await post(t.app, { ...f, ...creds(s, { codigo: REC, decidir }) });
            expect(res.status).toBe(400);
        }
        expect((await findRequest(f.req))?.usedAt).toBeNull();
    });

    it('decidir=1 sin hr.workforce.approve: página con el error y nada consumido (ni el código de recuperación)', async () => {
        const s = await seedUser({ recoveryCode: REC });
        await preAuth(s);
        const f = await begin(t.app);
        const res = await post(t.app, { ...f, ...creds(s, { codigo: REC, decidir: '1' }) });
        expect(res.status).toBe(200);
        expect(res.text).toContain(esc(AVISO_SIN_PERMISO));
        expect(await prisma.oAuthAuthorizationCode.count({ where: { companyId: s.companyId } })).toBe(0);
        expect((await findRequest(f.req))?.usedAt).toBeNull();
        expect((await findRequest(f.req))?.attempts).toBe(0);
        expect(await prisma.oAuthPreAuthorization.count({ where: { userId: s.userId, usedAt: null } })).toBe(1);
        const user = await prisma.user.findUnique({ where: { id: s.userId }, select: { twoFactorRecoveryCodes: true } });
        expect(user?.twoFactorRecoveryCodes).toHaveLength(1);
        // Desmarcando la casilla, la misma solicitud sigue sirviendo con el mismo código.
        const again = await post(t.app, { ...f, ...creds(s, { codigo: REC }) });
        expect(again.status).toBe(302);
        expect(await codeScopes(s.companyId)).toEqual(['dot:read']);
    });

    it('decidir=1 sin 2FA: aviso, casilla deshabilitada y nada consumido', async () => {
        const s = await seedUser({ approve: true });
        await preAuth(s);
        const f = await begin(t.app);
        const res = await post(t.app, { ...f, ...creds(s, { decidir: '1' }) });
        expect(res.status).toBe(200);
        expect(res.text).toContain(AVISO_SIN_2FA);
        expect(checkboxOf(res.text)).toContain('value="1"');
        expect(checkboxOf(res.text)).toContain('disabled');
        expect(checkboxOf(res.text)).not.toContain('checked');
        expect(await prisma.oAuthAuthorizationCode.count({ where: { companyId: s.companyId } })).toBe(0);
        expect((await findRequest(f.req))?.usedAt).toBeNull();
        expect((await findRequest(f.req))?.attempts).toBe(0);
        expect(await prisma.oAuthPreAuthorization.count({ where: { userId: s.userId, usedAt: null } })).toBe(1);
        // Sin la casilla, entra normal con ['dot:read'].
        const again = await post(t.app, { ...f, ...creds(s) });
        expect(again.status).toBe(302);
        expect(await codeScopes(s.companyId)).toEqual(['dot:read']);
    });

    it('usuario sin 2FA que aún no se identificó (contraseña mala) no revela nada: casilla habilitada', async () => {
        const s = await seedUser({ approve: true });
        const f = await begin(t.app);
        const res = await post(t.app, { ...f, usuario: s.username, password: 'mala', codigo: '', decidir: '1' });
        expect(res.status).toBe(401);
        expect(res.text).toContain(GENERIC);
        expect(checkboxOf(res.text)).toContain('value="1"');
        expect(checkboxOf(res.text)).toContain('checked');
        expect(checkboxOf(res.text)).not.toContain('disabled');
        expect(res.text).not.toContain(AVISO_SIN_2FA);
    });

    it('sin permiso y sin 2FA: primero el error de permiso', async () => {
        const s = await seedUser();
        const f = await begin(t.app);
        const res = await post(t.app, { ...f, ...creds(s, { decidir: '1' }) });
        expect(res.text).toContain(esc(AVISO_SIN_PERMISO));
    });
});

const ISSUER = 'https://dot.test/';

function cancel(app: Express, fields: Record<string, string>, headers: Record<string, string> = { Origin: ORIGIN }) {
    let r = request(app).post('/authorize/cancel').type('form');
    for (const [k, v] of Object.entries(headers)) r = r.set(k, v);
    return r.send(fields);
}

describe('RFC 9207: iss en cada respuesta de autorización', () => {
    it('metadatos: issuer y authorization_response_iss_parameter_supported', async () => {
        const res = await request(t.app).get('/.well-known/oauth-authorization-server');
        expect(res.body.issuer).toBe(ISSUER);
        expect(res.body.authorization_response_iss_parameter_supported).toBe(true);
        expect(res.body.scopes_supported).toEqual(['dot:read', 'dot:hr.decide']);
    });

    it('éxito: el 302 del consentimiento lleva code, state e iss', async () => {
        const s = await seedUser();
        await preAuth(s);
        const f = await begin(t.app);
        const res = await post(t.app, { ...f, ...creds(s) });
        expect(res.status).toBe(302);
        const loc = new URL(res.headers.location);
        expect(loc.searchParams.get('code')).toBeTruthy();
        expect(loc.searchParams.get('state')).toBe('st1');
        expect(loc.searchParams.get('iss')).toBe(ISSUER);
    });

    it('error del SDK en /authorize (code_challenge_method=plain): la redirección de error lleva iss', async () => {
        const res = await start(t.app, { code_challenge_method: 'plain' });
        expect(res.status).toBe(302);
        const loc = new URL(res.headers.location);
        expect(`${loc.origin}${loc.pathname}`).toBe(REDIRECT);
        expect(loc.searchParams.get('error')).toBe('invalid_request');
        expect(loc.searchParams.get('state')).toBe('st1');
        expect(loc.searchParams.get('iss')).toBe(ISSUER);
    });

    it('error del SDK sin code_challenge (POST /authorize): también lleva iss', async () => {
        const res = await request(t.app).post('/authorize').type('form').send({
            response_type: 'code', client_id: CLIENT, redirect_uri: REDIRECT, code_challenge_method: 'S256', state: 'st2',
        });
        expect(res.status).toBe(302);
        const loc = new URL(res.headers.location);
        expect(loc.searchParams.get('error')).toBe('invalid_request');
        expect(loc.searchParams.get('iss')).toBe(ISSUER);
    });
});

describe('POST /authorize/cancel', () => {
    it('Cancelar → 302 al cliente con access_denied, state e iss; la solicitud queda usada sin contar intento', async () => {
        const s = await seedUser();
        await preAuth(s);
        const failure = jest.spyOn(t.deps.loginAttempts, 'recordFailure');
        const f = await begin(t.app);
        const res = await cancel(t.app, f);
        expect(res.status).toBe(302);
        const loc = new URL(res.headers.location);
        expect(`${loc.origin}${loc.pathname}`).toBe(REDIRECT);
        expect(loc.searchParams.get('error')).toBe('access_denied');
        expect(loc.searchParams.get('state')).toBe('st1');
        expect(loc.searchParams.get('iss')).toBe(ISSUER);
        expect(loc.searchParams.get('code')).toBeNull();
        const row = await findRequest(f.req);
        expect(row?.usedAt).not.toBeNull();
        expect(row?.attempts).toBe(0);
        expect(failure).not.toHaveBeenCalled();
        // La pre-autorización sigue disponible para otro intento.
        expect(await prisma.oAuthPreAuthorization.count({ where: { userId: s.userId, usedAt: null } })).toBe(1);

        // Ya usada: ni otro Cancelar ni el consentimiento redirigen.
        const again = await cancel(t.app, f);
        expect(again.status).toBe(400);
        expect(again.headers.location).toBeUndefined();
        const consent = await post(t.app, { ...f, ...creds(s) });
        expect(consent.status).toBe(400);
    });

    it('sin Origin, con Origin ajeno o con csrf incorrecto → 403 sin redirección y la solicitud sigue viva', async () => {
        const f = await begin(t.app);
        for (const res of [
            await cancel(t.app, f, {}),
            await cancel(t.app, f, { Origin: 'https://evil.example' }),
            await cancel(t.app, { req: f.req, csrf: 'x'.repeat(43) }),
        ]) {
            expect(res.status).toBe(403);
            expect(res.headers.location).toBeUndefined();
        }
        expect((await findRequest(f.req))?.usedAt).toBeNull();
    });

    it('cuerpo con claves de más → 400', async () => {
        const f = await begin(t.app);
        const res = await cancel(t.app, { ...f, redirect_uri: 'https://evil.example/cb' });
        expect(res.status).toBe(400);
        expect(res.headers.location).toBeUndefined();
    });
});
