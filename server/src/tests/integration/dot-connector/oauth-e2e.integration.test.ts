import { afterAll, beforeAll, beforeEach, describe, expect, it, jest } from '@jest/globals';
import bcrypt from 'bcryptjs';
import request from 'supertest';
import type { Express } from 'express';
import { generate, generateSecret } from 'otplib';
import prisma from '../../../utils/prisma';
import { invalidatePermissionCache } from '../../../middlewares/auth';
import { SettingService } from '../../../services/setting.service';
import { AuthService } from '../../../services/auth.service';
import { newOpaqueToken, sha256Hex } from '../../../dot-connector/crypto';
import { createCode, createPreAuth, upsertClient } from '../../../dot-connector/repo';
import { revokeDotGrantsForUser } from '../../../dot-connector/revocation';
import type { DotConnectorHandle } from '../../../dot-connector';
import { makeTestApp, type TestApp } from './test-app';
import {
    BASE, REDIRECT, RESOURCE, codeBody, codeFrom, formOf, openAuthorize, pkce, preAuthorize, refreshBody,
    registerClient, submitConsent, tokenReq, webLogin, type WebSession,
} from './helpers';
import { McpHttpClient } from './mcp-client';

/**
 * Extremo a extremo del conector dot sobre la app real (`app.ts`) y la BD de
 * integración: descubrimiento, DCR, pre-autorización, consentimiento, tokens,
 * `/mcp` sin estado, refresh, reautenticación forzada, 2FA y reemplazo.
 *
 * El flujo principal usa un ADMIN; la comprobación de intentos rechazados
 * (solo SUPERADMIN) usa un SUPERADMIN de la misma empresa, después del login
 * web del paso 6.
 */

const RUN = `${Date.now()}_${process.pid}`;
const PW = 'Clave-Correcta-123!';
const PW2 = 'Clave-Nueva-456!';
const TZ = 'America/Managua';
const BAD_URI = `https://evil-${RUN}.example/cb`;
const TOOL_NAMES = [
    'alertas_inventario', 'alertas_negocio', 'estado_cajas', 'listar_pendientes',
    'ocupacion', 'resumen_nps', 'resumen_ventas', 'ver_solicitud',
];
const CONSENT_PROMPT_2FA = 'Escribe tu código de verificación';

const ENV: Record<string, string> = {
    DOT_CONNECTOR_ENABLED: 'true',
    PUBLIC_BASE_URL: BASE,
    // URL de prueba inventada (fixture); no se copia a producción.
    DOT_REDIRECT_URI_ALLOWLIST: REDIRECT,
    DOT_CONNECTOR_ENC_KEY: Buffer.alloc(32, 11).toString('base64'),
    DOT_CIMD_HOST_ALLOWLIST: '',
    DOT_REFRESH_GRACE_SECONDS: '60',
    // Multiempresa: el SUPERADMIN de una empresa cliente no es operador de la plataforma.
    PLATFORM_TENANCY_MODE: 'multi',
    PLATFORM_ADMIN_COMPANY_ID: '',
};
const savedEnv: Record<string, string | undefined> = {};

const companies: number[] = [];
const clientIds: string[] = [];
let seq = 0;

interface Seeded {
    companyId: number;
    adminId: number;
    adminUsername: string;
    superId: number;
    superUsername: string;
    overtimeId: number;
}

async function seedCompany(): Promise<Seeded> {
    seq += 1;
    const tag = `${RUN}_${seq}`;
    const hash = await bcrypt.hash(PW, 4);
    const company = await prisma.company.create({ data: { name: `DOT_E2E_${tag}`, active: true } });
    const companyId = company.id;
    companies.push(companyId);
    await prisma.setting.create({ data: { companyId, name: `${companyId}_timezone`, value: TZ } });
    SettingService.clearTimezoneCache(companyId);
    const perms = ['hr.workforce.self', 'hr.workforce.read', 'surveys.view', 'hr.payroll.read'];
    for (const name of perms) {
        await prisma.permission.upsert({ where: { name }, update: {}, create: { name, description: name } });
    }
    const adminRole = await prisma.role.create({
        data: { name: 'ADMIN', companyId, permissions: { connect: perms.map(name => ({ name })) } },
    });
    const superRole = await prisma.role.create({ data: { name: 'SUPERADMIN', companyId } });
    const mk = (role: number, kind: string) => prisma.user.create({
        data: {
            name: `Dot e2e ${kind} ${tag}`, email: `dot_e2e_${kind}_${tag}@example.test`, username: `dot_e2e_${kind}_${tag}`,
            password: hash, roleId: role, companyId, status: 'ACTIVE', mustChangePassword: false, passwordChangedAt: new Date(),
        },
    });
    const admin = await mk(adminRole.id, 'admin');
    const superadmin = await mk(superRole.id, 'super');
    const overtime = await prisma.overtimeRequest.create({
        data: {
            companyId, userId: admin.id, date: new Date(), requestedMinutes: 45,
            reason: 'Inventario de fin de mes', status: 'PENDING', requestedById: admin.id,
        },
    });
    return {
        companyId, adminId: admin.id, adminUsername: admin.username, superId: superadmin.id,
        superUsername: superadmin.username, overtimeId: overtime.id,
    };
}

