import { afterAll, beforeAll, beforeEach, describe, expect, it, jest } from '@jest/globals';
import bcrypt from 'bcryptjs';
import type { Express } from 'express';
import { generateSecret } from 'otplib';
import prisma from '../../../utils/prisma';
import { invalidatePermissionCache } from '../../../middlewares/auth';
import { SettingService } from '../../../services/setting.service';
import { createPreAuth } from '../../../dot-connector/repo';
import { CLOSED_MESSAGES } from '../../../dot-connector/proposals/cancel';
import type { DotConnectorHandle } from '../../../dot-connector';
import {
    BASE, REDIRECT, codeBody, codeFrom, openAuthorize, refreshBody, registerClient, submitConsent, tokenReq, totp, webLogin, withClock,
    type WebSession,
} from './helpers';
import { McpHttpClient } from './mcp-client';

/**
 * Flujo de decisión completo sobre la app real (`app.ts`) y la BD de integración:
 * consentimiento con 2FA obligatorio, `scope` de la familia, propuestas por MCP,
 * confirmación en lote con step-up TOTP, revocación y vencimiento a los 30 días.
 * Una empresa con dos ADMIN: A (con 2FA y secreto conocido) y B (sin 2FA).
 */

const RUN = `${Date.now()}_${process.pid}`;
const PW = 'Clave-Correcta-123!';
const TZ = 'America/Managua';
const DAY = 86_400_000;
const PATH = '/api/dot-connector/proposals';
const USED_MSG = 'Código inválido o ya usado; espera el siguiente código';
const AVISO_SIN_2FA = 'Activa la verificación en dos pasos para proponer decisiones';
const WEB = 'https://web.test';
const LINK_PREFIX = `${WEB}/configuracion/asistente-ia/propuestas?p=`;
const DECISION_TOOLS = ['estado_propuesta', 'proponer_decision_horas_extra', 'proponer_decision_permiso'];

const ENV: Record<string, string> = {
    DOT_CONNECTOR_ENABLED: 'true',
    PUBLIC_BASE_URL: BASE,
    CLIENT_URL: WEB,
    DOT_REDIRECT_URI_ALLOWLIST: REDIRECT,
    DOT_CONNECTOR_ENC_KEY: Buffer.alloc(32, 11).toString('base64'),
    DOT_CIMD_HOST_ALLOWLIST: '',
    DOT_REFRESH_GRACE_SECONDS: '60',
    PLATFORM_TENANCY_MODE: 'multi',
    PLATFORM_ADMIN_COMPANY_ID: '',
};
const savedEnv: Record<string, string | undefined> = {};

let app: Express;
let handle: DotConnectorHandle | null = null;

interface Seed {
    companyId: number; branchId: number; leaveTypeId: number; employeeId: number;
    a: { id: number; username: string; secret: string; codes: string[] };
    b: { id: number; username: string };
}
let S: Seed;

