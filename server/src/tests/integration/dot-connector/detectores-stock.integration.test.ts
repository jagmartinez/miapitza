import { afterAll, afterEach, beforeEach, describe, expect, it, jest } from '@jest/globals';
import { createHash, randomUUID } from 'node:crypto';
import prisma from '../../../utils/prisma';
import { correrDetectores } from '../../../dot-connector/novedades/detectores';
import { detectorStock } from '../../../dot-connector/novedades/detectores/stock';
import { fijarRelojNovedades } from '../../../dot-connector/novedades/repo';

/** Detector de stock crítico sobre la BD de integración. A y B con conexión; zona America/Managua (UTC-6). */

jest.setTimeout(120_000);
const RUN = `${Date.now()}_${process.pid}`;
const MIN = 60_000;
const HOUR = 3_600_000;
/** 12:00 local del 10-dic (fuera de silencio 23-07). */
const T0 = new Date('2026-12-10T18:00:00.000Z');
const companies: number[] = [];
const roles: number[] = [];
let seq = 0;
let reloj = T0;

interface Esc { A: number; B: number; wA: number; wB: number }

async function seedCompany(): Promise<number> {
    const c = await prisma.company.create({ data: { name: `DOT_STK_${RUN}_${companies.length}` } });
    companies.push(c.id);
    return c.id;
}
async function seedGrant(companyId: number) {
    seq += 1;
    const tag = `${RUN}_${seq}`;
    const role = await prisma.role.create({ data: { name: `DOT_STK_ROLE_${tag}`, companyId } });
    roles.push(role.id);
    const u = await prisma.user.create({
        data: { name: `Dot stk ${tag}`, email: `dot_stk_${tag}@example.test`, username: `dot_stk_${tag}`, password: 'x', roleId: role.id, companyId, status: 'ACTIVE' },
    });
    await prisma.oAuthGrant.create({
        data: { familyId: randomUUID(), clientId: `dot-stk-${RUN}`, userId: u.id, companyId, scopes: ['dot:read'], resource: 'https://dot.test/mcp', authStamp: 'a'.repeat(64) },
    });
}
async function escenario(): Promise<Esc> {
    const A = await seedCompany(); const B = await seedCompany();
    await seedGrant(A); await seedGrant(B);
    const wh = (companyId: number) => prisma.warehouse.create({ data: { companyId, name: `Bodega ${RUN}_${++seq}`, code: `S${seq}${process.pid}` } }).then((w) => w.id);
    return { A, B, wA: await wh(A), wB: await wh(B) };
}
async function producto(companyId: number, warehouseId: number, minStock: number, qty: number): Promise<number> {
    seq += 1;
    const p = await prisma.product.create({ data: { companyId, name: `Prod ${RUN}_${seq}`, sku: `STK-${RUN}-${seq}`, unit: 'unit', minStock } });
    await prisma.stock.create({ data: { companyId, warehouseId, productId: p.id, quantity: qty } });
    return p.id;
}
const poner = (productId: number, quantity: number) => prisma.stock.updateMany({ where: { productId }, data: { quantity } });
const en = (d: Date) => { reloj = d; };
const correr = async (companyId: number, d: Date = reloj) => { en(d); return detectorStock.correr(companyId, d); };
const filas = (companyId: number) => prisma.dotNovedad.findMany({ where: { companyId, tipo: 'stock_critico' }, orderBy: { id: 'asc' } });
const estado = (companyId: number, productId: number) => prisma.dotDetectorEstado.findUniqueOrThrow({ where: { companyId_clave: { companyId, clave: `stock:${productId}` } } });
const hash16 = (partes: string[]) => createHash('sha256').update([...partes].sort().join(',')).digest('hex').slice(0, 16);
type Datos = { productos: Array<{ productoId: number; existencia: number; minimo: number }>; total: number; recordatorio: boolean };

