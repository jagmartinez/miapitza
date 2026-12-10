import prisma from '../../../utils/prisma';
import { CashArqueoService } from '../../../services/cash-arqueo.service';
import { SettingsScopeService } from '../../../services/settings-scope.service';
import { BARRIDO_EVERY_MS, BARRIDO_VENTANA_MS } from '../constantes';
import { emitirCajaDescuadrada, emitirNovedad, emitirSolicitudRh } from '../emit';
import { claveCaja, claveEncuesta, claveRh } from '../ganchos';
import { asegurarEstado, avanzarEpisodioHasta, clavesExistentes, leerEstado } from '../repo';
import type { Detector } from './index';

/**
 * Respaldo de los ganchos: recupera lo que se perdió por una caída o un error
 * (RH pendiente, cierres forzados y encuestas bajas de las últimas 2 h).
 * Solo emite las claves que aún no tienen novedad.
 */
const TOPE = 200;
const CLAVE_ENCUESTAS = 'barrido:encuestas';

export const detectorBarrido: Detector = {
    nombre: 'barrido',
    cadaMs: BARRIDO_EVERY_MS,
    async correr(companyId: number, now: Date): Promise<number> {
        const desde = new Date(now.getTime() - BARRIDO_VENTANA_MS);
        const [horasExtra, permisos, cierres] = await Promise.all([
            prisma.overtimeRequest.findMany({
                where: { companyId, status: 'PENDING', createdAt: { gte: desde } }, select: { id: true }, orderBy: { id: 'asc' }, take: TOPE,
            }),
            prisma.leaveRequest.findMany({
                where: { companyId, status: 'PENDING', submittedAt: { gte: desde } }, select: { id: true }, orderBy: { id: 'asc' }, take: TOPE,
            }),
            prisma.cashShift.findMany({
                where: { companyId, forceClosed: true, endDate: { gte: desde } },
                select: { id: true, difference: true }, orderBy: { id: 'asc' }, take: TOPE,
            }),
        ]);
        const existentes = await clavesExistentes(companyId, [
            ...horasExtra.map((r) => claveRh('HORAS_EXTRA', r.id)),
            ...permisos.map((r) => claveRh('PERMISO', r.id)),
            ...cierres.map((c) => claveCaja(c.id, 'FORZADO')),
        ]);

        let faltantes = 0;
        for (const r of horasExtra) {
            if (existentes.has(claveRh('HORAS_EXTRA', r.id))) continue;
            await emitirSolicitudRh(companyId, 'HORAS_EXTRA', r.id);
            faltantes += 1;
        }
        for (const r of permisos) {
            if (existentes.has(claveRh('PERMISO', r.id))) continue;
            await emitirSolicitudRh(companyId, 'PERMISO', r.id);
            faltantes += 1;
        }
        for (const c of cierres) {
            if (existentes.has(claveCaja(c.id, 'FORZADO'))) continue;
            const tolerancia = await CashArqueoService.resolveTolerance(c.id, companyId);
            await emitirCajaDescuadrada(companyId, c.id, { diferencia: Number(c.difference), tolerancia, forzado: true });
            faltantes += 1;
        }
        return faltantes + (await barrerEncuestas(companyId, desde));
    },
};

/**
 * `episodio` del estado hace de `ultimoId`; avanza solo hasta la última emisión correcta. Solo mira encuestas de la
 * ventana (2 h, reloj de la BD): tras una caída larga no se inunda de avisos viejos.
 */
async function barrerEncuestas(companyId: number, desde: Date): Promise<number> {
    await asegurarEstado(companyId, [CLAVE_ENCUESTAS]);
    const ultimoId = (await leerEstado(companyId, CLAVE_ENCUESTAS))?.episodio ?? 0;
    if (ultimoId === 0) {
        // Primera vez: se parte de lo que ya existe, sin avisar de nada.
        const max = (await prisma.surveyResponse.aggregate({ where: { companyId }, _max: { id: true } }))._max.id;
        if (max) await avanzarEpisodioHasta(companyId, CLAVE_ENCUESTAS, max);
        return 0;
    }
    const umbral = await SettingsScopeService.getNumber(companyId, null, 'dot_nps_low_score');
    const filas = await prisma.surveyResponse.findMany({
        where: { companyId, id: { gt: ultimoId }, nps: { lte: umbral }, createdAt: { gte: desde } },
        select: { id: true, branchId: true, nps: true },
        orderBy: { id: 'asc' },
        take: TOPE,
    });
    let avance = ultimoId;
    let creadas = 0;
    for (const f of filas) {
        const r = await emitirNovedad({
            companyId, tipo: 'cliente_inconforme', branchId: f.branchId, datos: { encuestaId: f.id, nps: f.nps }, dedupeKey: claveEncuesta(f.id),
        });
        if (r === 'error') break;
        avance = f.id;
        if (r === 'creada') creadas += 1;
    }
    if (avance > ultimoId) await avanzarEpisodioHasta(companyId, CLAVE_ENCUESTAS, avance);
    return creadas;
}