async function seed2faUser(secret: string, recoveryCodes: string[] = []) {
    seq += 1;
    const tag = `${RUN}_${seq}`;
    const company = await prisma.company.create({ data: { name: `DOT_E2E_2FA_${tag}`, active: true } });
    companies.push(company.id);
    const role = await prisma.role.create({ data: { name: 'ADMIN', companyId: company.id } });
    const user = await prisma.user.create({
        data: {
            name: `Dot e2e 2fa ${tag}`, email: `dot_e2e_2fa_${tag}@example.test`, username: `dot_e2e_2fa_${tag}`,
            password: await bcrypt.hash(PW, 4), roleId: role.id, companyId: company.id, status: 'ACTIVE',
            mustChangePassword: false, passwordChangedAt: new Date(), twoFactorEnabled: true, twoFactorSecret: secret,
            twoFactorRecoveryCodes: await Promise.all(recoveryCodes.map(c => bcrypt.hash(c, 4))),
        },
    });
    return { userId: user.id, companyId: company.id, username: user.username };
}

const familyOfToken = async (token: string) =>
    (await prisma.oAuthToken.findUnique({ where: { tokenHash: sha256Hex(token) } }))?.familyId ?? null;
const grantOf = (familyId: string) => prisma.oAuthGrant.findUnique({ where: { familyId } });
const findRequest = (req: string) => prisma.oAuthAuthorizationRequest.findUnique({ where: { idHash: sha256Hex(req) } });

async function cleanup() {
    if (companies.length > 0) {
        const users = (await prisma.user.findMany({ where: { companyId: { in: companies } }, select: { id: true } })).map(u => u.id);
        await prisma.oAuthToken.deleteMany({ where: { companyId: { in: companies } } });
        await prisma.oAuthAuthorizationCode.deleteMany({ where: { companyId: { in: companies } } });
        await prisma.oAuthGrant.deleteMany({ where: { companyId: { in: companies } } });
        await prisma.oAuthPreAuthorization.deleteMany({ where: { companyId: { in: companies } } });
        await prisma.overtimeRequest.deleteMany({ where: { companyId: { in: companies } } });
        await prisma.loginAttempt.deleteMany({ where: { userId: { in: users } } });
        await prisma.userSession.deleteMany({ where: { userId: { in: users } } });
        await prisma.auditLog.deleteMany({ where: { OR: [{ companyId: { in: companies } }, { userId: { in: users } }] } });
        await prisma.setting.deleteMany({ where: { companyId: { in: companies } } });
        await prisma.user.deleteMany({ where: { companyId: { in: companies } } });
        await prisma.role.deleteMany({ where: { companyId: { in: companies } } });
        await prisma.company.deleteMany({ where: { id: { in: companies } } });
    }
    if (clientIds.length > 0) {
        await prisma.oAuthAuthorizationRequest.deleteMany({ where: { clientId: { in: clientIds } } });
        await prisma.oAuthClient.deleteMany({ where: { clientId: { in: clientIds } } });
    }
    await prisma.dotRejectedAttempt.deleteMany({ where: { value: BAD_URI } });
}

let app: Express;
let handle: DotConnectorHandle | null = null;

beforeAll(async () => {
    for (const [k, v] of Object.entries(ENV)) {
        savedEnv[k] = process.env[k];
        process.env[k] = v;
    }
    // `app.ts` lee DOT_CONNECTOR_ENABLED al cargarse: se pide después de fijar el entorno.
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
    await cleanup();
    for (const [k, v] of Object.entries(savedEnv)) {
        if (v === undefined) delete process.env[k];
        else process.env[k] = v;
    }
});

