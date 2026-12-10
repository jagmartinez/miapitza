import { Prisma, PrismaClient, type DotDetectorEstado, type DotNovedad } from '@prisma/client';
import prisma from '../../utils/prisma';
import type { TipoNovedad } from './catalogo';
import {
    ENTREGA_INTERVALO_MIN_MS,
    MAX_ENTREGAS_NORMAL,
    MAX_ENTREGAS_URGENTE,
    PURGA_LOTE,
    RETENCION_MS,
} from './constantes';

/**
 * Acceso directo a Prisma para la bandeja de novedades. Reloj único: la BD
 * (`dbNow`). Toda consulta filtra por `companyId` (y `userId` en entregas).
 */
export type Db = Prisma.TransactionClient | PrismaClient;

export type DatosNovedad = Record<string, number | boolean | null | number[] | Array<Record<string, number>>>;

export interface NovedadNueva {
    companyId: number;
    tipo: TipoNovedad;
    branchId: number | null;
    datos: DatosNovedad;
    dedupeKey: string;
    urgente: boolean;
    agrupada: boolean;
    creadoEn: Date;
    visibleDesde: Date;
    venceEn: Date | null;
}

// ---------------------------------------------------------------- Reloj

let relojPrueba: (() => Date) | null = null;

/** Solo para pruebas: sustituye por completo a `dbNow`. `null` restaura la BD. */
export function fijarRelojNovedades(fn: (() => Date) | null): void {
    relojPrueba = fn;
}

export async function dbNow(db: Db = prisma): Promise<Date> {
    if (relojPrueba) return relojPrueba();
    const rows = await db.$queryRaw<Array<{ n: Date | string }>>`SELECT UTC_TIMESTAMP(3) AS n`;
    const n = rows[0].n;
    return n instanceof Date ? n : new Date(`${String(n).replace(' ', 'T')}Z`);
}

function enTransaccion<T>(db: Db, fn: (tx: Prisma.TransactionClient) => Promise<T>): Promise<T> {
    return '$transaction' in db ? (db as PrismaClient).$transaction(fn) : fn(db as Prisma.TransactionClient);
}

// ---------------------------------------------------------------- Novedades

export async function insertNovedad(row: NovedadNueva, db: Db = prisma): Promise<'creada' | 'duplicada'> {
    try {
        await db.dotNovedad.create({
            data: {
                companyId: row.companyId,
                tipo: row.tipo,
                branchId: row.branchId,
                datos: row.datos as Prisma.InputJsonValue,
                dedupeKey: row.dedupeKey,
                urgente: row.urgente,
                agrupada: row.agrupada,
                creadoEn: row.creadoEn,
                visibleDesde: row.visibleDesde,
                venceEn: row.venceEn,
            },
        });
        return 'creada';
    } catch (e) {
        if (e instanceof Prisma.PrismaClientKnownRequestError && e.code === 'P2002') return 'duplicada';
        throw e;
    }
}

/** Subconjunto de `claves` que ya tiene novedad en la empresa (por lotes). */
export async function clavesExistentes(companyId: number, claves: string[], db: Db = prisma): Promise<Set<string>> {
    const existentes = new Set<string>();
    for (let i = 0; i < claves.length; i += 1000) {
        const filas = await db.dotNovedad.findMany({
            where: { companyId, dedupeKey: { in: claves.slice(i, i + 1000) } },
            select: { dedupeKey: true },
        });
        for (const f of filas) existentes.add(f.dedupeKey);
    }
    return existentes;
}

export function contarRecientes(
    companyId: number,
    tipo: TipoNovedad,
    branchId: number | null,
    desde: Date,
    db: Db = prisma,
): Promise<number> {
    return db.dotNovedad.count({ where: { companyId, tipo, branchId, creadoEn: { gte: desde } } });
}

