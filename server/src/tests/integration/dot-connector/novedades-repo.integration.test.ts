import { afterAll, afterEach, describe, expect, it } from '@jest/globals';
import { randomUUID } from 'node:crypto';
import prisma from '../../../utils/prisma';
import type { TipoNovedad } from '../../../dot-connector/novedades/catalogo';
import { ENTREGA_INTERVALO_MIN_MS, PURGA_LOTE, RETENCION_MS } from '../../../dot-connector/novedades/constantes';
import {
    activarSinEpisodio, asegurarEstado, avanzarEpisodioHasta, confirmarEntregas, contarRecientes, dbNow, devolverFlanco,
    empresasConConexion, fijarRelojNovedades, insertNovedad, leerEstado, pendientesDeUsuario, purgarNovedades,
    reclamarFlanco, reclamarRecordatorio, registrarEntregas, soltarFlanco, type NovedadNueva,
} from '../../../dot-connector/novedades/repo';

/** Repositorio de la bandeja de novedades sobre la BD de integración. Empresas A y B con grant activo; U1 y U2 ADMIN de A. */

const RUN = `${Date.now()}_${process.pid}`;
const MIN = 60_000;
const HOUR = 3_600_000;
const T0 = new Date('2026-12-10T12:00:00.000Z');
const companies: number[] = [];
const roles: number[] = [];
let seq = 0;

async function seedCompany(): Promise<number> {
    const c = await prisma.company.create({ data: { name: `DOT_NV_${RUN}_${companies.length}` } });
    companies.push(c.id);
    return c.id;
}
async function seedUser(companyId: number): Promise<number> {
    seq += 1;
    const tag = `${RUN}_${seq}`;
    const role = await prisma.role.create({ data: { name: `DOT_NV_ROLE_${tag}`, companyId } });
    roles.push(role.id);
    const u = await prisma.user.create({
        data: { name: `Dot nv ${tag}`, email: `dot_nv_${tag}@example.test`, username: `dot_nv_${tag}`, password: 'x', roleId: role.id, companyId, status: 'ACTIVE' },
    });
    return u.id;
}
async function seedGrant(companyId: number, userId: number, over: { revokedAt?: Date; familyExpiresAt?: Date } = {}) {
    await prisma.oAuthGrant.create({
        data: { familyId: randomUUID(), clientId: `dot-nv-${RUN}`, userId, companyId, scopes: ['dot:read'], resource: 'https://dot.test/mcp', authStamp: 'a'.repeat(64), ...over },
    });
}
let key = 0;
const nueva = (companyId: number, over: Partial<NovedadNueva> = {}): NovedadNueva => {
    key += 1;
    return {
        companyId, tipo: 'cliente_inconforme' as TipoNovedad, branchId: 1, datos: { id: key }, dedupeKey: `k:${RUN}:${key}`,
        urgente: false, agrupada: false, creadoEn: T0, visibleDesde: T0, venceEn: new Date(T0.getTime() + 24 * HOUR), ...over,
    };
};
const idDe = async (companyId: number, dedupeKey: string) => (await prisma.dotNovedad.findFirstOrThrow({ where: { companyId, dedupeKey } })).id;
const crear = async (companyId: number, over: Partial<NovedadNueva> = {}) => {
    const n = nueva(companyId, over);
    expect(await insertNovedad(n)).toBe('creada');
    return idDe(companyId, n.dedupeKey);
};
const entrega = (novedadId: number, userId: number) => prisma.dotNovedadEntrega.findUniqueOrThrow({ where: { novedadId_userId: { novedadId, userId } } });

afterEach(() => fijarRelojNovedades(null));
afterAll(async () => {
    await prisma.dotNovedad.deleteMany({ where: { companyId: { in: companies } } });
    await prisma.dotDetectorEstado.deleteMany({ where: { companyId: { in: companies } } });
    await prisma.dotNovedadesLector.deleteMany({ where: { companyId: { in: companies } } });
    await prisma.oAuthGrant.deleteMany({ where: { companyId: { in: companies } } });
    await prisma.user.deleteMany({ where: { companyId: { in: companies } } });
    await prisma.role.deleteMany({ where: { id: { in: roles } } });
    await prisma.company.deleteMany({ where: { id: { in: companies } } });
});

