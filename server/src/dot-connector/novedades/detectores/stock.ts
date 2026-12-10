import { createHash } from 'node:crypto';
import { Prisma } from '@prisma/client';
import prisma from '../../../utils/prisma';
import { SettingService } from '../../../services/setting.service';
import { SettingsScopeService } from '../../../services/settings-scope.service';
import { StockAlertService } from '../../../services/stock-alert.service';
import { zonedDateKey } from '../../../utils/timezone';
import { logDot } from '../../log';
import { STOCK_EPISODIO_MIN_MS, STOCK_EVERY_MS, STOCK_HISTERESIS_PCT, STOCK_MAX_ITEMS } from '../constantes';
import { emitirNovedad } from '../emit';
import {
    activarSinEpisodio, asegurarEstado, devolverFlanco, devolverRecordatorio, listarEstados, reclamarFlanco,
    reclamarRecordatorio, soltarFlancos,
} from '../repo';
import { enSilencio, finDelSilencio } from '../silencio';
import type { Detector } from './index';

/**
 * Stock crítico por episodios. Cada producto bajo mínimo tiene un estado
 * `stock:<productId>`; solo quien gana el compare-and-set avisa, así que dos
 * réplicas a la vez no duplican. Las claves llevan episodio o fecha local.
 */
const TOPE_PRODUCTOS = 500;
const TX = { maxWait: 10_000, timeout: 60_000 };

const clave = (productId: number): string => `stock:${productId}`;
const productoDe = (c: string): number => Number(c.slice('stock:'.length));

interface Bajo { productId: number; currentStock: number; minStock: number }

const item = (b: Bajo) => ({ productoId: b.productId, existencia: b.currentStock, minimo: b.minStock });

/**
 * Bloquea las filas de estado: InnoDB toma los bloqueos en el orden del índice (companyId, clave), igual en toda réplica,
 * así que dos réplicas se serializan sin interbloqueo y la segunda ya no gana nada.
 */
async function bloquear(tx: Prisma.TransactionClient, companyId: number, claves: string[]): Promise<void> {
    await tx.$queryRaw`SELECT id FROM \`DotDetectorEstado\` WHERE companyId = ${companyId} AND clave IN (${Prisma.join(claves)}) ORDER BY clave FOR UPDATE`;
}

const hash16 = (partes: string[]): string => createHash('sha256').update([...partes].sort().join(',')).digest('hex').slice(0, 16);

export const detectorStock: Detector = {
    nombre: 'stock',
    cadaMs: STOCK_EVERY_MS,
    async correr(companyId: number, now: Date): Promise<number> {
        const [tz, pagina, ajustes] = await Promise.all([
            SettingService.getTimezone(companyId),
            StockAlertService.getLowStockProductsPaged(companyId, { skip: 0, take: TOPE_PRODUCTOS }),
            SettingsScopeService.resolve(companyId, null),
        ]);
        const inicio = SettingsScopeService.numberFrom(ajustes, 'dot_quiet_start_hour');
        const fin = SettingsScopeService.numberFrom(ajustes, 'dot_quiet_end_hour');
        const silencio: Silencio = { tz, inicio, fin };
        if (pagina.total > TOPE_PRODUCTOS) logDot('stock_truncado', { companyId, total: pagina.total });
        const hoy = zonedDateKey(now, tz);
        const bajos: Bajo[] = pagina.items.map((p) => ({
            productId: p.productId, currentStock: Number(p.currentStock), minStock: Number(p.minStock),
        }));
        await asegurarEstado(companyId, bajos.map((b) => clave(b.productId)));
        const estados = new Map((await listarEstados(companyId, 'stock:')).map((e) => [e.clave, e]));

        let creadas = 0;
        creadas += await avisarNuevos(companyId, now, hoy, silencio, bajos, estados);
        creadas += await recordarCronicos(companyId, now, hoy, silencio, bajos, estados);
        await soltarRecuperados(companyId, now, bajos, estados);
        return creadas;
    },
};

interface Silencio { tz: string; inicio: number; fin: number }

type Estados = Map<string, Awaited<ReturnType<typeof listarEstados>>[number]>;