export async function pendientesDeUsuario(
    companyId: number,
    userId: number,
    now: Date,
    limite: number,
    tipos: TipoNovedad[],
    db: Db = prisma,
): Promise<{ filas: DotNovedad[]; hayMas: boolean }> {
    const filas = await db.dotNovedad.findMany({
        where: {
            companyId,
            tipo: { in: tipos },
            visibleDesde: { lte: now },
            OR: [{ venceEn: null }, { venceEn: { gt: now } }],
            entregas: { none: { userId, cerradaEn: { not: null } } },
        },
        orderBy: [{ urgente: 'desc' }, { visibleDesde: 'asc' }, { id: 'asc' }],
        take: limite + 1,
    });
    return { filas: filas.slice(0, limite), hayMas: filas.length > limite };
}

// ---------------------------------------------------------------- Entregas

/**
 * Registra la entrega de los ids devueltos en una respuesta. Una entrega solo
 * cuenta si la anterior tiene más de `ENTREGA_INTERVALO_MIN_MS`; al llegar al
 * tope se cierra como AGOTADA, solo si sigue abierta (no pisa una CONFIRMADA).
 */
export async function registrarEntregas(
    companyId: number,
    userId: number,
    filas: Array<{ id: number; urgente: boolean }>,
    now: Date,
    db: Db = prisma,
): Promise<void> {
    if (filas.length === 0) return;
    const ids = filas.map((f) => f.id);
    await enTransaccion(db, async (tx) => {
        const previas = await tx.dotNovedadEntrega.findMany({
            where: { userId, companyId, novedadId: { in: ids } },
            select: { novedadId: true },
        });
        const existentes = new Set(previas.map((p) => p.novedadId));
        const nuevas = ids.filter((id) => !existentes.has(id));
        if (nuevas.length > 0) {
            await tx.dotNovedadEntrega.createMany({
                data: nuevas.map((novedadId) => ({
                    novedadId, userId, companyId, entregas: 1, primeraEn: now, ultimaEn: now,
                })),
                skipDuplicates: true,
            });
        }
        if (existentes.size > 0) {
            await tx.dotNovedadEntrega.updateMany({
                where: {
                    userId, companyId, novedadId: { in: [...existentes] }, cerradaEn: null,
                    ultimaEn: { lt: new Date(now.getTime() - ENTREGA_INTERVALO_MIN_MS) },
                },
                data: { entregas: { increment: 1 }, ultimaEn: now },
            });
        }
        const topes: Array<[number[], number]> = [
            [filas.filter((f) => f.urgente).map((f) => f.id), MAX_ENTREGAS_URGENTE],
            [filas.filter((f) => !f.urgente).map((f) => f.id), MAX_ENTREGAS_NORMAL],
        ];
        for (const [grupo, tope] of topes) {
            if (grupo.length === 0) continue;
            await tx.dotNovedadEntrega.updateMany({
                where: { userId, companyId, novedadId: { in: grupo }, cerradaEn: null, entregas: { gte: tope } },
                data: { cerradaEn: now, cierre: 'AGOTADA' },
            });
        }
    });
}

/** Cierra solo ids ya entregados a ese usuario y de su empresa; el resto cuenta como ignorado. */
export async function confirmarEntregas(
    companyId: number,
    userId: number,
    ids: number[],
    now: Date,
    db: Db = prisma,
): Promise<{ confirmadas: number; ignoradas: number }> {
    const unicos = [...new Set(ids)];
    if (unicos.length === 0) return { confirmadas: 0, ignoradas: 0 };
    const r = await db.dotNovedadEntrega.updateMany({
        where: { userId, companyId, novedadId: { in: unicos }, cerradaEn: null },
        data: { cerradaEn: now, cierre: 'CONFIRMADA' },
    });
    return { confirmadas: r.count, ignoradas: unicos.length - r.count };
}

// ---------------------------------------------------------------- Lector

/**
 * `leidoEn` solo lo marcan las lecturas de `novedades`. Confirmar no crea el lector (sería una lectura falsa que
 * suprime el estado actual de la primera lectura y el latido): solo anota `confirmadoEn` si el lector ya existe.
 */
