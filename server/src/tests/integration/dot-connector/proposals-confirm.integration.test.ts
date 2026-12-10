import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, jest } from '@jest/globals';
import bcrypt from 'bcryptjs';
import { randomUUID } from 'node:crypto';
import request from 'supertest';
import type { Express } from 'express';
import { generateSecret } from 'otplib';
import prisma from '../../../utils/prisma';
import { invalidatePermissionCache } from '../../../middlewares/auth';
import { SettingsScopeService } from '../../../services/settings-scope.service';
import { HrWorkforceError } from '../../../services/hr-workforce.service';
import { revokeDotGrantsForUser } from '../../../dot-connector/revocation';
import { CLOSED_MESSAGES } from '../../../dot-connector/proposals/cancel';
import { proposalFingerprint } from '../../../dot-connector/proposals/repo';
import { MOTIVO_PREFIX } from '../../../dot-connector/constants';
import type { DotConnectorHandle } from '../../../dot-connector';
import { BASE, REDIRECT, totp, webLogin, withClock, type WebSession } from './helpers';

/**
 * API web de propuestas con step-up 2FA sobre la app real (`app.ts`) y la BD de
 * integración. Empresa A: U1 (proponente), U2 (otro ADMIN), con 2FA de secreto
 * conocido y códigos de recuperación conocidos; empresa B: un ADMIN ajeno;
 * empresa C: un ADMIN sin `hr.workforce.approve`.
 *
 * `applyOvertimeDecision`/`applyLeaveDecision` pasan por un gancho (`hook`) que,
 * sin configurar, llama a las reales. El caso de `ownerWide` (un usuario que pasa
 * `requireRole` sin ser company-wide) no es alcanzable con una sesión real: lo
 * cubre `proposal-routes.test.ts`; el conector apagado (404) también.
 */

// swc no sube `jest.mock` por encima de los `import` estáticos: el controlador solo se carga después, con `require`.
type Real = (...a: any[]) => Promise<unknown>;
const hook: {
    overtime?: (real: Real, ...a: any[]) => Promise<unknown>;
    leave?: (real: Real, ...a: any[]) => Promise<unknown>;
} = {};
jest.mock('../../../controllers/hr-workforce.controller', () => {
    const actual = jest.requireActual('../../../controllers/hr-workforce.controller') as typeof import('../../../controllers/hr-workforce.controller');
    return {
        ...actual,
        applyOvertimeDecision: (...a: any[]) => hook.overtime
            ? hook.overtime(actual.applyOvertimeDecision as Real, ...a)
            : (actual.applyOvertimeDecision as Real)(...a),
        applyLeaveDecision: (...a: any[]) => hook.leave
            ? hook.leave(actual.applyLeaveDecision as Real, ...a)
            : (actual.applyLeaveDecision as Real)(...a),
    };
});

// Igual para el cierre de propuestas: sin configurar llama al real; las pruebas de M6 le inyectan fallos.
const closeHook: { fn?: (real: Real, ...a: any[]) => Promise<unknown> } = {};
jest.mock('../../../dot-connector/proposals/repo', () => {
    const actual = jest.requireActual('../../../dot-connector/proposals/repo') as typeof import('../../../dot-connector/proposals/repo');
    return {
        ...actual,
        closeProposal: (...a: any[]) => closeHook.fn
            ? closeHook.fn(actual.closeProposal as Real, ...a)
            : (actual.closeProposal as Real)(...a),
    };
});

const RUN = `${Date.now()}_${process.pid}`;
const PW = 'Clave-Correcta-123!';
const CLIENT = `dot-prop-${RUN}`;
const DAY = 86_400_000;
const PATH = '/api/dot-connector/proposals';
const USED_MSG = 'Código inválido o ya usado; espera el siguiente código';

