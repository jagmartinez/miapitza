import { afterAll, afterEach, beforeAll, describe, expect, it, jest } from '@jest/globals';
import { randomUUID } from 'node:crypto';
import { performance } from 'node:perf_hooks';
import prisma from '../../../utils/prisma';
import { esperarNovedadesPendientes } from '../../../dot-connector/novedades/ganchos';
import { fijarRelojNovedades } from '../../../dot-connector/novedades/repo';
import { OvertimeService, LeaveRequestService } from '../../../services/hr-workforce.service';
import { SurveyService } from '../../../services/survey.service';
import { SessionService } from '../../../services/session.service';

/** Ganchos de RH y encuestas sobre la BD de integración. A y B con conexión; el flag se enciende dentro de cada prueba. */

jest.setTimeout(60_000);
const RUN = `${Date.now()}_${process.pid}`;
const companies: number[] = [];
const roles: number[] = [];
let seq = 0;

interface Mundo { a: number; b: number; branchA: number; userA: number; userB: number; deviceA: number }
let mundoA: Mundo;

async function seedCompany(): Promise<number> {
    const c = await prisma.company.create({ data: { name: `DOT_GRS_${RUN}_${companies.length}` } });
    companies.push(c.id);
    return c.id;
}
async function seedBranch(companyId: number) {
    seq += 1;
    return (await prisma.branch.create({ data: { companyId, name: `Suc ${RUN}_${seq}`, code: `G${seq}${process.pid}` } })).id;
}
async function seedUser(companyId: number, branchId: number): Promise<number> {
    seq += 1;
    const tag = `${RUN}_${seq}`;
    const role = await prisma.role.create({ data: { name: `DOT_GRS_ROLE_${tag}`, companyId } });
    roles.push(role.id);
    const u = await prisma.user.create({
        data: { name: `Dot grs ${tag}`, email: `dot_grs_${tag}@example.test`, username: `dot_grs_${tag}`, password: 'x', roleId: role.id, companyId, branchId, status: 'ACTIVE', accountType: 'INTERNAL' },
    });
    await prisma.employee.create({ data: { companyId, userId: u.id, employeeCode: `E${tag}`, legalName: `Emp ${tag}`, hireDate: new Date('2020-01-01') } });
    return u.id;
}
async function seedGrant(companyId: number, userId: number) {
    await prisma.oAuthGrant.create({
        data: { familyId: randomUUID(), clientId: `dot-grs-${RUN}`, userId, companyId, scopes: ['dot:read'], resource: 'https://dot.test/mcp', authStamp: 'a'.repeat(64) },
    });
}

beforeAll(async () => {
    const a = await seedCompany(); const b = await seedCompany();
    const branchA = await seedBranch(a); const branchB = await seedBranch(b);
    const userA = await seedUser(a, branchA); const userB = await seedUser(b, branchB);
    await seedGrant(a, userA); await seedGrant(b, userB);
    const device = await prisma.operationalDevice.create({
        data: { companyId: a, branchId: branchA, type: 'SERVICE_TABLET', name: 'Tablet', tokenHash: randomUUID().replace(/-/g, '') + randomUUID().replace(/-/g, '').slice(0, 32), createdById: userA },
    });
    mundoA = { a, b, branchA, userA, userB, deviceA: device.id };
});

afterEach(() => {
    delete process.env.DOT_CONNECTOR_ENABLED;
    fijarRelojNovedades(null);
    jest.restoreAllMocks();
});
afterAll(async () => {
    const where = { companyId: { in: companies } };
    await prisma.dotNovedad.deleteMany({ where });
    await prisma.surveyResponse.deleteMany({ where });
    await prisma.order.deleteMany({ where });
    await prisma.operationalDevice.deleteMany({ where });
    await prisma.leaveRequest.deleteMany({ where });
    await prisma.overtimeRequest.deleteMany({ where });
    await prisma.attendanceDailySummary.deleteMany({ where });
    await prisma.workforceIdempotencyRecord.deleteMany({ where });
    await prisma.leaveType.deleteMany({ where });
    await prisma.auditLog.deleteMany({ where });
    await prisma.oAuthGrant.deleteMany({ where });
    await prisma.employee.deleteMany({ where });
    await prisma.user.deleteMany({ where });
    await prisma.role.deleteMany({ where: { id: { in: roles } } });
    await prisma.branch.deleteMany({ where });
    await prisma.company.deleteMany({ where: { id: { in: companies } } });
});

