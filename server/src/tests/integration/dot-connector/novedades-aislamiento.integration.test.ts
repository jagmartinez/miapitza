import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, jest } from '@jest/globals';
import crypto from 'node:crypto';
import express, { type Express } from 'express';
import request from 'supertest';
import prisma from '../../../utils/prisma';
import { invalidatePermissionCache } from '../../../middlewares/auth';
import { createDotConnector } from '../../../dot-connector';
import { newOpaqueToken, sha256Hex } from '../../../dot-connector/crypto';
import { createCode, upsertClient } from '../../../dot-connector/repo';
import type { TipoNovedad } from '../../../dot-connector/novedades/catalogo';
import { ENTREGA_INTERVALO_MIN_MS } from '../../../dot-connector/novedades/constantes';
import { fijarRelojNovedades, insertNovedad, type NovedadNueva } from '../../../dot-connector/novedades/repo';
import { McpHttpClient } from './mcp-client';
import { REDIRECT, makeTestCfg } from './test-app';

/**
 * Tools `novedades` y `confirmar_novedades` sobre la BD de integración, por /mcp real (token OAuth, registro
 * real de tools). Cada prueba crea sus empresas A y B, cada una con conexión activa; en A hay dos ADMIN (U1 y U2).
 */

const RUN = `${Date.now()}_${process.pid}`;
const CLIENT = `dot-nov-${RUN}`;
const RESOURCE = 'https://dot.test/mcp';
const A_MARK = 'EMPRESA_A_VISIBLE';
const B_MARK = 'EMPRESA_B_SECRETO';
const MIN = 60_000;
const DAY = 86_400_000;

interface Mundo {
    companyId: number;
    branchId: number;
    roleId: number;
    admins: number[];
    leaveId: number;
    shiftId: number;
    productId: number;
    /** ids de novedad por tipo sembrado. */
    nov: Record<string, number>;
}

let seq = 0;
let key = 0;
let T0: Date;
let reloj = 0;
let app: Express;
let handle: ReturnType<typeof createDotConnector>;

const ahora = () => new Date(T0.getTime() + reloj);

async function fila(companyId: number, tipo: TipoNovedad, over: Partial<NovedadNueva> = {}): Promise<number> {
    key += 1;
    const n: NovedadNueva = {
        companyId, tipo, branchId: null, datos: { id: key }, dedupeKey: `nov:${RUN}:${key}`,
        urgente: false, agrupada: false, creadoEn: T0, visibleDesde: T0, venceEn: new Date(T0.getTime() + 30 * DAY), ...over,
    };
    expect(await insertNovedad(n)).toBe('creada');
    return (await prisma.dotNovedad.findFirstOrThrow({ where: { companyId, dedupeKey: n.dedupeKey } })).id;
}