export async function tocarLector(
    userId: number,
    companyId: number,
    now: Date,
    campo: 'leidoEn' | 'confirmadoEn',
    db: Db = prisma,
): Promise<void> {
    if (campo === 'confirmadoEn') {
        await db.dotNovedadesLector.updateMany({ where: { userId }, data: { companyId, confirmadoEn: now } });
        return;
    }
    try {
        await db.dotNovedadesLector.upsert({
            where: { userId },
            create: { userId, companyId, leidoEn: now },
            update: { companyId, leidoEn: now },
        });
    } catch (e) {
        // MySQL no tiene upsert nativo: dos primeras lecturas simultáneas chocan en la clave única.
        if (e instanceof Prisma.PrismaClientKnownRequestError && e.code === 'P2002') {
            await db.dotNovedadesLector.update({ where: { userId }, data: { companyId, leidoEn: now } });
        } else throw e;
    }
}

export function leerLector(userId: number, db: Db = prisma) {
    return db.dotNovedadesLector.findUnique({ where: { userId } });
}

export async function ultimaLecturaDeUsuario(userId: number, db: Db = prisma): Promise<Date | null> {
    return (await leerLector(userId, db))?.leidoEn ?? null;
}

// ---------------------------------------------------------------- Estado de detectores

export async function asegurarEstado(companyId: number, claves: string[], db: Db = prisma): Promise<void> {
    if (claves.length === 0) return;
    await db.dotDetectorEstado.createMany({
        data: claves.map((clave) => ({ companyId, clave, activo: false })),
        skipDuplicates: true,
    });
}

export function leerEstado(companyId: number, clave: string, db: Db = prisma): Promise<DotDetectorEstado | null> {
    return db.dotDetectorEstado.findUnique({ where: { companyId_clave: { companyId, clave } } });
}

export function listarEstados(companyId: number, prefijo: string, db: Db = prisma): Promise<DotDetectorEstado[]> {
    return db.dotDetectorEstado.findMany({ where: { companyId, clave: { startsWith: prefijo } }, orderBy: { id: 'asc' } });
}

export interface FlancoReclamado {
    episodio: number;
    cambioEnAnterior: Date | null;
    fechaAnterior: string | null;
}

/** Compare-and-set inactivo → activo; solo quien obtiene `count === 1` emite. */
export async function reclamarFlanco(
    companyId: number,
    clave: string,
    now: Date,
    opts: { cambioAntesDe?: Date; fecha?: string } = {},
    db: Db = prisma,
): Promise<FlancoReclamado | null> {
    const fila = await leerEstado(companyId, clave, db);
    if (!fila) return null;
    const r = await db.dotDetectorEstado.updateMany({
        where: {
            companyId, clave, activo: false, episodio: fila.episodio,
            ...(opts.cambioAntesDe ? { OR: [{ cambioEn: null }, { cambioEn: { lt: opts.cambioAntesDe } }] } : {}),
        },
        data: {
            activo: true, episodio: { increment: 1 }, cambioEn: now,
            ...(opts.fecha ? { fecha: opts.fecha } : {}),
        },
    });
    if (r.count !== 1) return null;
    return { episodio: fila.episodio + 1, cambioEnAnterior: fila.cambioEn, fechaAnterior: fila.fecha };
}

/** Reactivación dentro de la ventana de re-episodio: no toca el episodio ni `cambioEn`. */
export async function activarSinEpisodio(
    companyId: number,
    clave: string,
    _now: Date,
    cambioDesde: Date,
    db: Db = prisma,
): Promise<boolean> {
    const r = await db.dotDetectorEstado.updateMany({
        where: { companyId, clave, activo: false, cambioEn: { gte: cambioDesde } },
        data: { activo: true },
    });
    return r.count === 1;
}

export async function soltarFlanco(companyId: number, clave: string, now: Date, db: Db = prisma): Promise<boolean> {
    const r = await db.dotDetectorEstado.updateMany({
        where: { companyId, clave, activo: true },
        data: { activo: false, cambioEn: now },
    });
    return r.count === 1;
}