async function avisarNuevos(
    companyId: number, now: Date, hoy: string, silencio: Silencio, bajos: Bajo[], estados: Estados,
): Promise<number> {
    // El aviso nuevo se retiene hasta el fin del silencio: se sella con la fecha local en que termina, para que a esa
    // hora el recordatorio diario no lo repita (nuevo + recordatorio).
    const { tz, inicio, fin } = silencio;
    const fecha = enSilencio(now, tz, inicio, fin) ? zonedDateKey(finDelSilencio(now, tz, inicio, fin), tz) : hoy;
    const inactivos = bajos.filter((b) => !estados.get(clave(b.productId))?.activo);
    if (inactivos.length === 0) return 0;
    const antesDe = new Date(now.getTime() - STOCK_EPISODIO_MIN_MS);

    const nuevos = await prisma.$transaction(async (tx) => {
        await bloquear(tx, companyId, inactivos.map((b) => clave(b.productId)));
        const ganados: Array<{ bajo: Bajo; episodio: number; cambioEnAnterior: Date | null; fechaAnterior: string | null }> = [];
        for (const bajo of inactivos) {
            const k = clave(bajo.productId);
            const r = await reclamarFlanco(companyId, k, now, { cambioAntesDe: antesDe, fecha }, tx);
            if (r) ganados.push({ bajo, ...r });
            // Dentro de la ventana de 4 h se reactiva sin avisar; si otra réplica lo activó, no pasa nada.
            else await activarSinEpisodio(companyId, k, now, antesDe, tx);
        }
        return ganados;
    }, TX);
    if (nuevos.length === 0) return 0;

    // Si el proceso cae entre reclamar el flanco y emitir, el aviso nuevo se pierde; lo recupera el recordatorio del día siguiente.
    const resultado = await emitirNovedad({
        companyId, tipo: 'stock_critico', branchId: null,
        datos: { productos: nuevos.slice(0, STOCK_MAX_ITEMS).map((n) => item(n.bajo)), total: nuevos.length, recordatorio: false },
        dedupeKey: `stock:ep:${hash16(nuevos.map((n) => `${n.bajo.productId}.${n.episodio}`))}`,
    });
    if (resultado === 'error') {
        for (const n of nuevos) {
            await devolverFlanco(companyId, clave(n.bajo.productId), n.episodio, n.cambioEnAnterior, n.fechaAnterior);
        }
    }
    return resultado === 'creada' ? 1 : 0;
}

async function recordarCronicos(
    companyId: number, now: Date, hoy: string, silencio: Silencio, bajos: Bajo[], estados: Estados,
): Promise<number> {
    if (enSilencio(now, silencio.tz, silencio.inicio, silencio.fin)) return 0;
    // Solo los que ya estaban activos al empezar la corrida: los nuevos ya avisaron.
    const candidatos = bajos.filter((b) => {
        const e = estados.get(clave(b.productId));
        return e?.activo && e.fecha !== hoy;
    });
    if (candidatos.length === 0) return 0;

    const ganados = await prisma.$transaction(async (tx) => {
        await bloquear(tx, companyId, candidatos.map((b) => clave(b.productId)));
        const out: Bajo[] = [];
        for (const b of candidatos) if (await reclamarRecordatorio(companyId, clave(b.productId), hoy, tx)) out.push(b);
        return out;
    }, TX);
    if (ganados.length === 0) return 0;

    const resultado = await emitirNovedad({
        companyId, tipo: 'stock_critico', branchId: null,
        datos: { productos: ganados.slice(0, STOCK_MAX_ITEMS).map(item), total: ganados.length, recordatorio: true },
        // La clave incluye los productos: un recordatorio posterior del mismo día para otros productos no es un duplicado.
        dedupeKey: `stock:rec:${hoy}:${hash16(ganados.map((b) => String(b.productId)))}`,
    });
    if (resultado === 'error') await devolverRecordatorio(companyId, ganados.map((b) => clave(b.productId)), hoy);
    return resultado === 'creada' ? 1 : 0;
}

/** Histéresis de salida: se suelta solo cuando la existencia supera el mínimo más la banda. */
async function soltarRecuperados(companyId: number, now: Date, bajos: Bajo[], estados: Estados): Promise<void> {
    const bajosSet = new Set(bajos.map((b) => clave(b.productId)));
    const ids = [...estados.values()].filter((e) => e.activo && !bajosSet.has(e.clave)).map((e) => productoDe(e.clave)).filter(Number.isInteger);
    for (let i = 0; i < ids.length; i += 1000) {
        const lote = ids.slice(i, i + 1000);
        const [productos, sumas] = await Promise.all([
            prisma.product.findMany({ where: { id: { in: lote }, companyId, active: true }, select: { id: true, minStock: true } }),
            prisma.stock.groupBy({ by: ['productId'], where: { companyId, productId: { in: lote } }, _sum: { quantity: true } }),
        ]);
        const existencia = new Map(sumas.map((s) => [s.productId, Number(s._sum.quantity ?? 0)]));
        const minimo = new Map(productos.map((p) => [p.id, Number(p.minStock)]));
        const sueltos = lote.filter((id) => {
            const min = minimo.get(id);
            if (min === undefined) return true; // producto borrado o inactivo: el estado quedó huérfano
            // Sin mínimo: solo era "bajo" por un saldo negativo; si ya no hay ninguno, el episodio termina (sin banda).
            if (min <= 0) return true;
            return (existencia.get(id) ?? 0) > min + Math.max(1, (min * STOCK_HISTERESIS_PCT) / 100);
        });
        await soltarFlancos(companyId, sueltos.map(clave), now);
    }
}