async function seedMundo(mark: string, nAdmins: number): Promise<Mundo> {
    seq += 1;
    const tag = `${RUN}_${seq}`;
    const company = await prisma.company.create({ data: { name: `DOT_NOV_${mark}_${tag}`, active: true } });
    const companyId = company.id;
    const perms = ['hr.workforce.read', 'surveys.view'];
    for (const name of perms) await prisma.permission.upsert({ where: { name }, update: {}, create: { name, description: name } });
    const role = await prisma.role.create({ data: { name: 'ADMIN', companyId, permissions: { connect: perms.map(name => ({ name })) } } });
    const waiter = await prisma.role.create({ data: { name: 'MESERO', companyId } });
    const branch = await prisma.branch.create({ data: { companyId, name: `Sucursal ${mark}`, code: `S${tag}` } });
    const user = (name: string, roleId: number, extra: Record<string, unknown> = {}) => prisma.user.create({
        data: {
            name, email: `dot_nov_${tag}_${name.replace(/\W/g, '')}@example.test`, username: `dot_nov_${tag}_${name.replace(/\W/g, '')}`,
            password: 'x', roleId, companyId, status: 'ACTIVE', mustChangePassword: false, passwordChangedAt: new Date(), ...extra,
        },
    });
    const employee = await user(`Empleado ${mark}`, waiter.id, { branchId: branch.id });
    const admins: number[] = [];
    for (let i = 1; i <= nAdmins; i++) admins.push((await user(`Admin${i} ${mark}`, role.id)).id);

    const day = new Date('2026-12-15T00:00:00Z');
    const leaveType = await prisma.leaveType.create({ data: { companyId, code: `VAC${tag}`, name: 'Vacaciones' } });
    const leave = await prisma.leaveRequest.create({
        data: {
            companyId, userId: employee.id, branchId: branch.id, leaveTypeId: leaveType.id, startDate: day, endDate: day, fraction: 'FULL_DAY',
            requestedAmount: 1, balanceUnit: 'DAYS', reason: `Permiso ${mark}`, status: 'PENDING', requestedById: employee.id, submittedAt: new Date(),
        },
    });
    const register = await prisma.cashRegister.create({ data: { companyId, branchId: branch.id, name: `Caja ${mark}` } });
    const shift = await prisma.cashShift.create({ data: { companyId, cashRegisterId: register.id, userId: employee.id, startDate: new Date(), startAmount: 0 } });
    const product = await prisma.product.create({ data: { companyId, name: `Producto ${mark}`, unit: 'kg', minStock: 10, active: true } });

    const nov: Record<string, number> = {
        rh: await fila(companyId, 'solicitud_rh_nueva', { urgente: true, branchId: branch.id, datos: { id: leave.id, permiso: true } }),
        caja: await fila(companyId, 'caja_descuadrada', { urgente: true, branchId: branch.id, datos: { turnoId: shift.id, diferencia: -80, tolerancia: 50, forzado: true } }),
        stock: await fila(companyId, 'stock_critico', { datos: { productos: [{ productoId: product.id, existencia: 1, minimo: 10 }], total: 1, recordatorio: false } }),
        inconforme: await fila(companyId, 'cliente_inconforme', { branchId: branch.id, datos: { encuestaId: 1, nps: 2 } }),
        nps: await fila(companyId, 'nps_en_baja', { datos: { npsActual: 10, npsAnterior: 40, respuestasActual: 9, respuestasAnterior: 12, dias: 7 } }),
        ocupacion: await fila(companyId, 'ocupacion_alta', { datos: { porcentaje: 90, umbral: 80, ocupadas: 9, mesas: 10 } }),
    };
    return { companyId, branchId: branch.id, roleId: role.id, admins, leaveId: leave.id, shiftId: shift.id, productId: product.id, nov };
}

/** Conecta al usuario como lo haría ChatGPT: código + PKCE + /token; devuelve un cliente MCP por HTTP. */
async function conectar(m: Mundo, userId: number): Promise<McpHttpClient> {
    const code = newOpaqueToken();
    const verifier = crypto.randomBytes(32).toString('base64url');
    const challenge = crypto.createHash('sha256').update(verifier).digest('base64url');
    await createCode({
        codeHash: sha256Hex(code), clientId: CLIENT, userId, companyId: m.companyId, scopes: ['dot:read'],
        codeChallenge: challenge, redirectUri: REDIRECT, resource: RESOURCE, replaceExisting: true,
    }, new Date());
    const res = await request(app).post('/token').type('form').send({
        grant_type: 'authorization_code', client_id: CLIENT, code, code_verifier: verifier, redirect_uri: REDIRECT, resource: RESOURCE,
    });
    expect(res.status).toBe(200);
    return new McpHttpClient(app, res.body.access_token);
}

interface Salida { isError?: boolean; content: Array<{ text: string }>; structuredContent?: Record<string, any> }
async function llamar(c: McpHttpClient, name: string, args: Record<string, unknown> = {}): Promise<Salida> {
    const r = await c.callTool(name, args);
    expect(r.status).toBe(200);
    expect(r.response?.result).toBeDefined();
    return r.response.result as Salida;
}
const idsDe = (r: Salida): number[] => [
    ...r.structuredContent!.novedades.map((n: any) => n.id),
    ...r.structuredContent!.agrupadas.flatMap((g: any) => g.ids),
];