describe('flujo completo', () => {
    let A: Seeded;
    let clientId = '';
    let admin: WebSession;
    let access = '';
    let refresh = '';
    let familyId = '';
    let mcp: McpHttpClient;

    /** Pre-autorización ya hecha: /authorize nuevo → consentimiento → código → token. */
    async function connect(password: string, extra: Record<string, string> = {}) {
        const a = await openAuthorize(app, clientId);
        const consent = await submitConsent(app, a.form, { usuario: A.adminUsername, password, codigo: '', ...extra });
        expect(consent.status).toBe(302);
        const { code, state } = codeFrom(consent);
        expect(state).toBe('st-e2e');
        const tok = await tokenReq(app, codeBody(clientId, code, a.verifier));
        expect(tok.status).toBe(200);
        return { access: tok.body.access_token as string, refresh: tok.body.refresh_token as string, body: tok.body };
    }

    beforeAll(async () => {
        expect(handle).not.toBeNull();
        A = await seedCompany();
        mcp = new McpHttpClient(app);
    });

    it('1. metadatos del recurso protegido', async () => {
        const res = await request(app).get('/.well-known/oauth-protected-resource/mcp');
        expect(res.status).toBe(200);
        expect(res.body.resource).toBe('https://dot.test/mcp');
        expect(res.body.authorization_servers).toEqual(['https://dot.test/']);
    });

    it('2. metadatos del servidor de autorización', async () => {
        const res = await request(app).get('/.well-known/oauth-authorization-server');
        expect(res.status).toBe(200);
        expect(res.body.authorization_endpoint).toBe('https://dot.test/authorize');
        expect(res.body.token_endpoint).toBe('https://dot.test/token');
        expect(res.body.registration_endpoint).toBe('https://dot.test/register');
        expect(res.body.code_challenge_methods_supported).toEqual(['S256']);
        expect(res.body.token_endpoint_auth_methods_supported).toEqual(['none']);
        expect(res.body.scopes_supported).toEqual(['dot:read', 'dot:hr.decide']);
        expect(res.body.issuer).toBe('https://dot.test/');
        expect(res.body.authorization_response_iss_parameter_supported).toBe(true);
        expect(res.body).not.toHaveProperty('client_id_metadata_document_supported');
    });

    it('3. POST /mcp sin token → 401 con resource_metadata', async () => {
        const res = await new McpHttpClient(app).initialize();
        expect(res.status).toBe(401);
        expect(res.headers['www-authenticate']).toContain(
            'resource_metadata="https://dot.test/.well-known/oauth-protected-resource/mcp"',
        );
    });

    it('4. DCR público → 201; redirect no permitida → 400 y queda el rechazo', async () => {
        const ok = await registerClient(app);
        expect(ok.status).toBe(201);
        clientId = ok.body.client_id;
        clientIds.push(clientId);
        expect(ok.body.token_endpoint_auth_method).toBe('none');
        expect(ok.body.client_secret).toBeUndefined();
        expect(ok.body.redirect_uris).toEqual([REDIRECT]);

        const bad = await registerClient(app, [BAD_URI]);
        expect(bad.status).toBe(400);
        expect(bad.body.error).toBe('invalid_client_metadata');
        expect(await prisma.dotRejectedAttempt.count({ where: { kind: 'REDIRECT_URI', value: BAD_URI } })).toBe(1);
        // La consulta por la API web (SUPERADMIN) va después del login web del paso 6.
    });

    let early: Awaited<ReturnType<typeof openAuthorize>>;

    it('5. abre /authorize antes de la pre-autorización (el consentimiento se comprueba en el 6)', async () => {
        early = await openAuthorize(app, clientId);
        // "Conectar" en la web llega después de abrir /authorize (paso 6).
    });

    it('6. login web con CSRF: pre-autorización sin token → 403, con token → 201; intentos rechazados (SUPERADMIN)', async () => {
        admin = await webLogin(app, A.adminUsername, PW);
        const noCsrf = await preAuthorize(admin, {}, false);
        expect(noCsrf.status).toBe(403);
        expect(await prisma.oAuthPreAuthorization.count({ where: { userId: A.adminId } })).toBe(0);
        const ok = await preAuthorize(admin);
        expect(ok.status).toBe(201);
        expect(ok.body.mcpUrl).toBe(RESOURCE);

        // Paso 5 (cont.): el consentimiento de la solicitud abierta antes de pulsar Conectar no emite.
        const res = await submitConsent(app, early.form, { usuario: A.adminUsername, password: PW, codigo: '' });
        expect(res.status).toBe(403);
        expect(res.headers.location).toBeUndefined();
        expect(res.text).toContain('Este enlace no se inició desde MiaPitza');
        expect((await findRequest(early.form.req))?.usedAt).not.toBeNull();
        expect(await prisma.oAuthAuthorizationCode.count({ where: { companyId: A.companyId } })).toBe(0);
        // La pre-autorización sigue sin usar.
        expect(await prisma.oAuthPreAuthorization.count({ where: { userId: A.adminId, usedAt: null } })).toBe(1);

        // Paso 4 (cont.): el rechazo del DCR aparece en la API web, solo para el operador de la plataforma.
        const denied = await admin.agent.get('/api/dot-connector/rejected-attempts');
        expect(denied.status).toBe(403);
        const sup = await webLogin(app, A.superUsername, PW);
        // SUPERADMIN de una empresa cliente: ni lista ni aviso.
        expect((await sup.agent.get('/api/dot-connector/rejected-attempts')).status).toBe(403);
        const tenantStatus = await sup.agent.get('/api/dot-connector/status');
        expect(tenantStatus.body.puedeVerRechazos).toBe(false);
        expect(tenantStatus.body.avisos.map((a: { tipo: string }) => a.tipo)).not.toContain('INTENTOS_RECHAZADOS');
        process.env.PLATFORM_ADMIN_COMPANY_ID = String(A.companyId);
        try {
            const list = await sup.agent.get('/api/dot-connector/rejected-attempts');
            expect(list.status).toBe(200);
            // Un host que no es chatgpt.com no se ofrece para la lista blanca.
            expect(list.body).toEqual(expect.arrayContaining([
                expect.objectContaining({ tipo: 'REDIRECT_URI', valor: BAD_URI, lineaEnv: null, sospechoso: true }),
            ]));
            const operatorStatus = await sup.agent.get('/api/dot-connector/status');
            expect(operatorStatus.body.puedeVerRechazos).toBe(true);
            expect(operatorStatus.body.avisos.map((a: { tipo: string }) => a.tipo)).toContain('INTENTOS_RECHAZADOS');
        } finally {
            process.env.PLATFORM_ADMIN_COMPANY_ID = '';
        }
    });

    it('7. /authorize nuevo → consentimiento → 302 con code → /token con scope dot:read', async () => {
        const c = await connect(PW);
        expect(c.body.token_type).toBe('Bearer');
        expect(c.body.expires_in).toBe(3600);
        expect(c.body.scope).toBe('dot:read');
        access = c.access;
        refresh = c.refresh;
        familyId = (await familyOfToken(access))!;
        expect(familyId).toBeTruthy();
        expect((await grantOf(familyId))?.revokedAt).toBeNull();
    });

    it('8. initialize y tools/list en POST independientes sin sesión; tools/call listar_pendientes audita', async () => {
        mcp.useToken(access);
        const init = await mcp.initialize();
        expect(init.status).toBe(200);
        expect(init.headers['content-type']).toContain('text/event-stream');
        expect(init.headers['mcp-session-id']).toBeUndefined();
        expect(init.response.result.serverInfo.name).toBe('miapitza');
        expect((await mcp.notify('notifications/initialized')).status).toBe(202);

        const list = await mcp.listTools();
        expect(list.status).toBe(200);
        expect(list.headers['mcp-session-id']).toBeUndefined();
        const names = (list.response.result.tools as Array<{ name: string }>).map(x => x.name).sort();
        expect(names).toEqual(expect.arrayContaining(TOOL_NAMES));
        expect(names).toContain('novedades');
        expect(names).toContain('confirmar_novedades');

        const before = await prisma.auditLog.count({ where: { companyId: A.companyId, action: 'DOT_TOOL_READ' } });
        const call = await mcp.callTool('listar_pendientes');
        expect(call.status).toBe(200);
        const result = call.response.result;
        expect(result.isError).toBeFalsy();
        const ids = (result.structuredContent.items as Array<{ tipo: string; id: number }>)
            .filter(i => i.tipo === 'HORAS_EXTRA').map(i => i.id);
        expect(ids).toContain(A.overtimeId);
        expect(result.structuredContent.datosA).toMatch(/^\d{2}:\d{2}$/);
        expect(await prisma.auditLog.count({ where: { companyId: A.companyId, action: 'DOT_TOOL_READ' } })).toBe(before + 1);
    });

    it('9. el refresh rota y un reúso inmediato da el mismo par', async () => {
        const rotated = await tokenReq(app, refreshBody(clientId, refresh));
        expect(rotated.status).toBe(200);
        expect(rotated.body.access_token).not.toBe(access);
        expect(rotated.body.refresh_token).not.toBe(refresh);
        const reuse = await tokenReq(app, refreshBody(clientId, refresh));
        expect(reuse.status).toBe(200);
        expect(reuse.body.access_token).toBe(rotated.body.access_token);
        expect(reuse.body.refresh_token).toBe(rotated.body.refresh_token);
        access = rotated.body.access_token;
        refresh = rotated.body.refresh_token;
        mcp.useToken(access);
        expect((await mcp.listTools()).status).toBe(200);
    });

    it('10. reautenticación forzada: revocar → 401 en /mcp e invalid_grant; un flujo nuevo vuelve a dar acceso', async () => {
        const rev = await admin.agent.post('/api/dot-connector/revoke').set('X-CSRF-Token', admin.csrf).send({});
        expect(rev.status).toBe(200);
        expect(rev.body.revocadas).toBe(1);
        expect((await grantOf(familyId))?.revokedReason).toBe('MANUAL');

        const denied = await mcp.listTools();
        expect(denied.status).toBe(401);
        expect(denied.headers['www-authenticate']).toMatch(/^Bearer /);
        const old = await tokenReq(app, refreshBody(clientId, refresh));
        expect(old.status).toBe(400);
        expect(old.body.error).toBe('invalid_grant');

        expect((await preAuthorize(admin)).status).toBe(201);
        const c = await connect(PW);
        access = c.access;
        refresh = c.refresh;
        familyId = (await familyOfToken(access))!;
        mcp.useToken(access);
        expect((await mcp.listTools()).status).toBe(200);
    });

    it('11. cambio de contraseña → 401 en /mcp, grant SEGURIDAD y aviso REVOCADO_POR_SEGURIDAD', async () => {
        await AuthService.changePassword(A.adminId, PW, PW2);
        const denied = await mcp.listTools();
        expect(denied.status).toBe(401);
        expect(denied.headers['www-authenticate']).toMatch(/^Bearer /);
        expect((await grantOf(familyId))?.revokedReason).toBe('SEGURIDAD');

        // El cambio de contraseña cerró la sesión web: se vuelve a entrar con la nueva.
        const gone = await admin.agent.get('/api/dot-connector/status');
        expect(gone.status).toBe(401);
        admin = await webLogin(app, A.adminUsername, PW2);
        const status = await admin.agent.get('/api/dot-connector/status');
        expect(status.status).toBe(200);
        expect(status.body.conexion).toBeNull();
        expect(status.body.avisos).toEqual(expect.arrayContaining([expect.objectContaining({ tipo: 'REVOCADO_POR_SEGURIDAD' })]));
    });

    it('12. usuario con 2FA: sin código lo pide; con código → 302', async () => {
        const secret = generateSecret();
        const u = await seed2faUser(secret);
        await createPreAuth({ userId: u.userId, companyId: u.companyId }, new Date(Date.now() - 1000));
        const a = await openAuthorize(app, clientId);
        const first = await submitConsent(app, a.form, { usuario: u.username, password: PW, codigo: '' });
        expect(first.status).toBe(200);
        expect(first.text).toContain(CONSENT_PROMPT_2FA);
        expect(first.text).not.toContain(PW);
        expect(formOf(first.text).req).toBe(a.form.req);

        const second = await submitConsent(app, a.form, { usuario: u.username, password: PW, codigo: await generate({ secret }) });
        expect(second.status).toBe(302);
        const { code } = codeFrom(second);
        const tok = await tokenReq(app, codeBody(clientId, code, a.verifier));
        expect(tok.status).toBe(200);
    });

    it('12b. usuario con 2FA: un código de recuperación válido → 302 y el mismo código ya no sirve', async () => {
        const recovery = `ab${RUN.replace(/\D/g, '').slice(-6)}-cd34`.toLowerCase();
        const u = await seed2faUser(generateSecret(), [recovery]);
        await createPreAuth({ userId: u.userId, companyId: u.companyId }, new Date(Date.now() - 1000));
        const a = await openAuthorize(app, clientId);
        const ok = await submitConsent(app, a.form, { usuario: u.username, password: PW, codigo: recovery });
        expect(ok.status).toBe(302);
        const tok = await tokenReq(app, codeBody(clientId, codeFrom(ok).code, a.verifier));
        expect(tok.status).toBe(200);

        await createPreAuth({ userId: u.userId, companyId: u.companyId }, new Date(Date.now() - 1000));
        const b = await openAuthorize(app, clientId);
        const reused = await submitConsent(app, b.form, { usuario: u.username, password: PW, codigo: recovery });
        expect(reused.status).not.toBe(302);
        expect(reused.headers.location).toBeUndefined();
    });

    it('13. segunda conexión con reemplazar=1 → la anterior REEMPLAZADA y /status con una sola conexión', async () => {
        // Conexión vigente (la del paso 10 cayó por seguridad en el paso 11).
        expect((await preAuthorize(admin)).status).toBe(201);
        const current = await connect(PW2);
        const previous = (await familyOfToken(current.access))!;
        expect((await grantOf(previous))?.revokedAt).toBeNull();

        const conflict = await preAuthorize(admin);
        expect(conflict.status).toBe(409);
        expect((await preAuthorize(admin, { reemplazar: true })).status).toBe(201);

        const a = await openAuthorize(app, clientId);
        const fields = { usuario: A.adminUsername, password: PW2, codigo: '' };
        const ask = await submitConsent(app, a.form, fields);
        expect(ask.status).toBe(200);
        expect(ask.text).toContain('name="reemplazar"');
        const ok = await submitConsent(app, a.form, { ...fields, reemplazar: '1' });
        expect(ok.status).toBe(302);
        const tok = await tokenReq(app, codeBody(clientId, codeFrom(ok).code, a.verifier));
        expect(tok.status).toBe(200);
        const replacement = (await familyOfToken(tok.body.access_token))!;

        expect((await grantOf(previous))?.revokedReason).toBe('REEMPLAZADA');
        expect((await grantOf(replacement))?.revokedAt).toBeNull();
        expect(await prisma.oAuthGrant.count({ where: { companyId: A.companyId, revokedAt: null } })).toBe(1);

        const status = await admin.agent.get('/api/dot-connector/status');
        expect(status.status).toBe(200);
        expect(status.body.conexion).not.toBeNull();
        expect(status.body.conexion.usuario.id).toBe(A.adminId);

        mcp.useToken(current.access);
        expect((await mcp.listTools()).status).toBe(401);
        mcp.useToken(tok.body.access_token);
        expect((await mcp.listTools()).status).toBe(200);
    });
});

