import { afterAll, afterEach, beforeEach, describe, expect, it, jest } from '@jest/globals';
import { randomUUID } from 'node:crypto';
import prisma from '../../../utils/prisma';
import { correrDetectores, type Detector } from '../../../dot-connector/novedades/detectores';
import { detectorBarrido } from '../../../dot-connector/novedades/detectores/barrido';
import { detectorCaja } from '../../../dot-connector/novedades/detectores/caja';
import { detectorNps } from '../../../dot-connector/novedades/detectores/nps';
import { detectorOcupacion } from '../../../dot-connector/novedades/detectores/ocupacion';
import { fijarRelojNovedades } from '../../../dot-connector/novedades/repo';

/** Detectores de umbrales sobre la BD de integración. A y B con conexión; zona America/Managua (UTC-6). */

jest.setTimeout(120_000);
const RUN = `${Date.now()}_${process.pid}`;
const MIN = 60_000;
const HOUR = 3_600_000;
/** 12:00 local del 10-dic (fuera de silencio 23-07). */
const T0 = new Date('2026-12-10T18:00:00.000Z');
const hace = (ms: number) => new Date(T0.getTime() - ms);
const companies: number[] = [];
const roles: number[] = [];
let seq = 0;

interface Empresa { id: number; userId: number; deviceId: number }

async function empresa(): Promise<Empresa> {
    seq += 1;
    const tag = `${RUN}_${seq}`;
    const c = await prisma.company.create({ data: { name: `DOT_UMB_${tag}` } });
    companies.push(c.id);
    const role = await prisma.role.create({ data: { name: `DOT_UMB_ROLE_${tag}`, companyId: c.id } });
    roles.push(role.id);
    const u = await prisma.user.create({
        data: { name: `Dot umb ${tag}`, email: `dot_umb_${tag}@example.test`, username: `dot_umb_${tag}`, password: 'x', roleId: role.id, companyId: c.id, status: 'ACTIVE' },
    });
    await prisma.oAuthGrant.create({
        data: { familyId: randomUUID(), clientId: `dot-umb-${RUN}`, userId: u.id, companyId: c.id, scopes: ['dot:read'], resource: 'https://dot.test/mcp', authStamp: 'a'.repeat(64) },
    });
    return { id: c.id, userId: u.id, deviceId: 0 };
}
async function sucursal(e: Empresa): Promise<number> {
    seq += 1;
    const b = await prisma.branch.create({ data: { companyId: e.id, name: `Suc ${RUN}_${seq}`, code: `U${seq}${process.pid}` } });
    await prisma.user.update({ where: { id: e.userId }, data: { branchId: b.id } });
    return b.id;
}
async function dispositivo(e: Empresa, branchId: number) {
    if (e.deviceId) return e.deviceId;
    const d = await prisma.operationalDevice.create({
        data: { companyId: e.id, branchId, type: 'SERVICE_TABLET', name: 'Tablet', tokenHash: randomUUID().replace(/-/g, '') + randomUUID().replace(/-/g, '').slice(0, 32), createdById: e.userId },
    });
    e.deviceId = d.id;
    return d.id;
}
async function mesas(e: Empresa, branchId: number, ocupadas: number, total: number) {
    await prisma.table.createMany({
        data: Array.from({ length: total }, (_, i) => ({
            companyId: e.id, branchId, number: `M${++seq}`, capacity: 4, status: i < ocupadas ? 'OCCUPIED' as const : 'AVAILABLE' as const,
        })),
    });
}
const ajuste = (e: Empresa, branchId: number, name: string, value: string) =>
    prisma.branchSettingOverride.create({ data: { companyId: e.id, branchId, name, value } });