beforeAll(async () => {
    T0 = new Date(Math.floor(Date.now() / 1000) * 1000);
    await upsertClient({ clientId: CLIENT, kind: 'DCR', redirectUris: [REDIRECT] }, new Date());
    handle = createDotConnector(makeTestCfg());
    app = express();
    app.use(express.json());
    app.use(express.urlencoded({ extended: true }));
    app.use(handle.router);
});

beforeEach(() => {
    jest.spyOn(console, 'log').mockImplementation(() => undefined);
    invalidatePermissionCache();
    reloj = 0;
    fijarRelojNovedades(ahora);
});

afterEach(() => fijarRelojNovedades(null));

afterAll(async () => {
    handle.stop();
    await prisma.$disconnect();
});

describe('novedades: aislamiento por empresa y entrega por usuario', () => {
    it('control positivo: novedades de U1 trae lo de A, con los permisos de cada tipo', async () => {
        const A = await seedMundo(A_MARK, 2);
        const u1 = await conectar(A, A.admins[0]);
        const r = await llamar(u1, 'novedades');
        expect(r.isError).toBeFalsy();
        expect(idsDe(r).sort()).toEqual(Object.values(A.nov).sort());
        const json = JSON.stringify(r.structuredContent);
        expect(json).toContain(A_MARK);
        const rh = r.structuredContent!.novedades.find((n: any) => n.id === A.nov.rh);
        expect(rh).toMatchObject({ tipo: 'solicitud_rh_nueva', urgente: true, siguePendiente: true, sucursal: { id: A.branchId, nombre: `Sucursal ${A_MARK}` } });
        expect(rh.enlace).toBe('https://app.dot.test/configuracion/asistente-ia/propuestas');
        // Es la primera lectura: trae el estado actual.
        expect(r.structuredContent!.estadoActual).toMatchObject({ pendientesRh: { horasExtra: 0, permisos: 1 }, turnosAbiertos: 1 });
        // Las urgentes van primero.
        expect(r.structuredContent!.novedades.slice(0, 2).every((n: any) => n.urgente)).toBe(true);
    });

    it('aislamiento: nunca EMPRESA_B_SECRETO ni ids de B; la novedad con branchId de B sale con sucursal null', async () => {
        const A = await seedMundo(A_MARK, 2);
        const B = await seedMundo(B_MARK, 1);
        // Un branchId de B guardado a propósito en una novedad de A.
        const ajena = await fila(A.companyId, 'cliente_inconforme', { branchId: B.branchId, datos: { encuestaId: 2, nps: 1 } });
        // B ya tiene su conexión activa y sus lecturas antes de que A lea: el aislamiento se prueba con las dos conectadas.
        const ub = await conectar(B, B.admins[0]);
        const rb = await llamar(ub, 'novedades');
        const u1 = await conectar(A, A.admins[0]);
        const r = await llamar(u1, 'novedades');
        const json = JSON.stringify(r);
        expect(json).not.toContain(B_MARK);
        expect(json).not.toContain(`Sucursal ${B_MARK}`);
        const propios = new Set(idsDe(r));
        for (const id of Object.values(B.nov)) expect(propios.has(id)).toBe(false);
        expect(r.structuredContent!.novedades.find((n: any) => n.id === ajena).sucursal).toBeNull();

        // La inversa: B solo ve lo suyo.
        expect(JSON.stringify(rb)).not.toContain(A_MARK);
        expect(idsDe(rb).sort()).toEqual(Object.values(B.nov).sort());
    });

    it('un id de una solicitud de B dentro de una novedad de A no resuelve nombres de B', async () => {
        const A = await seedMundo(A_MARK, 1);
        const B = await seedMundo(B_MARK, 1);
        const rhB = await fila(A.companyId, 'solicitud_rh_nueva', { urgente: true, datos: { id: B.leaveId, permiso: true } });
        const stockB = await fila(A.companyId, 'stock_critico', { datos: { productos: [{ productoId: B.productId, existencia: 0, minimo: 5 }], total: 1, recordatorio: false } });
        const cajaB = await fila(A.companyId, 'caja_descuadrada', { urgente: true, datos: { turnoId: B.shiftId, diferencia: -90, tolerancia: 50, forzado: false } });
        await llamar(await conectar(B, B.admins[0]), 'novedades');
        const r = await llamar(await conectar(A, A.admins[0]), 'novedades');
        expect(JSON.stringify(r)).not.toContain(B_MARK);
        const por = (id: number) => r.structuredContent!.novedades.find((n: any) => n.id === id);
        expect(por(rhB)).toMatchObject({ siguePendiente: null, textoNoConfiable: null });
        expect(por(cajaB).textoNoConfiable).toBeNull();
        expect(por(stockB).datos.productos[0].textoNoConfiable.producto).toBeNull();
    });

    it('confirmar_novedades con ids de B → ignoradas, y las filas de B siguen sin cerrar para el ADMIN de B', async () => {
        const A = await seedMundo(A_MARK, 1);
        const B = await seedMundo(B_MARK, 1);
        const ub = await conectar(B, B.admins[0]);
        const rb = await llamar(ub, 'novedades');
        const idsB = idsDe(rb);
        expect(idsB.length).toBeGreaterThan(0);

        const u1 = await conectar(A, A.admins[0]);
        const c = await llamar(u1, 'confirmar_novedades', { ids: idsB });
        expect(c.isError).toBeFalsy();
        expect(c.structuredContent).toMatchObject({ confirmadas: 0, ignoradas: idsB.length });
        const abiertas = await prisma.dotNovedadEntrega.count({ where: { companyId: B.companyId, userId: B.admins[0], cerradaEn: null, novedadId: { in: idsB } } });
        expect(abiertas).toBe(idsB.length);
        const rb2 = await llamar(ub, 'novedades');
        expect(idsDe(rb2).sort()).toEqual(idsB.sort());
    });

    it('leer sin confirmar → la siguiente lectura lo repite; confirmado → no (Review Focus 1)', async () => {
        const A = await seedMundo(A_MARK, 1);
        const u1 = await conectar(A, A.admins[0]);
        const r1 = await llamar(u1, 'novedades');
        reloj += 11 * MIN;
        const r2 = await llamar(u1, 'novedades');
        expect(idsDe(r2).sort()).toEqual(idsDe(r1).sort());
        expect(r2.structuredContent!.novedades.find((n: any) => n.id === A.nov.rh).urgente).toBe(true);
        expect(r2.structuredContent!.estadoActual).toBeUndefined();

        const c = await llamar(u1, 'confirmar_novedades', { ids: idsDe(r2) });
        expect(c.structuredContent).toMatchObject({ confirmadas: idsDe(r2).length, ignoradas: 0 });
        expect(c.content[0].text).toBe(`Confirmadas ${idsDe(r2).length}.`);
        reloj += 11 * MIN;
        const r3 = await llamar(u1, 'novedades');
        expect(r3.structuredContent!.novedades).toEqual([]);
        expect(r3.content[0].text).toBe('Sin novedades.');
        // Confirmar de nuevo ya no cuenta.
        expect((await llamar(u1, 'confirmar_novedades', { ids: [A.nov.rh] })).structuredContent).toMatchObject({ confirmadas: 0, ignoradas: 1 });
    });

    it('U1 confirma; U2 sigue viéndolas (una conexión activa por empresa: U2 reemplaza a U1) y U1 conserva lo suyo', async () => {
        const A = await seedMundo(A_MARK, 2);
        const u1 = await conectar(A, A.admins[0]);
        const r1 = await llamar(u1, 'novedades');
        await llamar(u1, 'confirmar_novedades', { ids: idsDe(r1) });
        reloj += 11 * MIN;
        expect((await llamar(u1, 'novedades')).structuredContent!.novedades).toEqual([]);

        const u2 = await conectar(A, A.admins[1]);
        const r2 = await llamar(u2, 'novedades');
        expect(idsDe(r2).sort()).toEqual(Object.values(A.nov).sort());
        // Un token de U1 ya no sirve (la empresa tiene una sola conexión), pero sus filas siguen cerradas.
        expect((await u1.callTool('novedades')).status).toBe(401);
        const filasU1 = await prisma.dotNovedadEntrega.count({ where: { userId: A.admins[0], cerradaEn: { not: null }, cierre: 'CONFIRMADA' } });
        expect(filasU1).toBe(Object.values(A.nov).length);
        const abiertasU2 = await prisma.dotNovedadEntrega.count({ where: { userId: A.admins[1], cerradaEn: null } });
        expect(abiertasU2).toBe(Object.values(A.nov).length);
        const u1b = await conectar(A, A.admins[0]);
        reloj += 11 * MIN;
        expect((await llamar(u1b, 'novedades')).structuredContent!.novedades).toEqual([]);
    });

    it('normal sin confirmar → con lecturas separadas por 11 min, a la 4ª ya no sale (AGOTADA); urgente sigue', async () => {
        const A = await seedMundo(A_MARK, 1);
        const u1 = await conectar(A, A.admins[0]);
        const paso = ENTREGA_INTERVALO_MIN_MS + MIN;
        const salidas: number[][] = [];
        for (let i = 0; i < 4; i++) {
            salidas.push(idsDe(await llamar(u1, 'novedades')));
            reloj += paso;
        }
        expect(salidas[0]).toContain(A.nov.inconforme);
        expect(salidas[2]).toContain(A.nov.inconforme);
        expect(salidas[3]).not.toContain(A.nov.inconforme);
        expect(salidas[3]).toContain(A.nov.rh);
        expect(salidas[3]).toContain(A.nov.caja);
        const e = await prisma.dotNovedadEntrega.findUniqueOrThrow({ where: { novedadId_userId: { novedadId: A.nov.inconforme, userId: A.admins[0] } } });
        expect(e).toMatchObject({ entregas: 3, cierre: 'AGOTADA' });
    });

    it('5 lecturas en 3 min → una normal sigue saliendo y su fila tiene entregas = 1 (N-1)', async () => {
        const A = await seedMundo(A_MARK, 1);
        const u1 = await conectar(A, A.admins[0]);
        for (let i = 0; i < 5; i++) {
            const r = await llamar(u1, 'novedades');
            expect(idsDe(r)).toContain(A.nov.inconforme);
            reloj += 36_000;
        }
        const e = await prisma.dotNovedadEntrega.findUniqueOrThrow({ where: { novedadId_userId: { novedadId: A.nov.inconforme, userId: A.admins[0] } } });
        expect(e.entregas).toBe(1);
        expect(e.cerradaEn).toBeNull();
    });

    it('reconexión del mismo usuario (familia nueva) → conserva sus confirmaciones', async () => {
        const A = await seedMundo(A_MARK, 1);
        const viejo = await conectar(A, A.admins[0]);
        const r1 = await llamar(viejo, 'novedades');
        await llamar(viejo, 'confirmar_novedades', { ids: idsDe(r1) });
        const familias = await prisma.oAuthGrant.findMany({ where: { userId: A.admins[0] }, select: { familyId: true } });

        const nuevo = await conectar(A, A.admins[0]);
        const despues = await prisma.oAuthGrant.findMany({ where: { userId: A.admins[0], revokedAt: null }, select: { familyId: true } });
        expect(despues).toHaveLength(1);
        expect(familias.map(f => f.familyId)).not.toContain(despues[0].familyId);
        reloj += 11 * MIN;
        const r2 = await llamar(nuevo, 'novedades');
        expect(r2.structuredContent!.novedades).toEqual([]);
        // Y una novedad nueva sí llega por la familia nueva.
        const fresca = await fila(A.companyId, 'cliente_inconforme', { creadoEn: ahora(), visibleDesde: ahora(), datos: { encuestaId: 9, nps: 0 } });
        expect(idsDe(await llamar(nuevo, 'novedades'))).toEqual([fresca]);
    });

    it('ADMIN al que se le quita hr.workforce.read no recibe solicitud_rh_nueva; se le devuelve → vuelve a recibirla mientras no venza (Review Focus 5)', async () => {
        const A = await seedMundo(A_MARK, 1);
        const u1 = await conectar(A, A.admins[0]);
        const rol = { where: { id: A.roleId } };
        await prisma.role.update({ ...rol, data: { permissions: { disconnect: [{ name: 'hr.workforce.read' }] } } });
        invalidatePermissionCache();
        const sin = await llamar(u1, 'novedades');
        expect(idsDe(sin)).not.toContain(A.nov.rh);
        expect(idsDe(sin)).toContain(A.nov.caja);
        expect(sin.structuredContent!.estadoActual.pendientesRh).toBeUndefined();
        // Lo oculto por permiso ni se entrega ni se cierra.
        expect(await prisma.dotNovedadEntrega.count({ where: { novedadId: A.nov.rh } })).toBe(0);
        // Confirmar su id tampoco lo cierra: nunca se le entregó.
        expect((await llamar(u1, 'confirmar_novedades', { ids: [A.nov.rh] })).structuredContent).toMatchObject({ confirmadas: 0, ignoradas: 1 });

        await prisma.role.update({ ...rol, data: { permissions: { connect: [{ name: 'hr.workforce.read' }] } } });
        invalidatePermissionCache();
        reloj += 11 * MIN;
        const con = await llamar(u1, 'novedades');
        expect(idsDe(con)).toContain(A.nov.rh);
    });

    it('fila insertada con creadoEn y visibleDesde 8 s antes de la última lectura → sale en la siguiente (C2)', async () => {
        const A = await seedMundo(A_MARK, 1);
        const u1 = await conectar(A, A.admins[0]);
        await llamar(u1, 'novedades');
        reloj += 10_000;
        const tarde = await fila(A.companyId, 'cliente_inconforme', {
            creadoEn: new Date(ahora().getTime() - 18_000), visibleDesde: new Date(ahora().getTime() - 18_000), datos: { encuestaId: 77, nps: 1 },
        });
        reloj += 1000;
        expect(idsDe(await llamar(u1, 'novedades'))).toContain(tarde);
    });

    it('confirmar_novedades como primera llamada no cuenta como lectura: la primera lectura real trae estadoActual', async () => {
        const A = await seedMundo(A_MARK, 1);
        const u1 = await conectar(A, A.admins[0]);
        await llamar(u1, 'confirmar_novedades', { ids: [A.nov.rh] });
        expect(await prisma.dotNovedadesLector.findUnique({ where: { userId: A.admins[0] } })).toBeNull();
        const r = await llamar(u1, 'novedades');
        expect(r.structuredContent!.estadoActual).toBeDefined();
    });

    it('cada llamada deja AuditLog DOT_TOOL_READ con la tool', async () => {
        const A = await seedMundo(A_MARK, 1);
        const u1 = await conectar(A, A.admins[0]);
        const r = await llamar(u1, 'novedades');
        await llamar(u1, 'confirmar_novedades', { ids: [idsDe(r)[0]] });
        const filas = await prisma.auditLog.findMany({ where: { companyId: A.companyId, userId: A.admins[0], action: 'DOT_TOOL_READ' } });
        const tools = filas.map(f => (f.details as { tool?: string }).tool).sort();
        expect(tools).toEqual(['confirmar_novedades', 'novedades']);
    });

    it('tools/list incluye las dos tools con readOnlyHint', async () => {
        const A = await seedMundo(A_MARK, 1);
        const u1 = await conectar(A, A.admins[0]);
        const list = await u1.listTools();
        const tools = list.response.result.tools as Array<{ name: string; annotations?: Record<string, unknown> }>;
        for (const name of ['novedades', 'confirmar_novedades']) {
            expect(tools.find(t => t.name === name)?.annotations).toMatchObject({ readOnlyHint: true, openWorldHint: false });
        }
    });
});