describe('2FA y conexión activa: el reemplazo se confirma antes de gastar el código', () => {
    it('contraseña + TOTP sin casilla → casilla sin fallo ni código gastado; con casilla y el mismo TOTP → 302 y la anterior REEMPLAZADA', async () => {
        const reg = await registerClient(app);
        expect(reg.status).toBe(201);
        const clientId = reg.body.client_id as string;
        clientIds.push(clientId);
        const secret = generateSecret();
        const u = await seed2faUser(secret);

        // Conexión vigente de la empresa, creada directo con un código ya consentido.
        const p0 = pkce();
        const code0 = newOpaqueToken();
        await createCode({
            codeHash: sha256Hex(code0), clientId, userId: u.userId, companyId: u.companyId, scopes: ['dot:read'],
            codeChallenge: p0.challenge, redirectUri: REDIRECT, resource: RESOURCE,
        }, new Date());
        const first = await tokenReq(app, codeBody(clientId, code0, p0.verifier));
        expect(first.status).toBe(200);
        const previous = (await familyOfToken(first.body.access_token))!;

        await createPreAuth({ userId: u.userId, companyId: u.companyId }, new Date(Date.now() - 1000));
        const a = await openAuthorize(app, clientId);
        const totp = await generate({ secret });
        const fields = { usuario: u.username, password: PW, codigo: totp };
        const ask = await submitConsent(app, a.form, fields);
        expect(ask.status).toBe(200);
        expect(ask.text).toContain('name="reemplazar"');
        expect(ask.text).toContain('name="codigo"');
        expect(ask.text).not.toContain(totp);
        // Ni fallo de login, ni intento de la solicitud, ni código 2FA consumido.
        expect(await prisma.loginAttempt.count({ where: { userId: u.userId, failedCount: { gt: 0 } } })).toBe(0);
        expect((await findRequest(a.form.req))?.attempts).toBe(0);
        expect((await prisma.user.findUnique({ where: { id: u.userId } }))?.twoFactorLastTimeStep).toBeNull();

        const ok = await submitConsent(app, a.form, { ...fields, reemplazar: '1' });
        expect(ok.status).toBe(302);
        const tok = await tokenReq(app, codeBody(clientId, codeFrom(ok).code, a.verifier));
        expect(tok.status).toBe(200);
        expect((await grantOf(previous))?.revokedReason).toBe('REEMPLAZADA');
        expect((await prisma.user.findUnique({ where: { id: u.userId } }))?.twoFactorLastTimeStep).not.toBeNull();
    });
});

