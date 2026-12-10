import prisma from '../../../utils/prisma';
import { SettingService } from '../../../services/setting.service';
import { SettingsScopeService } from '../../../services/settings-scope.service';
import { npsSummary } from '../../../utils/nps';
import { parseZonedDateEnd, parseZonedDateStart, zonedDateKey } from '../../../utils/timezone';
import { addDaysKey } from '../../tools/common';
import { NPS_EVERY_MS, NPS_VENTANA_DIAS } from '../constantes';
import { emitirNovedad } from '../emit';
import type { Detector } from './index';

type Periodo = Map<number, { responses: number; nps: number | null }>;

/** Una consulta por periodo: cuentas por (sucursal, nps). Clave `0` = toda la empresa. */
async function periodo(companyId: number, desde: string, hasta: string, tz: string): Promise<Periodo> {
    const filas = await prisma.surveyResponse.groupBy({
        by: ['branchId', 'nps'],
        where: { companyId, createdAt: { gte: parseZonedDateStart(desde, tz), lte: parseZonedDateEnd(hasta, tz) } },
        _count: { _all: true },
    });
    const puntajes = new Map<number, number[]>([[0, []]]);
    for (const f of filas) {
        const valores = Array<number>(f._count._all).fill(f.nps);
        if (!puntajes.has(f.branchId)) puntajes.set(f.branchId, []);
        puntajes.get(f.branchId)!.push(...valores);
        puntajes.get(0)!.push(...valores);
    }
    return new Map([...puntajes].map(([k, v]) => [k, npsSummary(v)]));
}

/** Caída del NPS de los últimos 7 días contra los 7 anteriores, por empresa y por sucursal. */
export const detectorNps: Detector = {
    nombre: 'nps',
    cadaMs: NPS_EVERY_MS,
    async correr(companyId: number, now: Date): Promise<number> {
        const [ajustes, tz] = await Promise.all([SettingsScopeService.resolve(companyId, null), SettingService.getTimezone(companyId)]);
        const num = (k: string) => SettingsScopeService.numberFrom(ajustes, k);
        const caida = num('dot_nps_drop_points');
        if (caida <= 0) return 0;
        const minimo = num('dot_nps_min_responses');
        const hoy = zonedDateKey(now, tz);
        const [actual, anterior] = await Promise.all([
            periodo(companyId, addDaysKey(hoy, -(NPS_VENTANA_DIAS - 1)), hoy, tz),
            periodo(companyId, addDaysKey(hoy, -(2 * NPS_VENTANA_DIAS - 1)), addDaysKey(hoy, -NPS_VENTANA_DIAS), tz),
        ]);

        let creadas = 0;
        for (const [scope, a] of actual) {
            const p = anterior.get(scope);
            if (!p || a.nps === null || p.nps === null) continue;
            if (a.responses < minimo || p.responses < minimo) continue;
            if (p.nps - a.nps < caida) continue;
            const r = await emitirNovedad({
                companyId, tipo: 'nps_en_baja', branchId: scope === 0 ? null : scope,
                datos: {
                    npsActual: a.nps, npsAnterior: p.nps, respuestasActual: a.responses, respuestasAnterior: p.responses, dias: NPS_VENTANA_DIAS,
                },
                dedupeKey: `nps:baja:${scope}:${hoy}`,
            });
            if (r === 'creada') creadas += 1;
        }
        return creadas;
    },
};