async function mundo() {
    const a = await seedCompany(); const b = await seedCompany();
    const u1 = await seedUser(a); const u2 = await seedUser(a); const ub = await seedUser(b);
    await seedGrant(a, u1); await seedGrant(b, ub);
    return { a, b, u1, u2, ub };
}

describe('novedades repo (BD real)', () => {
    it('insertNovedad duplicada → duplicada; la misma clave en A y B → dos filas', async () => {
        const { a, b } = await mundo();
        const n = nueva(a, { dedupeKey: `dup:${RUN}` });
        expect(await insertNovedad(n)).toBe('creada');
        expect(await insertNovedad(n)).toBe('duplicada');
        expect(await insertNovedad({ ...n, companyId: b })).toBe('creada');
        expect(await prisma.dotNovedad.count({ where: { dedupeKey: `dup:${RUN}` } })).toBe(2);
    });

    it('pendientesDeUsuario: urgentes primero, luego (visibleDesde, id); excluye vencidas, futuras, tipos fuera de la lista y cerradas', async () => {
        const { a, u1 } = await mundo();
        const now = new Date(T0.getTime() + HOUR);
        const normalTemprana = await crear(a, { visibleDesde: new Date(T0.getTime() - 2 * HOUR) });
        const normalTardia = await crear(a, { visibleDesde: T0 });
        const normalTardia2 = await crear(a, { visibleDesde: T0 });
        const urgente = await crear(a, { urgente: true, tipo: 'caja_descuadrada', visibleDesde: T0 });
        await crear(a, { visibleDesde: new Date(now.getTime() + MIN) });
        await crear(a, { venceEn: new Date(now.getTime() - MIN) });
        await crear(a, { tipo: 'stock_critico' });
        const cerrada = await crear(a);
        await registrarEntregas(a, u1, [{ id: cerrada, urgente: false }], now);
        await confirmarEntregas(a, u1, [cerrada], now);
        const r = await pendientesDeUsuario(a, u1, now, 10, ['cliente_inconforme', 'caja_descuadrada']);
        expect(r.filas.map((f) => f.id)).toEqual([urgente, normalTemprana, normalTardia, normalTardia2]);
        expect(r.hayMas).toBe(false);
        const corto = await pendientesDeUsuario(a, u1, now, 2, ['cliente_inconforme', 'caja_descuadrada']);
        expect(corto.filas.map((f) => f.id)).toEqual([urgente, normalTemprana]);
        expect(corto.hayMas).toBe(true);
    });

    it('confirmación de U1 no afecta a U2', async () => {
        const { a, u1, u2 } = await mundo();
        const id = await crear(a);
        await registrarEntregas(a, u1, [{ id, urgente: false }], T0);
        await registrarEntregas(a, u2, [{ id, urgente: false }], T0);
        await confirmarEntregas(a, u1, [id], T0);
        expect((await pendientesDeUsuario(a, u1, T0, 10, ['cliente_inconforme'])).filas).toHaveLength(0);
        expect((await pendientesDeUsuario(a, u2, T0, 10, ['cliente_inconforme'])).filas.map((f) => f.id)).toEqual([id]);
    });

    it('confirmarEntregas ignora ids no entregados, de B o ya cerrados', async () => {
        const { a, b, u1, ub } = await mundo();
        const entregado = await crear(a); const sinEntregar = await crear(a); const deB = await crear(b);
        await registrarEntregas(a, u1, [{ id: entregado, urgente: false }], T0);
        await registrarEntregas(b, ub, [{ id: deB, urgente: false }], T0);
        expect(await confirmarEntregas(a, u1, [entregado, sinEntregar, deB], T0)).toEqual({ confirmadas: 1, ignoradas: 2 });
        expect(await confirmarEntregas(a, u1, [entregado], T0)).toEqual({ confirmadas: 0, ignoradas: 1 });
        expect((await entrega(deB, ub)).cerradaEn).toBeNull();
    });

    it('registrarEntregas: 3 entregas de una normal separadas por 11 min la cierran AGOTADA; una urgente sigue hasta la 12ª', async () => {
        const { a, u1 } = await mundo();
        const normal = await crear(a); const urgente = await crear(a, { urgente: true, tipo: 'caja_descuadrada' });
        const paso = ENTREGA_INTERVALO_MIN_MS + MIN;
        for (let i = 1; i <= 12; i++) {
            const now = new Date(T0.getTime() + (i - 1) * paso);
            await registrarEntregas(a, u1, [{ id: normal, urgente: false }, { id: urgente, urgente: true }], now);
            const n = await entrega(normal, u1); const u = await entrega(urgente, u1);
            if (i < 3) expect(n.cerradaEn).toBeNull();
            if (i >= 3) { expect(n.cierre).toBe('AGOTADA'); expect(n.entregas).toBe(3); }
            if (i < 12) expect(u.cerradaEn).toBeNull();
            else { expect(u.cierre).toBe('AGOTADA'); expect(u.entregas).toBe(12); }
        }
    });

    it('registrarEntregas: dos lecturas separadas por 2 min cuentan una sola entrega', async () => {
        const { a, u1 } = await mundo();
        const id = await crear(a);
        await registrarEntregas(a, u1, [{ id, urgente: false }], T0);
        await registrarEntregas(a, u1, [{ id, urgente: false }], new Date(T0.getTime() + 2 * MIN));
        const e = await entrega(id, u1);
        expect(e.entregas).toBe(1);
        expect(e.ultimaEn).toEqual(T0);
    });

    it('registrarEntregas no pisa una CONFIRMADA concurrente (aunque ya esté en el tope)', async () => {
        const { a, u1 } = await mundo();
        const id = await crear(a);
        const paso = ENTREGA_INTERVALO_MIN_MS + MIN;
        await registrarEntregas(a, u1, [{ id, urgente: false }], T0);
        // La confirmación llega entre la lectura y el registro: entregas ya en el tope y CONFIRMADA.
        await prisma.dotNovedadEntrega.update({
            where: { novedadId_userId: { novedadId: id, userId: u1 } },
            data: { entregas: 3, cerradaEn: new Date(T0.getTime() + paso), cierre: 'CONFIRMADA' },
        });
        await registrarEntregas(a, u1, [{ id, urgente: false }], new Date(T0.getTime() + 2 * paso));
        const e = await entrega(id, u1);
        expect(e.cierre).toBe('CONFIRMADA');
        expect(e.cerradaEn).toEqual(new Date(T0.getTime() + paso));
    });

    it('devolverFlanco restaura episodio, cambioEn y fecha previos; un reclamarFlanco posterior con la ventana de 4 h vuelve a dar el mismo episodio', async () => {
        const { a } = await mundo();
        await asegurarEstado(a, ['stock:1']);
        const ventana = 4 * HOUR;
        const previo = await reclamarFlanco(a, 'stock:1', T0, { fecha: '2026-12-09' });
        expect(previo).toEqual({ episodio: 1, cambioEnAnterior: null, fechaAnterior: null });
        await soltarFlanco(a, 'stock:1', new Date(T0.getTime() + 5 * HOUR));
        const t1 = new Date(T0.getTime() + 10 * HOUR);
        const r = await reclamarFlanco(a, 'stock:1', t1, { cambioAntesDe: new Date(t1.getTime() - ventana), fecha: '2026-12-10' });
        expect(r).toMatchObject({ episodio: 2, fechaAnterior: '2026-12-09' });
        expect(r!.cambioEnAnterior).toEqual(new Date(T0.getTime() + 5 * HOUR));
        expect(await devolverFlanco(a, 'stock:1', r!.episodio, r!.cambioEnAnterior, r!.fechaAnterior)).toBe(true);
        const e = await leerEstado(a, 'stock:1');
        expect(e).toMatchObject({ activo: false, episodio: 1, fecha: '2026-12-09' });
        expect(e!.cambioEn).toEqual(new Date(T0.getTime() + 5 * HOUR));
        const otra = await reclamarFlanco(a, 'stock:1', new Date(t1.getTime() + MIN), { cambioAntesDe: new Date(t1.getTime() + MIN - ventana), fecha: '2026-12-10' });
        expect(otra?.episodio).toBe(2);
    });

    it('devolverFlanco con otro episodio → false y sin cambios', async () => {
        const { a } = await mundo();
        await asegurarEstado(a, ['stock:2']);
        await reclamarFlanco(a, 'stock:2', T0);
        expect(await devolverFlanco(a, 'stock:2', 5, null, null)).toBe(false);
        expect(await leerEstado(a, 'stock:2')).toMatchObject({ activo: true, episodio: 1 });
    });

    it('activarSinEpisodio no activa un estado con cambioEn anterior a cambioDesde', async () => {
        const { a } = await mundo();
        await asegurarEstado(a, ['stock:3', 'stock:4']);
        // stock:3 vuelto por devolverFlanco con cambioEn nulo; stock:4 soltado hace 1 h.
        expect(await activarSinEpisodio(a, 'stock:3', T0, new Date(T0.getTime() - 4 * HOUR))).toBe(false);
        await reclamarFlanco(a, 'stock:4', new Date(T0.getTime() - 5 * HOUR));
        await soltarFlanco(a, 'stock:4', new Date(T0.getTime() - HOUR));
        expect(await activarSinEpisodio(a, 'stock:4', T0, new Date(T0.getTime() - 4 * HOUR))).toBe(true);
        const e = await leerEstado(a, 'stock:4');
        expect(e).toMatchObject({ activo: true, episodio: 1 });
        expect(e!.cambioEn).toEqual(new Date(T0.getTime() - HOUR));
        await soltarFlanco(a, 'stock:4', new Date(T0.getTime() - 10 * HOUR));
        expect(await activarSinEpisodio(a, 'stock:4', T0, new Date(T0.getTime() - 4 * HOUR))).toBe(false);
    });

    it('fijarRelojNovedades: dbNow devuelve el reloj fijado y null restaura la BD', async () => {
        fijarRelojNovedades(() => T0);
        expect(await dbNow()).toEqual(T0);
        fijarRelojNovedades(null);
        expect(Math.abs((await dbNow()).getTime() - Date.now())).toBeLessThan(5000);
    });

    it('pendientesDeUsuario de A nunca devuelve filas de B', async () => {
        const { a, b, u1 } = await mundo();
        const deA = await crear(a); await crear(b); await crear(b, { urgente: true });
        const r = await pendientesDeUsuario(a, u1, new Date(T0.getTime() + HOUR), 50, ['cliente_inconforme']);
        expect(r.filas.map((f) => f.id)).toEqual([deA]);
        expect(r.filas.every((f) => f.companyId === a)).toBe(true);
    });

    it('reclamarFlanco concurrente (Promise.all de 2) → exactamente un episodio', async () => {
        const { a } = await mundo();
        await asegurarEstado(a, ['ocupacion:1']);
        const rs = await Promise.all([reclamarFlanco(a, 'ocupacion:1', T0), reclamarFlanco(a, 'ocupacion:1', T0)]);
        expect(rs.filter((r) => r !== null)).toHaveLength(1);
        expect(await leerEstado(a, 'ocupacion:1')).toMatchObject({ activo: true, episodio: 1 });
    });

    it('reclamarFlanco con cambioAntesDe dentro de las 4 h → null', async () => {
        const { a } = await mundo();
        await asegurarEstado(a, ['stock:5']);
        await reclamarFlanco(a, 'stock:5', T0);
        await soltarFlanco(a, 'stock:5', T0);
        const ahora = new Date(T0.getTime() + HOUR);
        expect(await reclamarFlanco(a, 'stock:5', ahora, { cambioAntesDe: new Date(ahora.getTime() - 4 * HOUR) })).toBeNull();
        expect(await leerEstado(a, 'stock:5')).toMatchObject({ activo: false, episodio: 1 });
    });

    it('reclamarRecordatorio dos veces el mismo día → true y luego false', async () => {
        const { a } = await mundo();
        await asegurarEstado(a, ['stock:6']);
        expect(await reclamarRecordatorio(a, 'stock:6', '2026-12-10')).toBe(false); // inactivo
        await reclamarFlanco(a, 'stock:6', T0);
        expect(await reclamarRecordatorio(a, 'stock:6', '2026-12-10')).toBe(true);
        expect(await reclamarRecordatorio(a, 'stock:6', '2026-12-10')).toBe(false);
        expect(await reclamarRecordatorio(a, 'stock:6', '2026-12-11')).toBe(true);
    });

    it('avanzarEpisodioHasta no retrocede', async () => {
        const { a } = await mundo();
        await asegurarEstado(a, ['nps:ultimo']);
        expect(await avanzarEpisodioHasta(a, 'nps:ultimo', 10)).toBe(true);
        expect(await avanzarEpisodioHasta(a, 'nps:ultimo', 4)).toBe(false);
        expect(await avanzarEpisodioHasta(a, 'nps:ultimo', 10)).toBe(false);
        expect((await leerEstado(a, 'nps:ultimo'))!.episodio).toBe(10);
    });

    it('contarRecientes cuenta por empresa, tipo, sucursal y ventana', async () => {
        const { a, b } = await mundo();
        await crear(a, { branchId: 7, creadoEn: new Date(T0.getTime() - 30 * MIN) });
        await crear(a, { branchId: 7, creadoEn: new Date(T0.getTime() - 2 * HOUR) });
        await crear(a, { branchId: null });
        await crear(a, { branchId: 8 });
        await crear(b, { branchId: 7 });
        const desde = new Date(T0.getTime() - HOUR);
        expect(await contarRecientes(a, 'cliente_inconforme', 7, desde)).toBe(1);
        expect(await contarRecientes(a, 'cliente_inconforme', null, desde)).toBe(1);
        expect(await contarRecientes(a, 'stock_critico', 7, desde)).toBe(0);
    });

    it('dbNow devuelve UTC', async () => {
        expect(Math.abs((await dbNow()).getTime() - Date.now())).toBeLessThan(5000);
    });

    it('empresasConConexion excluye las revocadas y las de familyExpiresAt vencido', async () => {
        const ahora = new Date();
        const viva = await seedCompany(); const revocada = await seedCompany(); const vencida = await seedCompany(); const conFuturo = await seedCompany();
        await seedGrant(viva, await seedUser(viva));
        await seedGrant(viva, await seedUser(viva)); // dos familias, una empresa
        await seedGrant(revocada, await seedUser(revocada), { revokedAt: new Date(ahora.getTime() - MIN) });
        await seedGrant(vencida, await seedUser(vencida), { familyExpiresAt: new Date(ahora.getTime() - MIN) });
        await seedGrant(conFuturo, await seedUser(conFuturo), { familyExpiresAt: new Date(ahora.getTime() + HOUR) });
        const ids = await empresasConConexion(ahora);
        expect(ids).toEqual(expect.arrayContaining([viva, conFuturo]));
        expect(ids).not.toContain(revocada);
        expect(ids).not.toContain(vencida);
        expect(ids.filter((i) => i === viva)).toHaveLength(1);
    });

    it('purgarNovedades borra por lotes lo de más de 30 días con sus entregas', async () => {
        const { a, u1 } = await mundo();
        const ahora = new Date('2026-12-10T12:00:00.000Z');
        const vieja = new Date(ahora.getTime() - RETENCION_MS - HOUR);
        const reciente = new Date(ahora.getTime() - RETENCION_MS + HOUR);
        const viejaId = await crear(a, { creadoEn: vieja });
        const recienteId = await crear(a, { creadoEn: reciente });
        await registrarEntregas(a, u1, [{ id: viejaId, urgente: false }, { id: recienteId, urgente: false }], T0);
        const extra = PURGA_LOTE + 5; // fuerza más de un lote
        await prisma.dotNovedad.createMany({
            data: Array.from({ length: extra }, (_, i) => ({
                companyId: a, tipo: 'stock_critico', branchId: null, datos: {}, dedupeKey: `bulk:${RUN}:${i}`, urgente: false,
                creadoEn: vieja, visibleDesde: vieja, venceEn: null,
            })),
        });
        await asegurarEstado(a, ['viejo:1', 'nuevo:1']);
        await prisma.$executeRaw`UPDATE DotDetectorEstado SET actualizadoEn = ${vieja} WHERE companyId = ${a} AND clave = 'viejo:1'`;
        await prisma.$executeRaw`UPDATE DotDetectorEstado SET actualizadoEn = ${reciente} WHERE companyId = ${a} AND clave = 'nuevo:1'`;

        const borradas = await purgarNovedades(ahora);
        expect(borradas).toBeGreaterThanOrEqual(extra + 2);
        expect(await prisma.dotNovedad.count({ where: { id: viejaId } })).toBe(0);
        expect(await prisma.dotNovedadEntrega.count({ where: { novedadId: viejaId } })).toBe(0);
        expect(await prisma.dotNovedad.count({ where: { companyId: a, dedupeKey: { startsWith: `bulk:${RUN}` } } })).toBe(0);
        expect(await prisma.dotNovedadEntrega.count({ where: { novedadId: recienteId } })).toBe(1);
        expect(await leerEstado(a, 'viejo:1')).toBeNull();
        expect(await leerEstado(a, 'nuevo:1')).not.toBeNull();
    });
});