async function seed(): Promise<Seed> {
    const tag = RUN;
    const company = await prisma.company.create({ data: { name: `DOT_E2E_DEC_${tag}`, active: true } });
    const companyId = company.id;
    await prisma.setting.create({ data: { companyId, name: `${companyId}_timezone`, value: TZ } });
    SettingService.clearTimezoneCache(companyId);
    const perms = ['hr.workforce.approve', 'hr.workforce.read'];
    for (const name of perms) {
        await prisma.permission.upsert({ where: { name }, update: {}, create: { name, description: name } });
    }
    const adminRole = await prisma.role.create({ data: { name: 'ADMIN', companyId, permissions: { connect: perms.map(name => ({ name })) } } });
    const waiter = await prisma.role.create({ data: { name: 'MESERO', companyId } });
    const branch = await prisma.branch.create({ data: { companyId, name: 'Sucursal E2E', code: `S${tag}` } });
    const hash = await bcrypt.hash(PW, 4);
    const base = { password: hash, companyId, status: 'ACTIVE' as const, mustChangePassword: false, passwordChangedAt: new Date() };
    const employee = await prisma.user.create({
        data: { ...base, name: 'Empleado E2E', email: `dot_dec_e2e_emp_${tag}@example.test`, username: `dot_dec_e2e_emp_${tag}`, roleId: waiter.id, branchId: branch.id },
    });
    const leaveType = await prisma.leaveType.create({ data: { companyId, code: `VAC${tag}`, name: 'Vacaciones', balanceTracked: true, unit: 'DAYS' } });
    const balance = await prisma.vacationBalance.create({
        data: { companyId, userId: employee.id, leaveTypeId: leaveType.id, scopeKey: `LEAVE_TYPE:${leaveType.id}`, unit: 'DAYS', asOf: new Date('2026-01-01T00:00:00Z') },
    });
    await prisma.vacationLedgerEntry.create({
        data: {
            companyId, balanceId: balance.id, userId: employee.id, effectiveDate: new Date('2026-01-01T00:00:00Z'), amount: 5, unit: 'DAYS',
            type: 'ACCRUAL', reason: 'Saldo inicial', reference: `ACC-${tag}`, resultingBalance: 5,
        },
    });
    const secret = generateSecret();
    const codes = Array.from({ length: 4 }, (_, i) => `rc${i}x${tag.replace(/_/g, '')}`.toLowerCase());
    const a = await prisma.user.create({
        data: {
            ...base, name: 'Admin A', email: `dot_dec_e2e_a_${tag}@example.test`, username: `dot_dec_e2e_a_${tag}`, roleId: adminRole.id,
            twoFactorEnabled: true, twoFactorSecret: secret, twoFactorRecoveryCodes: await Promise.all(codes.map(c => bcrypt.hash(c, 4))),
        },
    });
    const b = await prisma.user.create({
        data: { ...base, name: 'Admin B', email: `dot_dec_e2e_b_${tag}@example.test`, username: `dot_dec_e2e_b_${tag}`, roleId: adminRole.id },
    });
    return {
        companyId, branchId: branch.id, leaveTypeId: leaveType.id, employeeId: employee.id,
        a: { id: a.id, username: a.username, secret, codes }, b: { id: b.id, username: b.username },
    };
}

let seqDay = 0;
const nextDay = () => { seqDay += 1; return new Date(Date.UTC(2026, 5, 1) + seqDay * 7 * DAY); };

async function newOvertime(): Promise<number> {
    const date = nextDay();
    const summary = await prisma.attendanceDailySummary.create({
        data: {
            companyId: S.companyId, userId: S.employeeId, branchId: S.branchId, scopeKey: `BRANCH:${S.branchId}`, date, timezone: TZ,
            candidateOvertimeMinutes: 120, sourceRevision: 1,
        },
    });
    const r = await prisma.overtimeRequest.create({
        data: {
            companyId: S.companyId, userId: S.employeeId, date, dailySummaryId: summary.id, candidateMinutes: 120, summarySourceRevision: 1,
            requestedMinutes: 60, reason: 'Se quedó a cerrar la caja', status: 'PENDING', requestedById: S.employeeId,
        },
    });
    return r.id;
}

async function newLeave(): Promise<number> {
    const start = nextDay();
    const r = await prisma.leaveRequest.create({
        data: {
            companyId: S.companyId, userId: S.employeeId, branchId: S.branchId, leaveTypeId: S.leaveTypeId, startDate: start, endDate: start,
            fraction: 'FULL_DAY', requestedAmount: 1, balanceUnit: 'DAYS', reason: 'Trámite personal', status: 'PENDING',
            requestedById: S.employeeId, submittedAt: new Date(),
        },
    });
    return r.id;
}

const grantOf = (familyId: string) => prisma.oAuthGrant.findUniqueOrThrow({ where: { familyId } });
const audits = (action: string, entityId?: number) =>
    prisma.auditLog.count({ where: { companyId: S.companyId, action: action as never, ...(entityId !== undefined ? { entityId } : {}) } });