describe('Cancelar en la app real', () => {
    it('POST /authorize/cancel salta CORS/CSRF globales: 302 con access_denied, state e iss', async () => {
        const reg = await registerClient(app);
        expect(reg.status).toBe(201);
        clientIds.push(reg.body.client_id);
        const a = await openAuthorize(app, reg.body.client_id);
        const res = await request(app).post('/authorize/cancel').type('form').set('Origin', BASE).send(a.form);
        expect(res.status).toBe(302);
        const loc = new URL(res.headers.location);
        expect(`${loc.origin}${loc.pathname}`).toBe(REDIRECT);
        expect(loc.searchParams.get('error')).toBe('access_denied');
        expect(loc.searchParams.get('state')).toBe('st-e2e');
        expect(loc.searchParams.get('iss')).toBe(`${BASE}/`);
        expect((await findRequest(a.form.req))?.usedAt).not.toBeNull();
    });
});

describe('/revoke: interruptor de emergencia completo', () => {
    let clientId = '';

    beforeAll(async () => {
        const reg = await registerClient(app);
        expect(reg.status).toBe(201);
        clientId = reg.body.client_id;
        clientIds.push(clientId);
    });

    it('quema las pre-autorizaciones y los códigos sin usar de la empresa; la solicitud abierta ya no emite', async () => {
        const s = await seedCompany();
        const admin = await webLogin(app, s.adminUsername, PW);
        expect((await preAuthorize(admin)).status).toBe(201);
        // Pre-autorización de otro usuario de la empresa (el SUPERADMIN) y un código sin canjear.
        await createPreAuth({ userId: s.superId, companyId: s.companyId }, new Date(Date.now() - 1000));
        const p = pkce();
        await createCode({
            codeHash: sha256Hex(newOpaqueToken()), clientId, userId: s.adminId, companyId: s.companyId, scopes: ['dot:read'],
            codeChallenge: p.challenge, redirectUri: REDIRECT, resource: RESOURCE,
        }, new Date());
        const open = await openAuthorize(app, clientId);

        const rev = await admin.agent.post('/api/dot-connector/revoke').set('X-CSRF-Token', admin.csrf).send({});
        expect(rev.status).toBe(200);
        expect(rev.body.revocadas).toBe(0);
        expect(await prisma.oAuthPreAuthorization.count({ where: { companyId: s.companyId, usedAt: null } })).toBe(0);
        expect(await prisma.oAuthAuthorizationCode.count({ where: { companyId: s.companyId, usedAt: null } })).toBe(0);

        const consent = await submitConsent(app, open.form, { usuario: s.adminUsername, password: PW, codigo: '' });
        expect(consent.status).toBe(403);
        expect(consent.headers.location).toBeUndefined();
        expect(await prisma.oAuthAuthorizationCode.count({ where: { companyId: s.companyId, usedAt: null } })).toBe(0);
    });

    it('consentimiento y /revoke simultáneos: sin 500 y sin pre-autorización ni código vivos después (5 vueltas)', async () => {
        const s = await seedCompany();
        const admin = await webLogin(app, s.adminUsername, PW);
        for (let i = 0; i < 5; i += 1) {
            expect((await preAuthorize(admin)).status).toBe(201);
            const open = await openAuthorize(app, clientId);
            const jitter = new Promise<void>(resolve => setTimeout(resolve, (i * 7) % 13));
            const [consent, rev] = await Promise.all([
                submitConsent(app, open.form, { usuario: s.adminUsername, password: PW, codigo: '' }),
                jitter.then(() => admin.agent.post('/api/dot-connector/revoke').set('X-CSRF-Token', admin.csrf).send({})),
            ]);
            expect([302, 403]).toContain(consent.status);
            expect(rev.status).toBe(200);
            expect(await prisma.oAuthPreAuthorization.count({ where: { companyId: s.companyId, usedAt: null } })).toBe(0);
            expect(await prisma.oAuthAuthorizationCode.count({ where: { companyId: s.companyId, usedAt: null } })).toBe(0);
        }
    }, 60_000);
});