beforeEach(() => {
    reloj = T0;
    fijarRelojNovedades(() => reloj);
    jest.spyOn(console, 'log').mockImplementation(() => undefined);
});
afterEach(() => { fijarRelojNovedades(null); jest.restoreAllMocks(); });
afterAll(async () => {
    const where = { companyId: { in: companies } };
    await prisma.stock.deleteMany({ where });
    await prisma.product.deleteMany({ where });
    await prisma.warehouse.deleteMany({ where });
    await prisma.dotNovedad.deleteMany({ where });
    await prisma.dotDetectorEstado.deleteMany({ where });
    await prisma.oAuthGrant.deleteMany({ where });
    await prisma.user.deleteMany({ where });
    await prisma.role.deleteMany({ where: { id: { in: roles } } });
    await prisma.company.deleteMany({ where: { id: { in: companies } } });
});

describe('detector de stock crítico (BD real)', () => {
    it('dos productos bajo mínimo → una novedad con 2; segunda corrida → nada', async () => {
        const { A, wA } = await escenario();
        const p1 = await producto(A, wA, 10, 4); const p2 = await producto(A, wA, 5, 0);
        expect(await correr(A)).toBe(1);
        const f = await filas(A);
        expect(f).toHaveLength(1);
        const d = f[0].datos as unknown as Datos;
        expect(d).toMatchObject({ total: 2, recordatorio: false });
        expect(d.productos.map((p) => p.productoId).sort()).toEqual([p1, p2].sort());
        expect(d.productos.find((p) => p.productoId === p1)).toEqual({ productoId: p1, existencia: 4, minimo: 10 });
        expect(f[0]).toMatchObject({ branchId: null, urgente: false, dedupeKey: `stock:ep:${hash16([`${p1}.1`, `${p2}.1`])}` });
        expect(await correr(A, new Date(T0.getTime() + 15 * MIN))).toBe(0);
        expect(await filas(A)).toHaveLength(1);
    });

    it('cae, sube por encima de la banda, vuelve a caer a las 5 h → avisa otra vez (episodio 2, clave distinta)', async () => {
        const { A, wA } = await escenario();
        const p = await producto(A, wA, 10, 4);
        await correr(A);
        await poner(p, 30);
        await correr(A, new Date(T0.getTime() + 30 * MIN)); // suelta el flanco
        expect((await estado(A, p)).activo).toBe(false);
        await poner(p, 3);
        expect(await correr(A, new Date(T0.getTime() + 30 * MIN + 5 * HOUR))).toBe(1);
        const f = await filas(A);
        expect(f).toHaveLength(2);
        expect(f[0].dedupeKey).toBe(`stock:ep:${hash16([`${p}.1`])}`);
        expect(f[1].dedupeKey).toBe(`stock:ep:${hash16([`${p}.2`])}`);
        expect((await estado(A, p)).episodio).toBe(2);
    });

    it('oscila dentro de la banda (mínimo 10: 9 → 10.5 → 9) → un solo aviso', async () => {
        const { A, wA } = await escenario();
        const p = await producto(A, wA, 10, 9);
        await correr(A);
        await poner(p, 10.5);
        await correr(A, new Date(T0.getTime() + 15 * MIN));
        expect((await estado(A, p)).activo).toBe(true);
        await poner(p, 9);
        await correr(A, new Date(T0.getTime() + 30 * MIN));
        await poner(p, 11.5); // 11.5 > 11 → sale de la banda
        await correr(A, new Date(T0.getTime() + 45 * MIN));
        expect((await estado(A, p)).activo).toBe(false);
        expect(await filas(A)).toHaveLength(1);
    });

    it('cae, se repone y vuelve a caer en menos de 4 h → sin segundo aviso', async () => {
        const { A, wA } = await escenario();
        const p = await producto(A, wA, 10, 4);
        await correr(A);
        await poner(p, 30);
        await correr(A, new Date(T0.getTime() + 15 * MIN));
        await poner(p, 2);
        expect(await correr(A, new Date(T0.getTime() + 60 * MIN))).toBe(0);
        expect(await filas(A)).toHaveLength(1);
        const e = await estado(A, p);
        expect(e).toMatchObject({ activo: true, episodio: 1 }); // reactivado sin episodio nuevo
    });

    it('crónico: al día siguiente a las 00:10 (silencio) → nada; a las 07:05 → un recordatorio; a las 07:20 → nada', async () => {
        const { A, wA } = await escenario();
        const p = await producto(A, wA, 10, 4);
        await correr(A);
        expect(await correr(A, new Date('2026-12-11T06:10:00.000Z'))).toBe(0); // 00:10 local
        expect(await filas(A)).toHaveLength(1);
        expect(await correr(A, new Date('2026-12-11T13:05:00.000Z'))).toBe(1); // 07:05 local
        const f = await filas(A);
        expect(f).toHaveLength(2);
        expect(f[1]).toMatchObject({ dedupeKey: `stock:rec:2026-12-11:${hash16([String(p)])}`, datos: expect.objectContaining({ recordatorio: true, total: 1 }) });
        expect(await correr(A, new Date('2026-12-11T13:20:00.000Z'))).toBe(0);
        expect(await filas(A)).toHaveLength(2);
    });

    it('aviso nuevo en silencio (23:30 local) sella la fecha del fin del silencio: a las 07:05 no sale el recordatorio; al día siguiente sí', async () => {
        const { A, wA } = await escenario();
        const p = await producto(A, wA, 10, 4);
        expect(await correr(A, new Date('2026-12-11T05:30:00.000Z'))).toBe(1); // 23:30 local del 10-dic
        expect((await estado(A, p)).fecha).toBe('2026-12-11');
        const [aviso] = await filas(A);
        // Retenida hasta el fin del silencio (07:00 local del 11-dic).
        expect(aviso.visibleDesde).toEqual(new Date('2026-12-11T13:00:00.000Z'));
        expect(await correr(A, new Date('2026-12-11T13:05:00.000Z'))).toBe(0); // 07:05 local
        expect(await filas(A)).toHaveLength(1);
        expect(await correr(A, new Date('2026-12-12T13:05:00.000Z'))).toBe(1); // 07:05 del día siguiente
        expect((await filas(A))[1]).toMatchObject({ dedupeKey: `stock:rec:2026-12-12:${hash16([String(p)])}` });
    });

    it('aviso nuevo de madrugada (03:00 local) sella el mismo día; fuera de silencio sella hoy', async () => {
        const { A, wA } = await escenario();
        const p = await producto(A, wA, 10, 4);
        expect(await correr(A, new Date('2026-12-11T09:00:00.000Z'))).toBe(1); // 03:00 local del 11-dic
        expect((await estado(A, p)).fecha).toBe('2026-12-11');
        expect(await correr(A, new Date('2026-12-11T13:05:00.000Z'))).toBe(0);
        const q = await producto(A, wA, 10, 4);
        expect(await correr(A, new Date('2026-12-11T18:00:00.000Z'))).toBe(1); // 12:00 local, un producto nuevo
        expect((await estado(A, q)).fecha).toBe('2026-12-11');
    });

    it('stock negativo con mínimo 0: al volver a ≥ 0 se rearma y una nueva sobreventa avisa; dentro de las 4 h reactiva sin avisar', async () => {
        const { A, wA } = await escenario();
        const p = await producto(A, wA, 0, -3);
        expect(await correr(A)).toBe(1);
        expect((await estado(A, p)).activo).toBe(true);
        await poner(p, 0);
        await correr(A, new Date(T0.getTime() + 15 * MIN));
        expect((await estado(A, p)).activo).toBe(false);
        // Nueva sobreventa pasadas las 4 h del episodio anterior: otro aviso.
        await poner(p, -2);
        expect(await correr(A, new Date(T0.getTime() + 5 * HOUR))).toBe(1);
        expect(await filas(A)).toHaveLength(2);
        expect((await estado(A, p)).episodio).toBe(2);
        // Se repone y vuelve a caer en menos de 4 h: sin tercer aviso.
        await poner(p, 1);
        await correr(A, new Date(T0.getTime() + 5 * HOUR + 15 * MIN));
        await poner(p, -1);
        expect(await correr(A, new Date(T0.getTime() + 5 * HOUR + 30 * MIN))).toBe(0);
        expect(await filas(A)).toHaveLength(2);
    });

    it('dos correrDetectores concurrentes (Promise.all) → una sola novedad', async () => {
        const { A, wA } = await escenario();
        const ids: number[] = [];
        for (let i = 0; i < 6; i += 1) ids.push(await producto(A, wA, 10, 1));
        en(T0);
        await Promise.all([
            correrDetectores({ detectores: [detectorStock], ultimaCorrida: new Map() }),
            correrDetectores({ detectores: [detectorStock], ultimaCorrida: new Map() }),
        ]);
        const f = await filas(A);
        expect(f).toHaveLength(1);
        expect((f[0].datos as unknown as Datos).total).toBe(6);
        for (const id of ids) expect((await estado(A, id)).episodio).toBe(1);
    });

    it('emisión con error → se reintenta en la siguiente corrida de stock (15 min, dentro de las 4 h) con la misma dedupeKey', async () => {
        const { A, wA } = await escenario();
        const p = await producto(A, wA, 10, 2);
        jest.spyOn(prisma.dotNovedad, 'create').mockRejectedValueOnce(new Error('bandeja caída') as never);
        expect(await correr(A)).toBe(0);
        expect(await filas(A)).toHaveLength(0);
        expect(await estado(A, p)).toMatchObject({ activo: false, episodio: 0, cambioEn: null, fecha: null });
        expect(await correr(A, new Date(T0.getTime() + 15 * MIN))).toBe(1);
        const f = await filas(A);
        expect(f).toHaveLength(1);
        expect(f[0].dedupeKey).toBe(`stock:ep:${hash16([`${p}.1`])}`);
    });

    it('recordatorio con error → se reintenta el mismo día', async () => {
        const { A, wA } = await escenario();
        const p = await producto(A, wA, 10, 4);
        await correr(A);
        jest.spyOn(prisma.dotNovedad, 'create').mockRejectedValueOnce(new Error('bandeja caída') as never);
        expect(await correr(A, new Date('2026-12-11T13:05:00.000Z'))).toBe(0);
        expect((await estado(A, p)).fecha).toBeNull();
        expect(await correr(A, new Date('2026-12-11T13:20:00.000Z'))).toBe(1);
        const f = await filas(A);
        expect(f.map((n) => n.dedupeKey)).toContain(`stock:rec:2026-12-11:${hash16([String(p)])}`);
    });

    it('un producto reactivado tras el recordatorio del día recibe el suyo (la clave no es solo la fecha)', async () => {
        const { A, wA } = await escenario();
        const p1 = await producto(A, wA, 10, 4);
        const p2 = await producto(A, wA, 10, 4);
        await correr(A); // aviso inicial de los dos (fecha 10-dic)
        await poner(p2, 100);
        expect(await correr(A, new Date('2026-12-11T13:00:00.000Z'))).toBe(1); // 07:00: p2 se suelta; recordatorio de p1
        await poner(p2, 4);
        expect(await correr(A, new Date('2026-12-11T13:20:00.000Z'))).toBe(0); // p2 se reactiva sin episodio, con fecha vieja
        expect(await correr(A, new Date('2026-12-11T13:35:00.000Z'))).toBe(1); // ahora es candidato
        const recordatorios = (await filas(A)).filter((n) => (n.datos as unknown as Datos).recordatorio);
        expect(recordatorios).toHaveLength(2);
        expect((recordatorios[1].datos as unknown as Datos).productos.map((x) => x.productoId)).toEqual([p2]);
        expect((await estado(A, p1)).fecha).toBe('2026-12-11');
        expect((await estado(A, p2)).fecha).toBe('2026-12-11');
    });

    it('ningún producto ni id de B aparece en las novedades de A', async () => {
        const { A, B, wA, wB } = await escenario();
        const pa = await producto(A, wA, 10, 1);
        const pb = await producto(B, wB, 10, 1);
        en(T0);
        await correrDetectores({ detectores: [detectorStock], ultimaCorrida: new Map() });
        const fa = await filas(A); const fb = await filas(B);
        expect(fa).toHaveLength(1); expect(fb).toHaveLength(1);
        expect((fa[0].datos as unknown as Datos).productos.map((p) => p.productoId)).toEqual([pa]);
        expect((fb[0].datos as unknown as Datos).productos.map((p) => p.productoId)).toEqual([pb]);
        expect(await prisma.dotDetectorEstado.count({ where: { companyId: A, clave: `stock:${pb}` } })).toBe(0);
    });
});