const ENV: Record<string, string> = {
    DOT_CONNECTOR_ENABLED: 'true',
    PUBLIC_BASE_URL: BASE,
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
let passwordHash = '';
let seq = 0;
let seqDay = 0;

interface Company {
    companyId: number; branchId: number; adminRoleId: number; leaveTypeId: number;
    employeeId: number; employee2Id: number; employeeName: string;
}
interface Actor {
    companyId: number; userId: number; username: string; secret: string; familyId: string;
    codes: string[]; used: number; session?: WebSession;
}

/** Códigos de recuperación conocidos: el siguiente sin gastar. */
const nextCode = (a: Actor) => a.codes[a.used++];

async function seedCompany(mark: string, withApprove = true): Promise<Company> {
    seq += 1;
    const tag = `${RUN}_${seq}`;
    const company = await prisma.company.create({ data: { name: `DOT_PROP_${mark}_${tag}`, active: true } });
    const companyId = company.id;
    await prisma.permission.upsert({ where: { name: 'hr.workforce.approve' }, update: {}, create: { name: 'hr.workforce.approve', description: 'aprobar' } });
    const adminRole = await prisma.role.create({
        data: { name: 'ADMIN', companyId, ...(withApprove ? { permissions: { connect: [{ name: 'hr.workforce.approve' }] } } : {}) },
    });
    const waiter = await prisma.role.create({ data: { name: 'MESERO', companyId } });
    const branch = await prisma.branch.create({ data: { companyId, name: `Sucursal ${mark}`, code: `S${tag}` } });
    const mkEmployee = (n: number) => prisma.user.create({
        data: {
            name: `Empleado ${mark} ${n}`, email: `dot_prop_emp${n}_${tag}@example.test`, username: `dot_prop_emp${n}_${tag}`, password: 'x',
            roleId: waiter.id, companyId, branchId: branch.id, status: 'ACTIVE', mustChangePassword: false, passwordChangedAt: new Date(),
        },
    });
    const e1 = await mkEmployee(1);
    const e2 = await mkEmployee(2);
    const leaveType = await prisma.leaveType.create({ data: { companyId, code: `VAC${tag}`, name: 'Vacaciones', balanceTracked: true, unit: 'DAYS' } });
    // Saldo de 5 días para el empleado 1; el empleado 2 no tiene asiento (saldo 0).
    const balance = await prisma.vacationBalance.create({
        data: { companyId, userId: e1.id, leaveTypeId: leaveType.id, scopeKey: `LEAVE_TYPE:${leaveType.id}`, unit: 'DAYS', asOf: new Date('2026-01-01T00:00:00Z') },
    });
    await prisma.vacationLedgerEntry.create({
        data: {
            companyId, balanceId: balance.id, userId: e1.id, effectiveDate: new Date('2026-01-01T00:00:00Z'), amount: 5, unit: 'DAYS',
            type: 'ACCRUAL', reason: 'Saldo inicial', reference: `ACC-${tag}`, resultingBalance: 5,
        },
    });
    return {
        companyId, branchId: branch.id, adminRoleId: adminRole.id, leaveTypeId: leaveType.id,
        employeeId: e1.id, employee2Id: e2.id, employeeName: e1.name,
    };
}

async function seedActor(c: Company, mark: string): Promise<Actor> {
    seq += 1;
    const tag = `${RUN}_${seq}`;
    const secret = generateSecret();
    const codes = Array.from({ length: 16 }, (_, i) => `r${String(i).padStart(2, '0')}x${tag.replace(/_/g, '')}`.toLowerCase());
    const user = await prisma.user.create({
        data: {
            name: `Admin ${mark}`, email: `dot_prop_adm_${tag}@example.test`, username: `dot_prop_adm_${tag}`, password: passwordHash,
            roleId: c.adminRoleId, companyId: c.companyId, status: 'ACTIVE', mustChangePassword: false, passwordChangedAt: new Date(),
            twoFactorEnabled: true, twoFactorSecret: secret,
            twoFactorRecoveryCodes: await Promise.all(codes.map(x => bcrypt.hash(x, 4))),
        },
    });
    const familyId = randomUUID();
    await prisma.oAuthGrant.create({
        data: {
            familyId, clientId: CLIENT, userId: user.id, companyId: c.companyId, scopes: ['dot:read', 'dot:hr.decide'],
            resource: 'https://dot.test/mcp', authStamp: 'a'.repeat(64), familyExpiresAt: new Date(Date.now() + 30 * DAY),
        },
    });
    return { companyId: c.companyId, userId: user.id, username: user.username, secret, familyId, codes, used: 0 };
}

/**
 * Sesión web con cookie y CSRF. El login usa un TOTP con el reloj fijo (una vez por usuario): así un cambio de
 * paso de 30 s entre generar y verificar no lo vuelve intermitente. `AuthService.login` no admite códigos de
 * recuperación porque `validateCode` lanza con un token que no tiene 6 dígitos.
 */
async function sessionOf(a: Actor): Promise<WebSession> {
    if (!a.session) {
        const T = Date.now();
        const restore = withClock(T);
        try {
            a.session = await webLogin(app, a.username, PW, await totp(a.secret, T));
        } finally {
            restore();
        }
    }
    return a.session;
}

const post = (s: WebSession, route: 'confirm' | 'decline', body: unknown, withCsrf = true) => {
    const r = s.agent.post(`${PATH}/${route}`);
    return (withCsrf ? r.set('X-CSRF-Token', s.csrf) : r).send(body as object);
};
const confirm = (s: WebSession, ids: unknown, codigo: unknown) => post(s, 'confirm', { ids, codigo });
const decline = (s: WebSession, ids: unknown, codigo: unknown) => post(s, 'decline', { ids, codigo });

const nextDay = () => { seqDay += 1; return new Date(Date.UTC(2026, 2, 1) + seqDay * DAY); };

/** Horas extra pendientes del empleado 1, con resumen diario vigente (candidato 120 min). */
async function newOvertime(c: Company, over: { requestedMinutes?: number; reason?: string; date?: Date } = {}): Promise<number> {
    const date = over.date ?? nextDay();
    const userId = c.employeeId;
    const summary = await prisma.attendanceDailySummary.create({
        data: {
            companyId: c.companyId, userId, branchId: c.branchId, scopeKey: `BRANCH:${c.branchId}`, date, timezone: 'America/Managua',
            candidateOvertimeMinutes: 120, sourceRevision: 1,
        },
    });
    const r = await prisma.overtimeRequest.create({
        data: {
            companyId: c.companyId, userId, date, dailySummaryId: summary.id, candidateMinutes: 120, summarySourceRevision: 1,
            requestedMinutes: over.requestedMinutes ?? 60, reason: over.reason ?? 'Se quedó a cerrar la caja', status: 'PENDING', requestedById: userId,
        },
    });
    return r.id;
}

async function newLeave(c: Company, over: { employeeId?: number; days?: number; reason?: string } = {}): Promise<number> {
    const start = nextDay();
    const end = new Date(start.getTime() + ((over.days ?? 1) - 1) * DAY);
    const userId = over.employeeId ?? c.employeeId;
    seqDay += 5; // separa los rangos de permisos consecutivos
    const r = await prisma.leaveRequest.create({
        data: {
            companyId: c.companyId, userId, branchId: c.branchId, leaveTypeId: c.leaveTypeId, startDate: start, endDate: end,
            fraction: 'FULL_DAY', requestedAmount: over.days ?? 1, balanceUnit: 'DAYS', reason: over.reason ?? 'Trámite personal',
            status: 'PENDING', requestedById: userId, submittedAt: new Date(),
        },
    });
    return r.id;
}

interface PropOver {
    decision?: 'APPROVED' | 'REJECTED'; approvedMinutes?: number | null; reason?: string; expiresAt?: Date; status?: 'PENDING_CONFIRMATION' | 'DECLINED';
}
async function newProposal(a: Actor, kind: 'OVERTIME' | 'LEAVE', requestId: number, over: PropOver = {}) {
    const decision = over.decision ?? 'APPROVED';
    const approvedMinutes = over.approvedMinutes ?? null;
    const reason = over.reason ?? 'Cumple el horario';
    const closed = over.status !== undefined && over.status !== 'PENDING_CONFIRMATION';
    return prisma.dotDecisionProposal.create({
        data: {
            companyId: a.companyId, userId: a.userId, familyId: a.familyId, clientId: CLIENT, kind, requestId, decision, approvedMinutes, reason,
            fingerprint: proposalFingerprint(kind, requestId, decision, approvedMinutes, reason),
            pendingKey: closed ? null : `${a.userId}:${kind}:${requestId}`,
            status: over.status ?? 'PENDING_CONFIRMATION',
            expiresAt: over.expiresAt ?? new Date(Date.now() + DAY),
            ...(closed ? { closedAt: new Date() } : {}),
        },
    });
}

const proposalRow = (id: number) => prisma.dotDecisionProposal.findUniqueOrThrow({ where: { id } });
const overtimeRow = (id: number) => prisma.overtimeRequest.findUniqueOrThrow({ where: { id } });
const leaveRow = (id: number) => prisma.leaveRequest.findUniqueOrThrow({ where: { id } });
const audits = (companyId: number, action: string, entityId?: number) =>
    prisma.auditLog.count({ where: { companyId, action: action as never, ...(entityId !== undefined ? { entityId } : {}) } });
const updatesOf = (companyId: number, entityType: string, entityId: number) =>
    prisma.auditLog.findMany({ where: { companyId, action: 'UPDATE', entityType, entityId } });
const stillPending = async (id: number) => {
    expect(await proposalRow(id)).toMatchObject({ status: 'PENDING_CONFIRMATION', applyingAt: null, closedAt: null });
};

let A: Company;
let B: Company;
let C: Company;
let U1: Actor;
let U2: Actor;
let UB: Actor;
let UC: Actor;
let logs: string[] = [];

beforeAll(async () => {
    for (const [k, v] of Object.entries(ENV)) {
        savedEnv[k] = process.env[k];
        process.env[k] = v;
    }
    // `app.ts` lee DOT_CONNECTOR_ENABLED al cargarse: se pide después de fijar el entorno.
    const mod = require('../../../app') as typeof import('../../../app');
    app = mod.default;
    handle = mod.dotConnector;
    expect(handle).not.toBeNull();
    passwordHash = await bcrypt.hash(PW, 4);
    A = await seedCompany('A');
    B = await seedCompany('B');
    C = await seedCompany('C', false);
    U1 = await seedActor(A, 'U1');
    U2 = await seedActor(A, 'U2');
    UB = await seedActor(B, 'B');
    UC = await seedActor(C, 'C');
});

beforeEach(async () => {
    logs = [];
    const capture = (...a: unknown[]) => { logs.push(a.map(x => (typeof x === 'string' ? x : JSON.stringify(x))).join(' ')); };
    jest.spyOn(console, 'log').mockImplementation(capture);
    jest.spyOn(console, 'warn').mockImplementation(capture);
    jest.spyOn(console, 'error').mockImplementation(capture);
    invalidatePermissionCache();
    // Los contadores de step-up de pruebas anteriores no pasan a la siguiente.
    await prisma.loginAttempt.deleteMany({ where: { userId: { in: [U1.userId, U2.userId, UB.userId, UC.userId] } } });
});

afterEach(() => {
    hook.overtime = undefined;
    hook.leave = undefined;
    closeHook.fn = undefined;
    jest.restoreAllMocks();
});

afterAll(async () => {
    handle?.stop();
    for (const [k, v] of Object.entries(savedEnv)) {
        if (v === undefined) delete process.env[k];
        else process.env[k] = v;
    }
    await prisma.$disconnect();
});

describe('autenticación y formato', () => {
    it('sin CSRF → 403 y la propuesta sigue pendiente', async () => {
        const s = await sessionOf(U1);
        const p = await newProposal(U1, 'OVERTIME', await newOvertime(A));
        const res = await post(s, 'confirm', { ids: [p.id], codigo: nextCode(U1) }, false);
        expect(res.status).toBe(403);
        await stillPending(p.id);
    });

    it('sin sesión → 401', async () => {
        expect((await request(app).get(PATH)).status).toBe(401);
        const agent = request.agent(app);
        const anon = await agent.get('/api/health');
        const csrf = String(anon.headers['x-csrf-token'] ?? 'x');
        const res = await agent.post(`${PATH}/confirm`).set('X-CSRF-Token', csrf).send({ ids: [1], codigo: '123456' });
        expect(res.status).toBe(401);
    });

    it('confirm sin codigo → 400 y sigue pendiente, sin contar intento', async () => {
        const s = await sessionOf(U1);
        const p = await newProposal(U1, 'OVERTIME', await newOvertime(A));
        const res = await post(s, 'confirm', { ids: [p.id] });
        expect(res.status).toBe(400);
        await stillPending(p.id);
        expect(await prisma.loginAttempt.count({ where: { userId: U1.userId } })).toBe(0);
    });

    it('ids de 21 elementos o mal formados → 400 sin gastar el código ni contar intentos', async () => {
        const s = await sessionOf(U1);
        const code = nextCode(U1);
        const bad: unknown[] = [
            Array.from({ length: 21 }, (_, i) => i + 1), [], ['5'], [null], [1.5], [0], [-3], [true], [[3]], 'abc', 7, [2147483648],
        ];
        for (const ids of bad) {
            const res = await confirm(s, ids, code);
            expect(res.status).toBe(400);
        }
        expect(await prisma.loginAttempt.count({ where: { userId: U1.userId } })).toBe(0);
        // El código sigue sin gastar: la misma petición bien formada lo acepta.
        const ok = await confirm(s, [2_000_000_000], code);
        expect(ok.status).toBe(200);
        expect(ok.body.resultados).toEqual([{ id: 2_000_000_000, resultado: 'no_encontrada', mensaje: 'Propuesta no encontrada' }]);
    });

    it('ids repetidos se procesan una sola vez, en el orden dado', async () => {
        const s = await sessionOf(U1);
        const p1 = await newProposal(U1, 'OVERTIME', await newOvertime(A));
        const p2 = await newProposal(U1, 'OVERTIME', await newOvertime(A));
        const res = await decline(s, [p2.id, p1.id, p2.id], nextCode(U1));
        expect(res.status).toBe(200);
        expect(res.body.resultados.map((r: { id: number }) => r.id)).toEqual([p2.id, p1.id]);
    });
});

describe('GET /proposals', () => {
    it('no cambia nada: una vencida sigue PENDING_CONFIRMATION en BD y se muestra vencida', async () => {
        const a = await seedActor(A, 'GET');
        const s = await sessionOf(a);
        const p = await newProposal(a, 'OVERTIME', await newOvertime(A), { expiresAt: new Date(Date.now() - 60_000) });
        const before = await audits(A.companyId, 'DOT_DECISION_EXPIRED');
        const res = await s.agent.get(PATH);
        expect(res.status).toBe(200);
        expect(res.body.propuestas).toEqual([expect.objectContaining({ id: p.id, estado: 'vencida', resumen: null, detalle: null })]);
        expect(await proposalRow(p.id)).toMatchObject({ status: 'PENDING_CONFIRMATION', closedAt: null });
        expect(await audits(A.companyId, 'DOT_DECISION_EXPIRED')).toBe(before);
    });

    it('devuelve resumen y detalle solo en pendientes; en cerradas ambos null; solo las del usuario', async () => {
        const a = await seedActor(A, 'GET2');
        const s = await sessionOf(a);
        const ot = await newOvertime(A, { requestedMinutes: 90, reason: 'Inventario' });
        const lv = await newLeave(A, { days: 3, reason: 'Viaje' });
        const pOt = await newProposal(a, 'OVERTIME', ot, { approvedMinutes: 45, reason: 'Aprobado por cobertura' });
        const pLv = await newProposal(a, 'LEAVE', lv);
        const done = await newProposal(a, 'OVERTIME', await newOvertime(A), { status: 'DECLINED' });
        await newProposal(U2, 'OVERTIME', await newOvertime(A));
        const res = await s.agent.get(PATH);
        expect(res.status).toBe(200);
        const byId = new Map<number, any>(res.body.propuestas.map((p: any) => [p.id, p]));
        expect([...byId.keys()].sort()).toEqual([pOt.id, pLv.id, done.id].sort());
        expect(byId.get(pOt.id)).toMatchObject({
            estado: 'pendiente', tipo: 'HORAS_EXTRA', decision: 'APROBAR', minutosAprobados: 45,
            resumen: { empleado: A.employeeName, minutos: 45, dias: null },
            detalle: {
                motivoDecision: 'Aprobado por cobertura',
                solicitud: { id: ot, estadoActual: 'PENDING', empleado: A.employeeName, sucursal: 'Sucursal A', minutosSolicitados: 90, motivoEmpleado: 'Inventario' },
            },
        });
        expect(byId.get(pLv.id)).toMatchObject({
            estado: 'pendiente', tipo: 'PERMISO',
            resumen: { empleado: A.employeeName, minutos: null, dias: 3 },
            detalle: { solicitud: { id: lv, cantidad: 3, unidad: 'DAYS', tipoPermiso: 'Vacaciones', motivoEmpleado: 'Viaje', sucursal: 'Sucursal A' } },
        });
        expect(byId.get(done.id)).toMatchObject({ estado: 'descartada', resumen: null, detalle: null });
        expect(byId.get(done.id).cerradaEn).toEqual(expect.any(String));
    });
});

describe('step-up', () => {
    it('código inválido → 401, DOT_STEP_UP_FAILED y sigue pendiente', async () => {
        const s = await sessionOf(U1);
        const p = await newProposal(U1, 'OVERTIME', await newOvertime(A));
        const before = await audits(A.companyId, 'DOT_STEP_UP_FAILED');
        const res = await confirm(s, [p.id], '000000');
        expect(res.status).toBe(401);
        expect(res.body).toMatchObject({ code: 'STEP_UP_INVALIDO', message: USED_MSG });
        expect(await audits(A.companyId, 'DOT_STEP_UP_FAILED')).toBe(before + 1);
        await stillPending(p.id);
        const rows = await prisma.loginAttempt.findMany({ where: { userId: U1.userId }, select: { ipKey: true, failedCount: true } });
        expect(rows.every(r => r.ipKey.startsWith('dot-stepup:'))).toBe(true);
        expect(rows.map(r => r.failedCount)).toEqual([1, 1]);
    });

    it('código ya usado en el login → 401 y nada reclamado', async () => {
        const a = await seedActor(A, 'TOTP1');
        const p = await newProposal(a, 'OVERTIME', await newOvertime(A));
        const T = Date.now();
        const restore = withClock(T);
        try {
            const code = await totp(a.secret, T);
            const s = await webLogin(app, a.username, PW, code);
            const res = await confirm(s, [p.id], code);
            expect(res.status).toBe(401);
            expect(res.body.code).toBe('STEP_UP_INVALIDO');
        } finally {
            restore();
        }
        await stillPending(p.id);
    });

    it('un TOTP de un paso posterior al del login confirma, y reutilizarlo en otra petición da 401', async () => {
        const a = await seedActor(A, 'TOTP2');
        const ot = await newOvertime(A);
        const p = await newProposal(a, 'OVERTIME', ot);
        const p2 = await newProposal(a, 'OVERTIME', await newOvertime(A));
        const T = Date.now();
        let restore = withClock(T);
        const s = await webLogin(app, a.username, PW, await totp(a.secret, T));
        restore();
        const T2 = T + 90_000;
        const code = await totp(a.secret, T2);
        restore = withClock(T2);
        try {
            const ok = await confirm(s, [p.id], code);
            expect(ok.status).toBe(200);
            expect(ok.body.resultados).toEqual([{ id: p.id, resultado: 'confirmada', mensaje: null }]);
            const replay = await confirm(s, [p2.id], code);
            expect(replay.status).toBe(401);
        } finally {
            restore();
        }
        expect((await overtimeRow(ot)).status).toBe('APPROVED');
        await stillPending(p2.id);
    });

    it('fallos de step-up hasta el bloqueo no impiden el login web: el 5.º da 429 y un login correcto después da 200', async () => {
        const a = await seedActor(A, 'LOCK');
        const s = await sessionOf(a);
        const p = await newProposal(a, 'OVERTIME', await newOvertime(A));
        // El intento se cuenta antes de validar: el 5.º alcanza el umbral y ya no se valida.
        for (let i = 0; i < 4; i += 1) {
            const res = await confirm(s, [p.id], '000000');
            expect(res.status).toBe(401);
        }
        expect((await confirm(s, [p.id], '000000')).status).toBe(429);
        const spare = nextCode(a);
        const blocked = await confirm(s, [p.id], spare);
        expect(blocked.status).toBe(429);
        expect(blocked.body).toMatchObject({ code: 'STEP_UP_BLOQUEADO', message: 'Demasiados intentos; espera unos minutos' });
        await stillPending(p.id);
        // El código no se gastó y el login web (fila '*') sigue libre: se entra con el TOTP de un paso posterior.
        const T2 = Date.now() + 120_000;
        const restore = withClock(T2);
        try {
            const again = await webLogin(app, a.username, PW, await totp(a.secret, T2));
            expect(again.csrf).toBeTruthy();
        } finally {
            restore();
        }
        expect((await confirm(s, [p.id], spare)).status).toBe(429);
        const locked = await prisma.loginAttempt.findMany({ where: { userId: a.userId, lockedUntil: { not: null } } });
        expect(locked.length).toBeGreaterThan(0);
        expect(locked.every(r => r.ipKey.startsWith('dot-stepup:'))).toBe(true);
    });

    it('login web con código de recuperación: acepta uno válido y rechaza el mismo reutilizado', async () => {
        const a = await seedActor(A, 'LOGINREC');
        const code = nextCode(a);
        const s = await webLogin(app, a.username, PW, code);
        expect(s.csrf).toBeTruthy();
        const reused = await request(app).post('/api/auth/login').send({ username: a.username, password: PW, twoFactorCode: code });
        expect(reused.status).toBe(401);
        expect(String(reused.headers['set-cookie'] ?? '')).not.toContain('auth_token=');
    });

    it('código de recuperación válido → confirma y el código queda consumido', async () => {
        const a = await seedActor(A, 'REC');
        const s = await sessionOf(a);
        const ot = await newOvertime(A);
        const p = await newProposal(a, 'OVERTIME', ot);
        const code = nextCode(a);
        const before = (await prisma.user.findUniqueOrThrow({ where: { id: a.userId } })).twoFactorRecoveryCodes as string[];
        const res = await confirm(s, [p.id], code);
        expect(res.status).toBe(200);
        expect(res.body.resultados[0].resultado).toBe('confirmada');
        const after = (await prisma.user.findUniqueOrThrow({ where: { id: a.userId } })).twoFactorRecoveryCodes as string[];
        expect(after.length).toBe(before.length - 1);
        const p2 = await newProposal(a, 'OVERTIME', await newOvertime(A));
        expect((await confirm(s, [p2.id], code)).status).toBe(401);
    });

    it('sin 2FA (lo desactivó tras tener la conexión) → GET, confirm y decline dan 403 REQUIERE_2FA y nada reclamado', async () => {
        const a = await seedActor(A, 'NO2FA');
        const s = await sessionOf(a);
        const p = await newProposal(a, 'OVERTIME', await newOvertime(A));
        await prisma.user.update({ where: { id: a.userId }, data: { twoFactorEnabled: false } });
        const msg = 'Activa la verificación en dos pasos para decidir propuestas del asistente';
        const g = await s.agent.get(PATH);
        expect(g.status).toBe(403);
        expect(g.body).toMatchObject({ code: 'REQUIERE_2FA', message: msg });
        for (const route of [confirm, decline]) {
            const res = await route(s, [p.id], nextCode(a));
            expect(res.status).toBe(403);
            expect(res.body).toMatchObject({ code: 'REQUIERE_2FA', message: msg });
        }
        await stillPending(p.id);
        expect(await prisma.loginAttempt.count({ where: { userId: a.userId } })).toBe(0);
    });
});

describe('permisos y aislamiento', () => {
    it('ADMIN sin hr.workforce.approve → 403 en GET, confirm y decline y sigue pendiente', async () => {
        const s = await sessionOf(UC);
        const p = await newProposal(UC, 'OVERTIME', await newOvertime(C));
        expect((await s.agent.get(PATH)).status).toBe(403);
        expect((await confirm(s, [p.id], nextCode(UC))).status).toBe(403);
        expect((await decline(s, [p.id], nextCode(UC))).status).toBe(403);
        await stillPending(p.id);
    });

    it('quitar el permiso a un ADMIN con sesión abierta lo bloquea (se comprueba en vivo)', async () => {
        const a = await seedActor(A, 'PERM');
        const s = await sessionOf(a);
        const p = await newProposal(a, 'OVERTIME', await newOvertime(A));
        await prisma.role.update({ where: { id: A.adminRoleId }, data: { permissions: { disconnect: [{ name: 'hr.workforce.approve' }] } } });
        invalidatePermissionCache();
        try {
            expect((await confirm(s, [p.id], nextCode(a))).status).toBe(403);
            await stillPending(p.id);
        } finally {
            await prisma.role.update({ where: { id: A.adminRoleId }, data: { permissions: { connect: [{ name: 'hr.workforce.approve' }] } } });
            invalidatePermissionCache();
        }
    });

    it('U2 con el id de la propuesta de U1 → no_encontrada y sigue pendiente; un usuario de B igual', async () => {
        const ot = await newOvertime(A);
        const p = await newProposal(U1, 'OVERTIME', ot);
        const r2 = await confirm(await sessionOf(U2), [p.id], nextCode(U2));
        expect(r2.status).toBe(200);
        expect(r2.body.resultados).toEqual([{ id: p.id, resultado: 'no_encontrada', mensaje: 'Propuesta no encontrada' }]);
        const rb = await decline(await sessionOf(UB), [p.id], nextCode(UB));
        expect(rb.body.resultados).toEqual([{ id: p.id, resultado: 'no_encontrada', mensaje: 'Propuesta no encontrada' }]);
        await stillPending(p.id);
        expect((await overtimeRow(ot)).status).toBe('PENDING');
    });
});

describe('confirmar', () => {
    it('APROBAR horas extra → APPROVED con minutos, motivo con prefijo, auditoría con via dot y DOT_DECISION_CONFIRMED', async () => {
        const a = await seedActor(A, 'OK1');
        const s = await sessionOf(a);
        const ot = await newOvertime(A, { requestedMinutes: 60 });
        const p = await newProposal(a, 'OVERTIME', ot, { approvedMinutes: 45, reason: 'Cumple el horario' });
        const res = await confirm(s, [p.id], nextCode(a));
        expect(res.status).toBe(200);
        expect(res.body.resultados).toEqual([{ id: p.id, resultado: 'confirmada', mensaje: null }]);
        expect(await overtimeRow(ot)).toMatchObject({
            status: 'APPROVED', approvedMinutes: 45, decidedById: a.userId, decisionReason: `${MOTIVO_PREFIX}Cumple el horario`,
        });
        const upd = await updatesOf(A.companyId, 'OvertimeRequest', ot);
        expect(upd).toHaveLength(1);
        expect(upd[0].userId).toBe(a.userId);
        expect(upd[0].details).toMatchObject({ via: 'dot', proposalId: p.id, transition: 'PENDING->APPROVED', approvedMinutes: 45 });
        expect(await audits(A.companyId, 'DOT_DECISION_CONFIRMED', p.id)).toBe(1);
        expect(await proposalRow(p.id)).toMatchObject({
            status: 'CONFIRMED', pendingKey: null, resultJson: { estadoFinal: 'APPROVED', minutosAprobados: 45 },
        });
    });

    it('APROBAR sin minutos aprobados usa los solicitados', async () => {
        const a = await seedActor(A, 'OK2');
        const s = await sessionOf(a);
        const ot = await newOvertime(A, { requestedMinutes: 50 });
        const p = await newProposal(a, 'OVERTIME', ot);
        expect((await confirm(s, [p.id], nextCode(a))).body.resultados[0].resultado).toBe('confirmada');
        expect(await overtimeRow(ot)).toMatchObject({ status: 'APPROVED', approvedMinutes: 50 });
        expect((await proposalRow(p.id)).resultJson).toEqual({ estadoFinal: 'APPROVED', minutosAprobados: 50 });
    });

    it('un permiso con saldo → APPROVED y asiento USAGE (vacaciones)', async () => {
        const a = await seedActor(A, 'OK3');
        const s = await sessionOf(a);
        const lv = await newLeave(A, { days: 2 });
        const p = await newProposal(a, 'LEAVE', lv);
        const res = await confirm(s, [p.id], nextCode(a));
        expect(res.body.resultados[0].resultado).toBe('confirmada');
        expect(await leaveRow(lv)).toMatchObject({ status: 'APPROVED', decidedById: a.userId, decisionReason: `${MOTIVO_PREFIX}Cumple el horario` });
        const usage = await prisma.vacationLedgerEntry.findMany({ where: { leaveRequestId: lv, type: 'USAGE' } });
        expect(usage).toHaveLength(1);
        expect(Number(usage[0].amount)).toBe(-2);
        const upd = await updatesOf(A.companyId, 'LeaveRequest', lv);
        expect(upd).toHaveLength(1);
        expect(upd[0].details).toMatchObject({ via: 'dot', proposalId: p.id });
    });

    it('RECHAZAR un permiso → REJECTED sin asiento', async () => {
        const a = await seedActor(A, 'OK4');
        const s = await sessionOf(a);
        const lv = await newLeave(A);
        const p = await newProposal(a, 'LEAVE', lv, { decision: 'REJECTED', reason: 'No hay cobertura' });
        const res = await confirm(s, [p.id], nextCode(a));
        expect(res.body.resultados[0].resultado).toBe('confirmada');
        expect(await leaveRow(lv)).toMatchObject({ status: 'REJECTED' });
        expect(await prisma.vacationLedgerEntry.count({ where: { leaveRequestId: lv } })).toBe(0);
        expect((await proposalRow(p.id)).resultJson).toEqual({ estadoFinal: 'REJECTED', minutosAprobados: null });
    });

    it('lote de 3 (horas extra, permiso e id ajeno) con un solo código → confirmada, confirmada, no_encontrada; otra pendiente fuera del lote no cambia', async () => {
        const a = await seedActor(A, 'LOTE');
        const s = await sessionOf(a);
        const pOt = await newProposal(a, 'OVERTIME', await newOvertime(A));
        const pLv = await newProposal(a, 'LEAVE', await newLeave(A));
        const outside = await newProposal(a, 'OVERTIME', await newOvertime(A));
        const foreign = await newProposal(U2, 'OVERTIME', await newOvertime(A));
        const res = await confirm(s, [pOt.id, pLv.id, foreign.id], nextCode(a));
        expect(res.status).toBe(200);
        expect(res.body.resultados.map((r: { resultado: string }) => r.resultado)).toEqual(['confirmada', 'confirmada', 'no_encontrada']);
        await stillPending(outside.id);
        await stillPending(foreign.id);
    });

    it('decidida en la web antes → CANCELLED YA_RESUELTA con el texto canónico y la solicitud no cambia', async () => {
        const a = await seedActor(A, 'WEB');
        const s = await sessionOf(a);
        const ot = await newOvertime(A);
        const p = await newProposal(a, 'OVERTIME', ot);
        await prisma.overtimeRequest.update({ where: { id: ot }, data: { status: 'APPROVED', approvedMinutes: 60, decidedById: U2.userId, decidedAt: new Date() } });
        const res = await confirm(s, [p.id], nextCode(a));
        expect(res.body.resultados).toEqual([{ id: p.id, resultado: 'cancelada', mensaje: CLOSED_MESSAGES.YA_RESUELTA }]);
        expect(await proposalRow(p.id)).toMatchObject({ status: 'CANCELLED', closedCode: 'YA_RESUELTA', closedMessage: CLOSED_MESSAGES.YA_RESUELTA });
        expect(await overtimeRow(ot)).toMatchObject({ status: 'APPROVED', decidedById: U2.userId });
        expect(await updatesOf(A.companyId, 'OvertimeRequest', ot)).toHaveLength(0);
    });

    it('U2 decide antes por su propia propuesta → la de U1 da YA_RESUELTA', async () => {
        const u1 = await seedActor(A, 'X1');
        const u2 = await seedActor(A, 'X2');
        const ot = await newOvertime(A);
        const p1 = await newProposal(u1, 'OVERTIME', ot);
        const p2 = await newProposal(u2, 'OVERTIME', ot);
        const r2 = await confirm(await sessionOf(u2), [p2.id], nextCode(u2));
        expect(r2.body.resultados[0].resultado).toBe('confirmada');
        const r1 = await confirm(await sessionOf(u1), [p1.id], nextCode(u1));
        expect(r1.body.resultados).toEqual([{ id: p1.id, resultado: 'cancelada', mensaje: CLOSED_MESSAGES.YA_RESUELTA }]);
        expect(await proposalRow(p1.id)).toMatchObject({ status: 'CANCELLED', closedCode: 'YA_RESUELTA' });
        expect((await overtimeRow(ot)).decidedById).toBe(u2.userId);
    });

    describe('conciliación tras un conflicto de CAS', () => {
        /** El propio usuario decide la solicitud por otra vía justo después del reclamo y la aplicación choca. */
        function decideElsewhereThenConflict(a: Actor, ot: number, approvedMinutes: number) {
            hook.overtime = async () => {
                await prisma.overtimeRequest.update({
                    where: { id: ot },
                    data: { status: 'APPROVED', approvedMinutes, decidedById: a.userId, decidedAt: new Date() },
                });
                throw new HrWorkforceError('La solicitud cambió concurrentemente', 409, 'HR_WORKFLOW_CAS_CONFLICT');
            };
        }

        it('reconcile con approvedMinutes distintos decididos por U1 en la web → YA_RESUELTA', async () => {
            const a = await seedActor(A, 'REC1');
            const s = await sessionOf(a);
            const ot = await newOvertime(A, { requestedMinutes: 60 });
            const p = await newProposal(a, 'OVERTIME', ot, { approvedMinutes: 45 });
            decideElsewhereThenConflict(a, ot, 30);
            const res = await confirm(s, [p.id], nextCode(a));
            expect(res.body.resultados).toEqual([{ id: p.id, resultado: 'cancelada', mensaje: CLOSED_MESSAGES.YA_RESUELTA }]);
            expect(await proposalRow(p.id)).toMatchObject({ status: 'CANCELLED', closedCode: 'YA_RESUELTA' });
        });

        it('reconcile tras aplicar de verdad (marca via dot en la auditoría) y fallar después → CONFIRMED', async () => {
            const a = await seedActor(A, 'REC2');
            const s = await sessionOf(a);
            const ot = await newOvertime(A, { requestedMinutes: 60 });
            const p = await newProposal(a, 'OVERTIME', ot, { approvedMinutes: 45 });
            hook.overtime = async (real, ...args) => {
                await real(...args);
                throw new HrWorkforceError('La solicitud cambió concurrentemente', 409, 'HR_WORKFLOW_CAS_CONFLICT');
            };
            const res = await confirm(s, [p.id], nextCode(a));
            expect(res.body.resultados).toEqual([{ id: p.id, resultado: 'confirmada', mensaje: null }]);
            expect(await proposalRow(p.id)).toMatchObject({ status: 'CONFIRMED', resultJson: { estadoFinal: 'APPROVED', minutosAprobados: 45 } });
        });

        it('M1: el mismo usuario decide a mano en la web con la misma decisión (sin marca del dot) → YA_RESUELTA, no CONFIRMED', async () => {
            const a = await seedActor(A, 'REC2B');
            const s = await sessionOf(a);
            const ot = await newOvertime(A, { requestedMinutes: 60 });
            const p = await newProposal(a, 'OVERTIME', ot, { approvedMinutes: 45 });
            decideElsewhereThenConflict(a, ot, 45);
            const res = await confirm(s, [p.id], nextCode(a));
            expect(res.body.resultados).toEqual([{ id: p.id, resultado: 'cancelada', mensaje: CLOSED_MESSAGES.YA_RESUELTA }]);
            expect(await proposalRow(p.id)).toMatchObject({ status: 'CANCELLED', closedCode: 'YA_RESUELTA' });
            expect(await audits(A.companyId, 'DOT_DECISION_CONFIRMED', p.id)).toBe(0);
        });

        it('M6: RH se aplicó y el cierre falla siempre → «aplicando», nunca «fallida»; la fila queda APPLYING y RH aprobada', async () => {
            const a = await seedActor(A, 'REC6');
            const s = await sessionOf(a);
            const ot = await newOvertime(A, { requestedMinutes: 60 });
            const p = await newProposal(a, 'OVERTIME', ot, { approvedMinutes: 45 });
            closeHook.fn = (real, ...args) => args[2] === 'CONFIRMED' ? Promise.reject(new Error('deadlock simulado')) : real(...args);
            const res = await confirm(s, [p.id], nextCode(a));
            expect(res.status).toBe(200);
            expect(res.body.resultados[0]).toMatchObject({ id: p.id, resultado: 'aplicando' });
            expect(await overtimeRow(ot)).toMatchObject({ status: 'APPROVED', approvedMinutes: 45 });
            expect((await proposalRow(p.id)).status).toBe('APPLYING');
        });

        it('M6: un solo fallo transitorio al cerrar → se cierra como confirmada tras re-leer RH', async () => {
            const a = await seedActor(A, 'REC6B');
            const s = await sessionOf(a);
            const ot = await newOvertime(A, { requestedMinutes: 60 });
            const p = await newProposal(a, 'OVERTIME', ot, { approvedMinutes: 45 });
            let failed = false;
            closeHook.fn = (real, ...args) => {
                if (args[2] === 'CONFIRMED' && !failed) { failed = true; return Promise.reject(new Error('deadlock simulado')); }
                return real(...args);
            };
            const res = await confirm(s, [p.id], nextCode(a));
            expect(res.body.resultados).toEqual([{ id: p.id, resultado: 'confirmada', mensaje: null }]);
            expect((await proposalRow(p.id)).status).toBe('CONFIRMED');
        });

        it('un error inesperado con la solicitud todavía PENDING → se libera el reclamo y sigue pendiente', async () => {
            const a = await seedActor(A, 'REC3');
            const s = await sessionOf(a);
            const p = await newProposal(a, 'OVERTIME', await newOvertime(A));
            hook.overtime = async () => { throw new Error('conexión perdida con la BD'); };
            const res = await confirm(s, [p.id], nextCode(a));
            expect(res.status).toBe(200);
            expect(res.body.resultados).toEqual([{ id: p.id, resultado: 'fallida', mensaje: 'No se pudo aplicar; intenta de nuevo' }]);
            const row = await proposalRow(p.id);
            expect(row).toMatchObject({ status: 'PENDING_CONFIRMATION', applyingAt: null, closedAt: null });
            expect(row.firstApplyingAt).not.toBeNull();
        });

        it('HR_OWNER_SCOPE_REQUIRED dentro de apply → releaseClaim y sigue PENDING_CONFIRMATION', async () => {
            const a = await seedActor(A, 'REC4');
            const s = await sessionOf(a);
            const ot = await newOvertime(A);
            const p = await newProposal(a, 'OVERTIME', ot);
            const msg = 'Esta operación de RH requiere alcance Owner sobre toda la empresa';
            hook.overtime = async () => { throw new HrWorkforceError('texto variable con datos del empleado', 403, 'HR_OWNER_SCOPE_REQUIRED'); };
            const res = await confirm(s, [p.id], nextCode(a));
            expect(res.body.resultados).toEqual([{ id: p.id, resultado: 'fallida', mensaje: msg }]);
            await stillPending(p.id);
            expect((await overtimeRow(ot)).status).toBe('PENDING');
        });
    });

    describe('fallos de RH', () => {
        it('saldo insuficiente → FAILED HR_VACATION_INSUFFICIENT_BALANCE con texto fijo y la solicitud PENDING', async () => {
            const a = await seedActor(A, 'F1');
            const s = await sessionOf(a);
            const lv = await newLeave(A, { employeeId: A.employee2Id, days: 2 });
            const p = await newProposal(a, 'LEAVE', lv);
            const res = await confirm(s, [p.id], nextCode(a));
            const out = res.body.resultados[0];
            expect(out.resultado).toBe('fallida');
            const row = await proposalRow(p.id);
            expect(row).toMatchObject({ status: 'FAILED', closedCode: 'HR_VACATION_INSUFFICIENT_BALANCE' });
            expect(row.closedMessage).toBe(out.mensaje);
            // El mensaje del servicio interpola saldos ("disponible 0, solicitado 2"): no se copia.
            expect(row.closedMessage).not.toMatch(/disponible|solicitado|\d/);
            expect((await leaveRow(lv)).status).toBe('PENDING');
            expect(await audits(A.companyId, 'DOT_DECISION_FAILED', p.id)).toBe(1);
        });

        it('un código de RH desconocido guarda un texto genérico, nunca el mensaje del servicio', async () => {
            const a = await seedActor(A, 'F2');
            const s = await sessionOf(a);
            const p = await newProposal(a, 'OVERTIME', await newOvertime(A));
            hook.overtime = async () => { throw new HrWorkforceError('Empleado Fulano de Tal debe 12 horas el 2026-03-04', 409, 'HR_NUEVO_CODIGO'); };
            const res = await confirm(s, [p.id], nextCode(a));
            const row = await proposalRow(p.id);
            expect(row).toMatchObject({ status: 'FAILED', closedCode: 'HR_NUEVO_CODIGO' });
            expect(row.closedMessage).toBe('No se pudo aplicar la decisión; revísala en MiaPitza');
            expect(JSON.stringify(res.body)).not.toContain('Fulano');
        });

        it('periodo cerrado → FAILED HR_PERIOD_CLOSED', async () => {
            const a = await seedActor(A, 'F3');
            const s = await sessionOf(a);
            const ot = await newOvertime(A, { date: new Date('2025-03-10T00:00:00Z') });
            await prisma.attendancePeriod.create({
                data: {
                    companyId: A.companyId, dateFrom: new Date('2025-03-01T00:00:00Z'), dateTo: new Date('2025-03-31T00:00:00Z'),
                    timezone: 'America/Managua', status: 'CLOSED', createdById: a.userId, closedById: a.userId, closedAt: new Date(),
                },
            });
            const p = await newProposal(a, 'OVERTIME', ot);
            const res = await confirm(s, [p.id], nextCode(a));
            expect(res.body.resultados[0].resultado).toBe('fallida');
            expect(await proposalRow(p.id)).toMatchObject({ status: 'FAILED', closedCode: 'HR_PERIOD_CLOSED' });
            expect((await overtimeRow(ot)).status).toBe('PENDING');
        });

        it('tope bajado a 60 tras proponer 90 → FAILED TOPE con CLOSED_MESSAGES.TOPE', async () => {
            const cap = await seedCompany('CAP');
            const a = await seedActor(cap, 'CAP');
            const s = await sessionOf(a);
            const ot = await newOvertime(cap, { requestedMinutes: 90 });
            const p = await newProposal(a, 'OVERTIME', ot);
            await SettingsScopeService.update(cap.companyId, null, a.userId, { dot_overtime_max_minutes: 60 });
            const res = await confirm(s, [p.id], nextCode(a));
            expect(res.body.resultados).toEqual([{ id: p.id, resultado: 'fallida', mensaje: CLOSED_MESSAGES.TOPE }]);
            expect(await proposalRow(p.id)).toMatchObject({ status: 'FAILED', closedCode: 'TOPE', closedMessage: CLOSED_MESSAGES.TOPE });
            expect((await overtimeRow(ot)).status).toBe('PENDING');
        });
    });

    describe('estado de la propuesta', () => {
        it('vencida → vencida y queda EXPIRED; la solicitud no cambia', async () => {
            const a = await seedActor(A, 'EXP');
            const s = await sessionOf(a);
            const ot = await newOvertime(A);
            const p = await newProposal(a, 'OVERTIME', ot, { expiresAt: new Date(Date.now() - 1000) });
            const res = await confirm(s, [p.id], nextCode(a));
            expect(res.body.resultados[0]).toMatchObject({ id: p.id, resultado: 'vencida', mensaje: 'La propuesta venció sin confirmarse' });
            expect(await proposalRow(p.id)).toMatchObject({ status: 'EXPIRED' });
            expect((await overtimeRow(ot)).status).toBe('PENDING');
        });

        it('conexión revocada → cancelada con CLOSED_MESSAGES.CONEXION_REVOCADA', async () => {
            const a = await seedActor(A, 'REV');
            const s = await sessionOf(a);
            const p = await newProposal(a, 'OVERTIME', await newOvertime(A));
            await prisma.$transaction(tx => revokeDotGrantsForUser(a.userId, 'CAMBIO_CONTRASENA', tx));
            const res = await confirm(s, [p.id], nextCode(a));
            expect(res.body.resultados).toEqual([{ id: p.id, resultado: 'cancelada', mensaje: CLOSED_MESSAGES.CONEXION_REVOCADA }]);
            expect(await proposalRow(p.id)).toMatchObject({ status: 'CANCELLED', closedCode: 'CONEXION_REVOCADA' });
        });

        it('familyExpiresAt pasado sin revokedAt → cancelada con CLOSED_MESSAGES.CONEXION_VENCIDA', async () => {
            const a = await seedActor(A, 'VEN');
            const s = await sessionOf(a);
            const ot = await newOvertime(A);
            const p = await newProposal(a, 'OVERTIME', ot);
            await prisma.oAuthGrant.update({ where: { familyId: a.familyId }, data: { familyExpiresAt: new Date(Date.now() - 1000) } });
            const res = await confirm(s, [p.id], nextCode(a));
            expect(res.body.resultados).toEqual([{ id: p.id, resultado: 'cancelada', mensaje: CLOSED_MESSAGES.CONEXION_VENCIDA }]);
            expect(await proposalRow(p.id)).toMatchObject({ status: 'CANCELLED', closedCode: 'CONEXION_VENCIDA' });
            expect((await overtimeRow(ot)).status).toBe('PENDING');
        });
    });

    it('dos confirm del mismo id con dos códigos de recuperación distintos → un solo UPDATE y un solo DOT_DECISION_CONFIRMED; la segunda respuesta es aplicando', async () => {
        const a = await seedActor(A, 'CONC');
        const s = await sessionOf(a);
        const ot = await newOvertime(A);
        const p = await newProposal(a, 'OVERTIME', ot);
        let release!: () => void;
        const gate = new Promise<void>(r => { release = r; });
        let entered!: () => void;
        const inside = new Promise<void>(r => { entered = r; });
        hook.overtime = async (real, ...args) => {
            entered();
            await gate;
            return real(...args);
        };
        // La primera ya pasó su step-up y tiene el reclamo cuando llega la segunda (con otro código).
        const first = confirm(s, [p.id], nextCode(a)).then(r => r);
        await inside;
        const second = await confirm(s, [p.id], nextCode(a));
        expect(second.status).toBe(200);
        expect(second.body.resultados).toEqual([{ id: p.id, resultado: 'aplicando', mensaje: expect.any(String) }]);
        release();
        const res1 = await first;
        expect(res1.body.resultados).toEqual([{ id: p.id, resultado: 'confirmada', mensaje: null }]);
        expect(await proposalRow(p.id)).toMatchObject({ status: 'CONFIRMED' });
        expect(await updatesOf(A.companyId, 'OvertimeRequest', ot)).toHaveLength(1);
        expect(await audits(A.companyId, 'DOT_DECISION_CONFIRMED', p.id)).toBe(1);
        // Un tercer confirm ya ve el estado final.
        const third = await confirm(s, [p.id], nextCode(a));
        expect(third.body.resultados).toEqual([{ id: p.id, resultado: 'confirmada', mensaje: null }]);
    });
});

describe('rechazar', () => {
    it('exige step-up, deja la solicitud PENDING sin UPDATE y audita DOT_DECISION_DECLINED; un confirm posterior → descartada', async () => {
        const a = await seedActor(A, 'DEC');
        const s = await sessionOf(a);
        const ot = await newOvertime(A);
        const p = await newProposal(a, 'OVERTIME', ot);
        expect((await post(s, 'decline', { ids: [p.id] })).status).toBe(400);
        const bad = await decline(s, [p.id], '000000');
        expect(bad.status).toBe(401);
        await stillPending(p.id);
        const res = await decline(s, [p.id], nextCode(a));
        expect(res.status).toBe(200);
        expect(res.body.resultados).toEqual([{ id: p.id, resultado: 'descartada', mensaje: null }]);
        expect(await proposalRow(p.id)).toMatchObject({ status: 'DECLINED', pendingKey: null });
        expect(await overtimeRow(ot)).toMatchObject({ status: 'PENDING', decidedById: null });
        expect(await updatesOf(A.companyId, 'OvertimeRequest', ot)).toHaveLength(0);
        expect(await audits(A.companyId, 'DOT_DECISION_DECLINED', p.id)).toBe(1);
        const after = await confirm(s, [p.id], nextCode(a));
        expect(after.body.resultados).toEqual([{ id: p.id, resultado: 'descartada', mensaje: null }]);
    });

    it('rechazar una vencida la deja EXPIRED, y una en aplicación no se toca', async () => {
        const a = await seedActor(A, 'DEC2');
        const s = await sessionOf(a);
        const old = await newProposal(a, 'OVERTIME', await newOvertime(A), { expiresAt: new Date(Date.now() - 1000) });
        const applying = await newProposal(a, 'OVERTIME', await newOvertime(A));
        await prisma.dotDecisionProposal.update({ where: { id: applying.id }, data: { status: 'APPLYING', applyingAt: new Date(), firstApplyingAt: new Date() } });
        const res = await decline(s, [old.id, applying.id], nextCode(a));
        expect(res.body.resultados).toEqual([
            { id: old.id, resultado: 'vencida', mensaje: 'La propuesta venció sin confirmarse' },
            { id: applying.id, resultado: 'aplicando', mensaje: expect.any(String) },
        ]);
        expect(await proposalRow(old.id)).toMatchObject({ status: 'EXPIRED', closedMessage: 'La propuesta venció sin confirmarse' });
        expect((await proposalRow(applying.id)).status).toBe('APPLYING');
    });
});

describe('secretos', () => {
    it('ni console ni AuditLog.details contienen el código (válido o inválido)', async () => {
        const a = await seedActor(A, 'SEC');
        const s = await sessionOf(a);
        const p = await newProposal(a, 'OVERTIME', await newOvertime(A));
        const wrong = 'codigo-erroneo-zq81';
        await confirm(s, [p.id], wrong);
        await decline(s, [p.id], wrong);
        const good = nextCode(a);
        await confirm(s, [p.id], good);
        const rows = await prisma.auditLog.findMany({ where: { companyId: A.companyId, userId: a.userId } });
        expect(rows.some(r => r.action === 'DOT_STEP_UP_FAILED')).toBe(true);
        const details = rows.map(r => JSON.stringify(r.details)).join('\n');
        for (const secret of [wrong, good]) {
            expect(logs.join('\n')).not.toContain(secret);
            expect(details).not.toContain(secret);
        }
    });
});