/** Suelta varios flancos activos de una vez (sin emisión que atribuir). Devuelve cuántos soltó. */
export async function soltarFlancos(companyId: number, claves: string[], now: Date, db: Db = prisma): Promise<number> {
    if (claves.length === 0) return 0;
    const r = await db.dotDetectorEstado.updateMany({
        where: { companyId, clave: { in: claves }, activo: true },
        data: { activo: false, cambioEn: now },
    });
    return r.count;
}

/** Compensación tras un error de emisión: restaura el estado previo del flanco reclamado. */
export async function devolverFlanco(
    companyId: number,
    clave: string,
    episodio: number,
    cambioEnAnterior: Date | null,
    fechaAnterior: string | null,
    db: Db = prisma,
): Promise<boolean> {
    const r = await db.dotDetectorEstado.updateMany({
        where: { companyId, clave, activo: true, episodio },
        data: { activo: false, episodio: episodio - 1, cambioEn: cambioEnAnterior, fecha: fechaAnterior },
    });
    return r.count === 1;
}

/** Un solo recordatorio por día local: `true` solo para quien lo reclama. */
export async function reclamarRecordatorio(companyId: number, clave: string, hoy: string, db: Db = prisma): Promise<boolean> {
    const r = await db.dotDetectorEstado.updateMany({
        where: { companyId, clave, activo: true, OR: [{ fecha: null }, { fecha: { not: hoy } }] },
        data: { fecha: hoy },
    });
    return r.count === 1;
}

/** Compensación del recordatorio: vuelve a `fecha = null` solo lo reclamado hoy, para reclamarse otra vez. */
export async function devolverRecordatorio(companyId: number, claves: string[], hoy: string, db: Db = prisma): Promise<number> {
    if (claves.length === 0) return 0;
    const r = await db.dotDetectorEstado.updateMany({
        where: { companyId, clave: { in: claves }, fecha: hoy },
        data: { fecha: null },
    });
    return r.count;
}

/** Avance monótono (lo usa el barrido de encuestas como `ultimoId`). */
export async function avanzarEpisodioHasta(companyId: number, clave: string, valor: number, db: Db = prisma): Promise<boolean> {
    const r = await db.dotDetectorEstado.updateMany({
        where: { companyId, clave, episodio: { lt: valor } },
        data: { episodio: valor },
    });
    return r.count === 1;
}

// ---------------------------------------------------------------- Empresas y purga

/** Empresas con una conexión utilizable (mismo criterio que `findActiveGrantOfCompany`). */
export async function empresasConConexion(now: Date, db: Db = prisma): Promise<number[]> {
    const rows = await db.oAuthGrant.findMany({
        where: { revokedAt: null, OR: [{ familyExpiresAt: null }, { familyExpiresAt: { gt: now } }] },
        select: { companyId: true },
        distinct: ['companyId'],
        orderBy: { companyId: 'asc' },
    });
    return rows.map((r) => r.companyId);
}

/** Borra por lotes novedades (con entregas, en cascada) y estados con más de 30 días. Devuelve el total de filas. */
export async function purgarNovedades(now: Date, db: Db = prisma): Promise<number> {
    const corte = new Date(now.getTime() - RETENCION_MS);
    let total = 0;
    for (;;) {
        const lote = await db.dotNovedad.findMany({ where: { creadoEn: { lt: corte } }, select: { id: true }, take: PURGA_LOTE });
        if (lote.length === 0) break;
        total += (await db.dotNovedad.deleteMany({ where: { id: { in: lote.map((l) => l.id) } } })).count;
    }
    for (;;) {
        const lote = await db.dotDetectorEstado.findMany({ where: { actualizadoEn: { lt: corte } }, select: { id: true }, take: PURGA_LOTE });
        if (lote.length === 0) break;
        total += (await db.dotDetectorEstado.deleteMany({ where: { id: { in: lote.map((l) => l.id) } } })).count;
    }
    return total;
}