const encender = () => { process.env.DOT_CONNECTOR_ENABLED = 'true'; };
const novedades = (companyId: number, tipo: string) => prisma.dotNovedad.findMany({ where: { companyId, tipo: tipo as never }, orderBy: { id: 'asc' } });

let dia = 0;
async function nuevaHoraExtra(key: string) {
    dia += 1;
    const date = new Date(Date.UTC(2026, 0, 1 + dia));
    const s = await prisma.attendanceDailySummary.create({
        data: { companyId: mundoA.a, userId: mundoA.userA, branchId: mundoA.branchA, scopeKey: `s${RUN}_${dia}`, date, timezone: 'America/Managua', candidateOvertimeMinutes: 120 },
    });
    const body = { dailySummaryId: s.id, date: date.toISOString().slice(0, 10), requestedMinutes: 30, reason: 'Cierre tarde' };
    return { body, key, run: () => OvertimeService.create(mundoA.a, mundoA.userA, body, key) };
}
let tipoLeave: number | null = null;
async function nuevoPermiso() {
    dia += 1;
    tipoLeave ??= (await prisma.leaveType.create({ data: { companyId: mundoA.a, code: `T${RUN}`.slice(0, 50), name: 'Permiso' } })).id;
    const d = new Date(Date.UTC(2027, 0, 1 + dia));
    return (await prisma.leaveRequest.create({
        data: {
            companyId: mundoA.a, userId: mundoA.userA, branchId: mundoA.branchA, leaveTypeId: tipoLeave, startDate: d, endDate: d,
            fraction: 'FULL_DAY', requestedAmount: 1, balanceUnit: 'DAYS', reason: 'Cita', requestedById: mundoA.userA,
        },
    })).id;
}
async function nuevaOrdenPagada(closedAt: Date | null = null) {
    return (await prisma.order.create({
        data: { companyId: mundoA.a, branchId: mundoA.branchA, userId: mundoA.userA, financialStatus: 'PAID', closedAt },
    })).id;
}
const actorA = () => ({ userId: mundoA.userA, companyId: mundoA.a, branchId: mundoA.branchA, role: 'CAJERO', roles: ['CAJERO'] });
function encuesta(orderId: number, nps: number) {
    jest.spyOn(SessionService, 'deviceOf').mockResolvedValue(`op-device:${mundoA.deviceA}` as never);
    return SurveyService.submit(actorA(), 'tok', { orderId, nps });
}