async function encuestas(e: Empresa, branchId: number, scores: number[], createdAt: Date) {
    const device = await dispositivo(e, branchId);
    for (const nps of scores) {
        const order = await prisma.order.create({ data: { companyId: e.id, branchId, userId: e.userId, financialStatus: 'PAID' } });
        await prisma.surveyResponse.create({
            data: { companyId: e.id, branchId, orderId: order.id, waiterUserId: e.userId, operationalDeviceId: device, nps, createdAt },
        });
    }
}
const lote = (promotores: number, pasivos: number) => [...Array<number>(promotores).fill(10), ...Array<number>(pasivos).fill(8)];
const novedades = (companyId: number, tipo: string) => prisma.dotNovedad.findMany({ where: { companyId, tipo: tipo as never }, orderBy: { id: 'asc' } });
const correr = (d: Detector, e: Empresa, now: Date = T0) => d.correr(e.id, now);

beforeEach(() => {
    fijarRelojNovedades(() => T0);
    jest.spyOn(console, 'log').mockImplementation(() => undefined);
});
afterEach(() => { fijarRelojNovedades(null); jest.restoreAllMocks(); });
afterAll(async () => {
    const where = { companyId: { in: companies } };
    await prisma.dotNovedad.deleteMany({ where });
    await prisma.dotDetectorEstado.deleteMany({ where });
    await prisma.surveyResponse.deleteMany({ where });
    await prisma.order.deleteMany({ where });
    await prisma.operationalDevice.deleteMany({ where });
    await prisma.cashMovement.deleteMany({ where: { shift: { companyId: { in: companies } } } });
    await prisma.cashShift.deleteMany({ where });
    await prisma.cashRegister.deleteMany({ where });
    await prisma.table.deleteMany({ where });
    await prisma.branchSettingOverride.deleteMany({ where });
    await prisma.leaveRequest.deleteMany({ where });
    await prisma.leaveType.deleteMany({ where });
    await prisma.overtimeRequest.deleteMany({ where });
    await prisma.auditLog.deleteMany({ where });
    await prisma.oAuthGrant.deleteMany({ where });
    await prisma.user.deleteMany({ where });
    await prisma.role.deleteMany({ where: { id: { in: roles } } });
    await prisma.branch.deleteMany({ where });
    await prisma.company.deleteMany({ where: { id: { in: companies } } });
});

describe('ocupación (BD real)', () => {
    it('ocupación por sucursal con override y sin mezclar mesas de B', async () => {
        const A = await empresa(); const B = await empresa();
        const b1 = await sucursal(A); const b2 = await sucursal(A); const b4 = await sucursal(A); const b3 = await sucursal(B);
        await mesas(A, b1, 9, 10); await mesas(A, b2, 6, 10); await mesas(A, b4, 5, 10); await mesas(B, b3, 10, 10);
        await ajuste(A, b2, 'dot_occupancy_high_pct', '50'); // 60 % ≥ 50 avisa; con el 90 general no avisaría
        expect(await correr(detectorOcupacion, A)).toBe(2);
        const filas = await novedades(A.id, 'ocupacion_alta');
        expect(filas.map((f) => f.branchId).sort()).toEqual([b1, b2].sort());
        expect(filas.find((f) => f.branchId === b2)!.datos).toEqual({ porcentaje: 60, umbral: 50, ocupadas: 6, mesas: 10 });
        expect(filas.find((f) => f.branchId === b1)!.datos).toEqual({ porcentaje: 90, umbral: 90, ocupadas: 9, mesas: 10 });
        expect(filas.map((f) => f.dedupeKey).sort()).toEqual([`ocup:${b1}:1`, `ocup:${b2}:1`].sort());
        expect(await novedades(B.id, 'ocupacion_alta')).toHaveLength(0);
        expect(await correr(detectorOcupacion, B)).toBe(1);
        expect((await novedades(B.id, 'ocupacion_alta'))[0]).toMatchObject({ branchId: b3, datos: { mesas: 10 } });
        expect(await prisma.dotDetectorEstado.count({ where: { companyId: A.id, clave: `ocup:${b3}` } })).toBe(0);
    });

    it('dos correrDetectores concurrentes con ocupación al 95 % → una sola ocupacion_alta', async () => {
        const A = await empresa();
        const b1 = await sucursal(A);
        await mesas(A, b1, 19, 20);
        const una = () => correrDetectores({ detectores: [detectorOcupacion], ultimaCorrida: new Map() });
        await Promise.all([una(), una(), una()]);
        expect(await novedades(A.id, 'ocupacion_alta')).toHaveLength(1);
        expect((await prisma.dotDetectorEstado.findUniqueOrThrow({ where: { companyId_clave: { companyId: A.id, clave: `ocup:${b1}` } } })).episodio).toBe(1);
    });

    it('error de emisión en ocupación → la siguiente corrida avisa con ocup:<branchId>:1', async () => {
        const A = await empresa();
        const b1 = await sucursal(A);
        await mesas(A, b1, 10, 10);
        jest.spyOn(prisma.dotNovedad, 'create').mockRejectedValueOnce(new Error('bandeja caída') as never);
        expect(await correr(detectorOcupacion, A)).toBe(0);
        expect(await novedades(A.id, 'ocupacion_alta')).toHaveLength(0);
        expect(await correr(detectorOcupacion, A, new Date(T0.getTime() + 5 * MIN))).toBe(1);
        expect((await novedades(A.id, 'ocupacion_alta'))[0].dedupeKey).toBe(`ocup:${b1}:1`);
    });
});