const familyOf = async (access: string) => {
    const { sha256Hex } = await import('../../../dot-connector/crypto');
    return (await prisma.oAuthToken.findUniqueOrThrow({ where: { tokenHash: sha256Hex(access) } })).familyId;
};
const preAuth = (userId: number) => createPreAuth({ userId, companyId: S.companyId }, new Date(Date.now() - 1000));
const toolNames = async (mcp: McpHttpClient) =>
    ((await mcp.listTools()).response.result.tools as Array<{ name: string }>).map(t => t.name);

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
    expect(handle).not.toBeNull();
    S = await seed();
});

beforeEach(() => {
    jest.spyOn(console, 'log').mockImplementation(() => undefined);
    jest.spyOn(console, 'warn').mockImplementation(() => undefined);
    invalidatePermissionCache();
});

afterAll(async () => {
    handle?.stop();
    for (const [k, v] of Object.entries(savedEnv)) {
        if (v === undefined) delete process.env[k];
        else process.env[k] = v;
    }
    await prisma.$disconnect();
});

describe('flujo de decisión completo', () => {
    it('del consentimiento con 2FA a la confirmación en lote, la revocación y el vencimiento', async () => {
        const reg = await registerClient(app);
        expect(reg.status).toBe(201);
        const clientId = reg.body.client_id as string;
        const mcp = new McpHttpClient(app);
        const [rc1, rc2, rc3] = S.a.codes;

        // Conecta como A: /authorize nuevo + consentimiento con código de recuperación (no gasta pasos TOTP).
        async function connectA(fields: Record<string, string>, scope = 'dot:read') {
            await preAuth(S.a.id);
            const a = await openAuthorize(app, clientId, { scope });
            const consent = await submitConsent(app, a.form, { usuario: S.a.username, password: PW, ...fields });
            return { a, consent };
        }
        async function exchange(a: Awaited<ReturnType<typeof openAuthorize>>, consent: { headers: Record<string, string> }) {
            const tok = await tokenReq(app, codeBody(clientId, codeFrom(consent).code, a.verifier));
            expect(tok.status).toBe(200);
            return tok.body as { access_token: string; refresh_token: string; scope: string };
        }

        // 1. B (sin 2FA) pide decidir: aviso, casilla deshabilitada y ningún código emitido.
        await preAuth(S.b.id);
        const b = await openAuthorize(app, clientId);
        const noTwoFa = await submitConsent(app, b.form, { usuario: S.b.username, password: PW, codigo: '', decidir: '1' });
        expect(noTwoFa.status).toBe(200);
        expect(noTwoFa.text).toContain(AVISO_SIN_2FA);
        expect(noTwoFa.text).toMatch(/<input type="checkbox" name="decidir"[^>]*disabled/);
        expect(noTwoFa.headers.location).toBeUndefined();
        expect(await prisma.oAuthAuthorizationCode.count({ where: { companyId: S.companyId } })).toBe(0);

        // 2. A consiente sin `decidir` y con scope=dot:read: sin tools de propuesta.
        const first = await connectA({ codigo: rc1 });
        expect(first.consent.status).toBe(302);
        const t1 = await exchange(first.a, first.consent);
        expect(t1.scope).toBe('dot:read');
        mcp.useToken(t1.access_token);
        const names1 = await toolNames(mcp);
        expect(names1.some(n => n.startsWith('proponer_'))).toBe(false);
        expect(names1).not.toContain('estado_propuesta');

        // 3. Reconectar con reemplazar=1, decidir=1 y scope=dot:read: el canje trae ambos scopes.
        const second = await connectA({ codigo: rc2, reemplazar: '1', decidir: '1' });
        expect(second.consent.status).toBe(302);
        const t2 = await exchange(second.a, second.consent);
        expect(t2.scope).toBe('dot:read dot:hr.decide');
        expect((await grantOf(await familyOf(t1.access_token))).revokedReason).toBe('REEMPLAZADA');
        mcp.useToken(t2.access_token);
        expect(await toolNames(mcp)).toEqual(expect.arrayContaining(DECISION_TOOLS));

        // 4. Refresh con scope=dot:read: las tools de decisión siguen.
        const rotated = await tokenReq(app, refreshBody(clientId, t2.refresh_token, { scope: 'dot:read' }));
        expect(rotated.status).toBe(200);
        mcp.useToken(rotated.body.access_token);
        expect(await toolNames(mcp)).toEqual(expect.arrayContaining(DECISION_TOOLS));
        const familyId = await familyOf(rotated.body.access_token);
        expect((await grantOf(familyId)).scopes).toEqual(['dot:read', 'dot:hr.decide']);

        // 5. ver_solicitud → proponer horas extra: enlace de la app, idempotente, solicitud sin tocar.
        const ot = await newOvertime();
        const seen = await mcp.callTool('ver_solicitud', { tipo: 'HORAS_EXTRA', id: ot });
        expect(seen.response.result.isError).toBeFalsy();
        const args = { id: ot, decision: 'APROBAR', minutosAprobados: 60, motivo: 'Cumple el horario' };
        const p1 = await mcp.callTool('proponer_decision_horas_extra', args);
        expect(p1.response.result.isError).toBeFalsy();
        const d1 = p1.response.result.structuredContent;
        expect(d1.enlace.startsWith(LINK_PREFIX)).toBe(true);
        expect(d1).toMatchObject({ estado: 'pendiente', aplicada: false });
        const again = await mcp.callTool('proponer_decision_horas_extra', args);
        expect(again.response.result.structuredContent.enlace).toBe(d1.enlace);
        expect(again.response.result.structuredContent.propuestaId).toBe(d1.propuestaId);
        expect(await prisma.overtimeRequest.findUniqueOrThrow({ where: { id: ot } })).toMatchObject({ status: 'PENDING', decidedById: null });

        // 6. Proponer un permiso.
        const lv = await newLeave();
        const p2 = await mcp.callTool('proponer_decision_permiso', { id: lv, decision: 'APROBAR', motivo: 'Hay cobertura' });
        expect(p2.response.result.isError).toBeFalsy();
        const idOt = d1.propuestaId as number;
        const idLv = p2.response.result.structuredContent.propuestaId as number;
        expect(idLv).not.toBe(idOt);
        expect(await audits('DOT_DECISION_PROPOSED')).toBe(2);

        // 7. Login web con TOTP fijo en T (consume ese paso) y lista con resumen y detalle.
        const T = Date.now();
        let session!: WebSession;
        let restore = withClock(T);
        try {
            const code = await totp(S.a.secret, T);
            session = await webLogin(app, S.a.username, PW, code);
            const list = await session.agent.get(PATH);
            expect(list.status).toBe(200);
            const pend = (list.body.propuestas as any[]).filter(p => p.estado === 'pendiente');
            expect(pend.map(p => p.id).sort()).toEqual([idOt, idLv].sort());
            for (const p of pend) {
                expect(p.resumen).toEqual(expect.objectContaining({ empleado: 'Empleado E2E' }));
                expect(p.detalle).toEqual(expect.objectContaining({ solicitud: expect.any(Object) }));
            }
            // El mismo código del login ya no sirve como step-up.
            const used = await session.agent.post(`${PATH}/confirm`).set('X-CSRF-Token', session.csrf).send({ ids: [idOt, idLv], codigo: code });
            expect(used.status).toBe(401);
            expect(used.body.message).toBe(USED_MSG);
            expect(await prisma.overtimeRequest.findUniqueOrThrow({ where: { id: ot } })).toMatchObject({ status: 'PENDING' });
        } finally {
            restore();
        }

        restore = withClock(T + 30_000);
        try {
            const code = await totp(S.a.secret, T + 30_000);
            const res = await session.agent.post(`${PATH}/confirm`).set('X-CSRF-Token', session.csrf).send({ ids: [idOt, idLv], codigo: code });
            expect(res.status).toBe(200);
            expect(res.body.resultados).toEqual([
                { id: idOt, resultado: 'confirmada', mensaje: null },
                { id: idLv, resultado: 'confirmada', mensaje: null },
            ]);
        } finally {
            restore();
        }
        expect(await prisma.overtimeRequest.findUniqueOrThrow({ where: { id: ot } })).toMatchObject({ status: 'APPROVED', decidedById: S.a.id });
        expect(await prisma.leaveRequest.findUniqueOrThrow({ where: { id: lv } })).toMatchObject({ status: 'APPROVED' });
        expect(await audits('DOT_DECISION_PROPOSED')).toBe(2);
        expect(await audits('DOT_DECISION_CONFIRMED')).toBe(2);
        for (const [entityType, entityId] of [['OvertimeRequest', ot], ['LeaveRequest', lv]] as const) {
            const upd = await prisma.auditLog.findMany({ where: { companyId: S.companyId, action: 'UPDATE', entityType, entityId } });
            expect(upd).toHaveLength(1);
            expect(upd[0].details).toMatchObject({ via: 'dot' });
        }
        const status = await mcp.callTool('estado_propuesta');
        const estados = (status.response.result.structuredContent.propuestas as any[])
            .filter(p => [idOt, idLv].includes(p.propuestaId)).map(p => p.estado);
        expect(estados).toEqual(['confirmada', 'confirmada']);

        // 8. Una propuesta nueva y revocar: queda cancelada con el mensaje canónico.
        const ot2 = await newOvertime();
        const p3 = await mcp.callTool('proponer_decision_horas_extra', { id: ot2, decision: 'RECHAZAR', motivo: 'Sin justificación' });
        expect(p3.response.result.isError).toBeFalsy();
        const id3 = p3.response.result.structuredContent.propuestaId as number;
        const rev = await session.agent.post('/api/dot-connector/revoke').set('X-CSRF-Token', session.csrf).send({});
        expect(rev.status).toBe(200);
        const after = await session.agent.get(PATH);
        expect(after.body.propuestas.find((p: any) => p.id === id3)).toMatchObject({
            estado: 'cancelada', mensajeCierre: CLOSED_MESSAGES.CONEXION_REVOCADA, resumen: null, detalle: null,
        });

        // 9. Reconectar con decisión y pasar 30 días + 1 s: el refresh falla y la familia queda VENCIDA.
        const third = await connectA({ codigo: rc3, decidir: '1' });
        expect(third.consent.status).toBe(302);
        const t3 = await exchange(third.a, third.consent);
        expect(t3.scope).toBe('dot:read dot:hr.decide');
        const fam3 = await familyOf(t3.access_token);
        // `withClock` solo fija `Date.now`; el reloj del conector es `new Date()`. Pasan 30 días + 1 s moviendo
        // hacia atrás el reloj de la familia (equivale a lo mismo para `familyExpiresAt <= now`).
        const born = (await grantOf(fam3)).familyExpiresAt!;
        expect(born.getTime() - Date.now()).toBeGreaterThan(29 * DAY);
        await prisma.oAuthGrant.update({ where: { familyId: fam3 }, data: { familyExpiresAt: new Date(Date.now() - 1000) } });
        const old = await tokenReq(app, refreshBody(clientId, t3.refresh_token));
        expect(old.status).toBe(400);
        expect(old.body.error).toBe('invalid_grant');
        expect((await grantOf(fam3)).revokedReason).toBe('VENCIDA');
        const st = await session.agent.get('/api/dot-connector/status');
        expect(st.status).toBe(200);
        expect(st.body.avisos).toEqual(expect.arrayContaining([expect.objectContaining({ tipo: 'CONEXION_VENCIDA' })]));
    });
});