/**
 * Carrera de `revokeDotGrantsForUser` contra un canje de código y un refresh
 * simultáneos de la misma empresa. Usa la app mínima de `test-app.ts` (su
 * propio limitador de /token: 40 llamadas por HTTP, bajo el tope de 50); la
 * conexión previa se crea directo en el proveedor.
 */
describe('carrera: revocación por usuario contra canje y refresh simultáneos', () => {
    const RACE_CLIENT = `dot-e2e-race-${RUN}`;
    const ROUNDS = 20;

    it(`sin 500 ni P2034 y sin grant activo del usuario tras la revocación (${ROUNDS} vueltas)`, async () => {
        clientIds.push(RACE_CLIENT);
        await upsertClient({ clientId: RACE_CLIENT, kind: 'DCR', redirectUris: [REDIRECT] }, new Date());
        const t: TestApp = makeTestApp();
        const client = await t.provider.clientsStore.getClient(RACE_CLIENT);
        if (!client) throw new Error('cliente no encontrado');
        const s = await seedCompany();
        let password = PW;

        const newCode = async () => {
            const code = newOpaqueToken();
            const p = pkce();
            await createCode({
                codeHash: sha256Hex(code), clientId: RACE_CLIENT, userId: s.adminId, companyId: s.companyId, scopes: ['dot:read'],
                codeChallenge: p.challenge, redirectUri: REDIRECT, resource: RESOURCE, replaceExisting: true,
            }, new Date());
            return { code, verifier: p.verifier };
        };

        let viaPassword = 0;
        for (let i = 0; i < ROUNDS; i += 1) {
            const c1 = await newCode();
            const issued = await t.provider.exchangeAuthorizationCode(client, c1.code, undefined, REDIRECT, new URL(RESOURCE));
            const c2 = await newCode();

            // Cada quinta vuelta por AuthService.changePassword (bcrypt de 12 rondas antes de su transacción);
            // las demás directo a revokeDotGrantsForUser para que las tres transacciones se crucen. La
            // revocación en proceso le gana casi siempre a las dos peticiones HTTP: un retraso de 0 a 18 ms
            // reparte qué transacción toma primero el candado de la empresa.
            const usePassword = i % 5 === 4;
            const next = `Clave-Vuelta-${i}!`;
            const jitter = new Promise<void>(resolve => setTimeout(resolve, (i * 7) % 19));
            const revoke = usePassword
                ? AuthService.changePassword(s.adminId, password, next).then(() => { password = next; viaPassword += 1; })
                : jitter.then(() => prisma.$transaction(tx => revokeDotGrantsForUser(s.adminId, 'CAMBIO_CONTRASENA', tx)));

            const [exchange, rotate] = await Promise.all([
                tokenReq(t.app, {
                    grant_type: 'authorization_code', client_id: RACE_CLIENT, code: c2.code, code_verifier: c2.verifier,
                    redirect_uri: REDIRECT, resource: RESOURCE,
                }),
                tokenReq(t.app, { grant_type: 'refresh_token', client_id: RACE_CLIENT, refresh_token: issued.refresh_token ?? '', resource: RESOURCE }),
                revoke,
            ]);

            for (const r of [exchange, rotate]) {
                expect([200, 400]).toContain(r.status);
                if (r.status === 400) expect(r.body.error).toBe('invalid_grant');
                if (r.status === 200) await expect(t.provider.verifyAccessToken(r.body.access_token)).rejects.toThrow();
            }
            expect(await prisma.oAuthGrant.count({ where: { userId: s.adminId, revokedAt: null } })).toBe(0);
            expect(await prisma.oAuthAuthorizationCode.count({ where: { userId: s.adminId, usedAt: null } })).toBe(0);
        }
        expect(viaPassword).toBe(ROUNDS / 5);
    }, 180_000);
});