describe('NPS (BD real)', () => {
    it('nps por sucursal y global', async () => {
        const A = await empresa(); const B = await empresa();
        const b1 = await sucursal(A); const b2 = await sucursal(A); const b3 = await sucursal(B);
        const anterior = hace(10 * 24 * HOUR); // 30-nov: periodo anterior
        const actual = hace(1 * 24 * HOUR);
        await encuestas(A, b1, lote(8, 2), anterior); await encuestas(A, b1, lote(6, 4), actual); // 80 → 60
        await encuestas(A, b2, lote(8, 2), anterior); await encuestas(A, b2, lote(8, 2), actual); // 80 → 80
        await encuestas(B, b3, lote(8, 2), anterior); await encuestas(B, b3, lote(5, 5), actual); // 80 → 50
        expect(await correr(detectorNps, A)).toBe(1); // global 80 → 70 no llega a 15; solo b1
        const fa = await novedades(A.id, 'nps_en_baja');
        expect(fa).toHaveLength(1);
        expect(fa[0]).toMatchObject({
            branchId: b1, dedupeKey: `nps:baja:${b1}:2026-12-10`,
            datos: { npsActual: 60, npsAnterior: 80, respuestasActual: 10, respuestasAnterior: 10, dias: 7 },
        });
        expect(await correr(detectorNps, B)).toBe(2); // global y sucursal
        const fb = await novedades(B.id, 'nps_en_baja');
        expect(new Set(fb.map((f) => f.branchId))).toEqual(new Set([null, b3]));
        expect(fb.map((f) => f.dedupeKey).sort()).toEqual([`nps:baja:0:2026-12-10`, `nps:baja:${b3}:2026-12-10`].sort());
        // segunda corrida el mismo día: la clave por fecha local no duplica
        expect(await correr(detectorNps, A)).toBe(0);
        expect(await novedades(A.id, 'nps_en_baja')).toHaveLength(1);
    });
});