describe('ganchos de RH y encuestas (BD real)', () => {
    it('horas extra en A → una solicitud_rh_nueva de A { id, permiso: false } sin texto; ninguna en B; replay no duplica', async () => {
        encender();
        const antes = (await novedades(mundoA.a, 'solicitud_rh_nueva')).length;
        const h = await nuevaHoraExtra(`ot-${RUN}`);
        const v = await h.run();
        await esperarNovedadesPendientes();
        const filas = (await novedades(mundoA.a, 'solicitud_rh_nueva')).slice(antes);
        expect(filas).toHaveLength(1);
        expect(filas[0]).toMatchObject({ branchId: mundoA.branchA, datos: { id: v.id, permiso: false } });
        expect(JSON.stringify(filas[0].datos)).not.toContain('Cierre');
        expect(await novedades(mundoA.b, 'solicitud_rh_nueva')).toHaveLength(0);

        const replay = await h.run();
        await esperarNovedadesPendientes();
        expect(replay.id).toBe(v.id);
        expect((await novedades(mundoA.a, 'solicitud_rh_nueva')).slice(antes)).toHaveLength(1);
    });

    it('permiso enviado → solicitud_rh_nueva con permiso: true y branchId del permiso', async () => {
        encender();
        const id = await nuevoPermiso();
        const r = await LeaveRequestService.submit(id, mundoA.a, mundoA.userA, true);
        await esperarNovedadesPendientes();
        expect(r.status).toBe('PENDING');
        const fila = (await novedades(mundoA.a, 'solicitud_rh_nueva')).find((n) => (n.datos as { id: number; permiso: boolean }).id === id && (n.datos as { permiso: boolean }).permiso);
        expect(fila).toMatchObject({ branchId: mundoA.branchA, datos: { id, permiso: true } });
        expect(await novedades(mundoA.b, 'solicitud_rh_nueva')).toHaveLength(0);
    });

    it('encuesta nps 3 → cliente_inconforme; nps 8 → nada', async () => {
        encender();
        const o1 = await nuevaOrdenPagada(); const o2 = await nuevaOrdenPagada();
        const baja = await encuesta(o1, 3);
        const alta = await encuesta(o2, 8);
        await esperarNovedadesPendientes();
        expect(baja.created).toBe(true);
        const filas = await novedades(mundoA.a, 'cliente_inconforme');
        expect(filas.map((f) => (f.datos as { encuestaId: number }).encuestaId)).toEqual(expect.arrayContaining([baja.id]));
        expect(filas.map((f) => (f.datos as { encuestaId: number }).encuestaId)).not.toContain(alta.id);
        expect(filas.find((f) => (f.datos as { encuestaId: number }).encuestaId === baja.id)).toMatchObject({ branchId: mundoA.branchA, datos: { nps: 3 } });
        expect(await novedades(mundoA.b, 'cliente_inconforme')).toHaveLength(0);
    });

    it('encuesta con createdAt atrasado → creadoEn y visibleDesde del reloj de BD', async () => {
        encender();
        const antes = Date.now();
        const o = await nuevaOrdenPagada(new Date('2020-01-01T00:00:00Z'));
        const r = await encuesta(o, 2);
        await esperarNovedadesPendientes();
        const resp = await prisma.surveyResponse.findUniqueOrThrow({ where: { id: r.id } });
        expect(resp.createdAt.toISOString()).toBe('2020-01-01T00:00:00.000Z');
        const fila = (await novedades(mundoA.a, 'cliente_inconforme')).find((f) => (f.datos as { encuestaId: number }).encuestaId === r.id)!;
        expect(fila.creadoEn.getTime()).toBeGreaterThanOrEqual(antes - 60_000);
        expect(fila.visibleDesde.getTime()).toBeGreaterThanOrEqual(antes - 60_000);
    });

    it('flag apagado → sin filas y mismo resultado', async () => {
        const base = await prisma.dotNovedad.count({ where: { companyId: mundoA.a } });
        const h = await nuevaHoraExtra(`ot-off-${RUN}`);
        const v = await h.run();
        const id = await nuevoPermiso();
        const p = await LeaveRequestService.submit(id, mundoA.a, mundoA.userA, true);
        const e = await encuesta(await nuevaOrdenPagada(), 1);
        await esperarNovedadesPendientes();
        expect(v.status).toBe('PENDING');
        expect(p.status).toBe('PENDING');
        expect(e.created).toBe(true);
        expect(await prisma.dotNovedad.count({ where: { companyId: mundoA.a } })).toBe(base);
    });

    it('bandeja lenta (5 s): las tres operaciones responden en menos de 1 s', async () => {
        encender();
        jest.spyOn(prisma.dotNovedad, 'create').mockImplementation((() => new Promise((r) => setTimeout(() => r({}), 5000))) as never);
        const h = await nuevaHoraExtra(`ot-lenta-${RUN}`);
        const id = await nuevoPermiso();
        const orden = await nuevaOrdenPagada();
        jest.spyOn(SessionService, 'deviceOf').mockResolvedValue(`op-device:${mundoA.deviceA}` as never);

        const medir = async (fn: () => Promise<unknown>) => { const t = performance.now(); await fn(); return performance.now() - t; };
        expect(await medir(h.run)).toBeLessThan(1000);
        expect(await medir(() => LeaveRequestService.submit(id, mundoA.a, mundoA.userA, true))).toBeLessThan(1000);
        expect(await medir(() => SurveyService.submit(actorA(), 'tok', { orderId: orden, nps: 1 }))).toBeLessThan(1000);
        await esperarNovedadesPendientes();
    });

    it('bandeja rota (create rechaza): mismos valores y datos guardados', async () => {
        encender();
        jest.spyOn(console, 'log').mockImplementation(() => undefined);
        jest.spyOn(prisma.dotNovedad, 'create').mockRejectedValue(new Error('caída') as never);
        const h = await nuevaHoraExtra(`ot-rota-${RUN}`);
        const v = await h.run();
        const id = await nuevoPermiso();
        const p = await LeaveRequestService.submit(id, mundoA.a, mundoA.userA, true);
        const e = await encuesta(await nuevaOrdenPagada(), 0);
        await esperarNovedadesPendientes();
        expect(v.status).toBe('PENDING');
        expect(p.status).toBe('PENDING');
        expect(e.created).toBe(true);
        expect(await prisma.overtimeRequest.findUnique({ where: { id: v.id } })).not.toBeNull();
        expect((await prisma.leaveRequest.findUniqueOrThrow({ where: { id } })).status).toBe('PENDING');
        expect(await prisma.surveyResponse.findUnique({ where: { id: e.id } })).not.toBeNull();
    });
});