describe('caja (BD real)', () => {
    it('turno abierto desde ayer 08:00 → caja_turno_prolongado de A y nada de B', async () => {
        const A = await empresa(); const B = await empresa();
        const b1 = await sucursal(A); const b3 = await sucursal(B);
        const cajaA = await prisma.cashRegister.create({ data: { companyId: A.id, branchId: b1, name: `Caja ${RUN}` } });
        const cajaB = await prisma.cashRegister.create({ data: { companyId: B.id, branchId: b3, name: `Caja ${RUN}` } });
        const viejo = await prisma.cashShift.create({ data: { companyId: A.id, cashRegisterId: cajaA.id, userId: A.userId, startAmount: 500, startDate: new Date('2026-12-09T14:00:00.000Z') } });
        await prisma.cashShift.create({ data: { companyId: A.id, cashRegisterId: cajaA.id, userId: A.userId, startAmount: 500, startDate: hace(HOUR) } });
        await prisma.cashShift.create({ data: { companyId: B.id, cashRegisterId: cajaB.id, userId: B.userId, startAmount: 500, startDate: hace(HOUR) } });
        expect(await correr(detectorCaja, A)).toBe(1);
        const f = await novedades(A.id, 'caja_turno_prolongado');
        expect(f).toHaveLength(1);
        expect(f[0]).toMatchObject({ branchId: b1, dedupeKey: `caja:${viejo.id}:PROLONGADO`, datos: { turnoId: viejo.id, horasAbierto: 28 } });
        expect(await correr(detectorCaja, B)).toBe(0);
        expect(await correr(detectorCaja, A)).toBe(0); // ya avisado
    });

    it('efectivo alto con el fondo inicial, entradas y salidas, y override de la sucursal', async () => {
        const A = await empresa();
        const b1 = await sucursal(A);
        await ajuste(A, b1, 'dot_cash_high_amount', '30000');
        const caja = await prisma.cashRegister.create({ data: { companyId: A.id, branchId: b1, name: `Caja ${RUN}` } });
        const t = await prisma.cashShift.create({ data: { companyId: A.id, cashRegisterId: caja.id, userId: A.userId, startAmount: 1000, startDate: hace(HOUR) } });
        await prisma.cashMovement.createMany({ data: [
            { shiftId: t.id, type: 'IN', amount: 30000 }, { shiftId: t.id, type: 'IN', amount: 500.5 }, { shiftId: t.id, type: 'OUT', amount: 400.25 },
        ] });
        expect(await correr(detectorCaja, A)).toBe(1); // 1000 + 30500.5 - 400.25 = 31100.25
        expect((await novedades(A.id, 'caja_efectivo_alto'))[0]).toMatchObject({
            dedupeKey: `caja:${t.id}:EFECTIVO:1`, datos: { turnoId: t.id, efectivoEsperado: 31100.25, tope: 30000 },
        });
    });
});

describe('barrido (BD real)', () => {
    it('horas extra PENDING sin novedad → la crea; ya con novedad → no duplica; decidida o de más de 2 h → nada; nada de B en A', async () => {
        const A = await empresa(); const B = await empresa();
        const b1 = await sucursal(A); const b3 = await sucursal(B);
        const hx = (e: Empresa, over: Record<string, unknown> = {}) => prisma.overtimeRequest.create({
            data: { companyId: e.id, userId: e.userId, date: new Date('2026-12-10'), requestedMinutes: 30, reason: 'Cierre', requestedById: e.userId, createdAt: hace(30 * MIN), ...over },
        });
        const falta = await hx(A);
        const conNovedad = await hx(A);
        await prisma.dotNovedad.create({ data: {
            companyId: A.id, tipo: 'solicitud_rh_nueva', branchId: b1, datos: { id: conNovedad.id, permiso: false }, dedupeKey: `rh:HORAS_EXTRA:${conNovedad.id}`,
            urgente: true, agrupada: false, creadoEn: T0, visibleDesde: T0, venceEn: new Date(T0.getTime() + 24 * HOUR),
        } });
        await hx(A, { status: 'APPROVED' });
        await hx(A, { createdAt: hace(3 * HOUR) });
        const deB = await hx(B);

        await correr(detectorBarrido, A);
        const fa = await novedades(A.id, 'solicitud_rh_nueva');
        expect(fa.map((f) => f.dedupeKey).sort()).toEqual([`rh:HORAS_EXTRA:${falta.id}`, `rh:HORAS_EXTRA:${conNovedad.id}`].sort());
        expect(fa.find((f) => f.dedupeKey === `rh:HORAS_EXTRA:${falta.id}`)).toMatchObject({ branchId: b1, urgente: true, datos: { id: falta.id, permiso: false } });
        await correr(detectorBarrido, A); // segunda pasada: nada nuevo
        expect(await novedades(A.id, 'solicitud_rh_nueva')).toHaveLength(2);
        expect(fa.some((f) => (f.datos as { id: number }).id === deB.id)).toBe(false);
        await correr(detectorBarrido, B);
        const fb = await novedades(B.id, 'solicitud_rh_nueva');
        expect(fb).toHaveLength(1);
        expect(fb[0]).toMatchObject({ branchId: b3, datos: { id: deB.id } });
    });

    it('permisos PENDING enviados hace menos de 2 h se recuperan; borradores y viejos no', async () => {
        const A = await empresa();
        const b1 = await sucursal(A);
        const tipo = await prisma.leaveType.create({ data: { companyId: A.id, code: `T${RUN}`.slice(0, 50), name: 'Permiso' } });
        const permiso = (over: Record<string, unknown>) => prisma.leaveRequest.create({
            data: {
                companyId: A.id, userId: A.userId, branchId: b1, leaveTypeId: tipo.id, startDate: new Date('2027-01-05'), endDate: new Date('2027-01-05'),
                fraction: 'FULL_DAY', requestedAmount: 1, balanceUnit: 'DAYS', reason: 'Cita', requestedById: A.userId, ...over,
            },
        });
        const ok = await permiso({ status: 'PENDING', submittedAt: hace(20 * MIN) });
        await permiso({ status: 'DRAFT', submittedAt: null });
        await permiso({ status: 'PENDING', submittedAt: hace(5 * HOUR) });
        await correr(detectorBarrido, A);
        const f = await novedades(A.id, 'solicitud_rh_nueva');
        expect(f).toHaveLength(1);
        expect(f[0]).toMatchObject({ dedupeKey: `rh:PERMISO:${ok.id}`, branchId: b1, datos: { id: ok.id, permiso: true } });
    });

    it('barrido de encuestas y cierres forzados con A y B conectadas → cada uno en su empresa', async () => {
        const A = await empresa(); const B = await empresa();
        const b1 = await sucursal(A); const b3 = await sucursal(B);
        await encuestas(A, b1, [2], hace(10 * HOUR)); await encuestas(B, b3, [1], hace(10 * HOUR)); // previas: solo inicializan
        await correr(detectorBarrido, A); await correr(detectorBarrido, B);
        expect(await novedades(A.id, 'cliente_inconforme')).toHaveLength(0);

        await encuestas(A, b1, [3, 9, 0], hace(10 * MIN)); await encuestas(B, b3, [4], hace(10 * MIN));
        const cajaA = await prisma.cashRegister.create({ data: { companyId: A.id, branchId: b1, name: `Caja ${RUN}` } });
        const cajaB = await prisma.cashRegister.create({ data: { companyId: B.id, branchId: b3, name: `Caja ${RUN}` } });
        const forzado = (e: Empresa, caja: number) => prisma.cashShift.create({
            data: { companyId: e.id, cashRegisterId: caja, userId: e.userId, startAmount: 100, startDate: hace(5 * HOUR), endDate: hace(20 * MIN), forceClosed: true, difference: -100 },
        });
        const turnoA = await forzado(A, cajaA.id); const turnoB = await forzado(B, cajaB.id);

        await correr(detectorBarrido, A); await correr(detectorBarrido, B);
        const ia = await novedades(A.id, 'cliente_inconforme');
        expect(ia.map((f) => (f.datos as { nps: number }).nps).sort()).toEqual([0, 3]);
        expect(ia.every((f) => f.branchId === b1)).toBe(true);
        const ib = await novedades(B.id, 'cliente_inconforme');
        expect(ib).toHaveLength(1);
        expect(ib[0]).toMatchObject({ branchId: b3, datos: { nps: 4 } });
        const ca = await novedades(A.id, 'caja_descuadrada');
        expect(ca).toHaveLength(1);
        expect(ca[0]).toMatchObject({ branchId: b1, dedupeKey: `caja:${turnoA.id}:FORZADO`, datos: { turnoId: turnoA.id, forzado: true, diferencia: -100 } });
        expect((await novedades(B.id, 'caja_descuadrada'))[0].dedupeKey).toBe(`caja:${turnoB.id}:FORZADO`);
        // tercera pasada: el cursor ya avanzó y las claves existen
        await correr(detectorBarrido, A);
        expect(await novedades(A.id, 'cliente_inconforme')).toHaveLength(2);
        expect(await novedades(A.id, 'caja_descuadrada')).toHaveLength(1);
    });
});
