import prisma from '../../../utils/prisma';
import { SettingService } from '../../../services/setting.service';
import { SettingsScopeService } from '../../../services/settings-scope.service';
import { OCUPACION_EVERY_MS, OCUPACION_HISTERESIS } from '../constantes';
import { emitirNovedad } from '../emit';
import { asegurarEstado, devolverFlanco, listarEstados, reclamarFlanco, soltarFlanco } from '../repo';
import { enSilencio } from '../silencio';
import type { Detector } from './index';

/** Misma fórmula que `ReportService.getDashboardStats` (report.service.ts:241). */
export function tasaOcupacion(ocupadas: number, total: number): number {
    return total > 0 ? Math.round((ocupadas / total) * 100) : 0;
}

const clave = (branchId: number): string => `ocup:${branchId}`;

/**
 * Ocupación alta por sucursal, con flanco compare-and-set e histéresis de
 * `OCUPACION_HISTERESIS` puntos. El umbral sale del setting de la sucursal; 0 lo apaga.
 */
export const detectorOcupacion: Detector = {
    nombre: 'ocupacion',
    cadaMs: OCUPACION_EVERY_MS,
    async correr(companyId: number, now: Date): Promise<number> {
        const grupos = await prisma.table.groupBy({
            by: ['branchId', 'status'],
            where: { companyId, branch: { status: 'ACTIVE' } },
            _count: { _all: true },
        });
        const porSucursal = new Map<number, { ocupadas: number; total: number }>();
        for (const g of grupos) {
            const s = porSucursal.get(g.branchId) ?? { ocupadas: 0, total: 0 };
            s.total += g._count._all;
            if (g.status === 'OCCUPIED') s.ocupadas += g._count._all;
            porSucursal.set(g.branchId, s);
        }
        if (porSucursal.size === 0) return 0;

        const ids = [...porSucursal.keys()].sort((a, b) => a - b);
        const [tz, empresa, umbrales] = await Promise.all([
            SettingService.getTimezone(companyId),
            SettingsScopeService.resolve(companyId, null),
            Promise.all(ids.map(async (id) => SettingsScopeService.numberFrom(await SettingsScopeService.resolve(companyId, id), 'dot_occupancy_high_pct'))),
        ]);
        const inicio = SettingsScopeService.numberFrom(empresa, 'dot_quiet_start_hour');
        const fin = SettingsScopeService.numberFrom(empresa, 'dot_quiet_end_hour');
        const umbralDe = new Map(ids.map((id, i) => [id, umbrales[i]]));
        const silencio = enSilencio(now, tz, inicio, fin);

        await asegurarEstado(companyId, ids.filter((id) => (umbralDe.get(id) ?? 0) > 0).map(clave));
        const estados = new Map((await listarEstados(companyId, 'ocup:')).map((e) => [e.clave, e]));

        let creadas = 0;
        for (const branchId of ids) {
            const { ocupadas, total } = porSucursal.get(branchId)!;
            const umbral = umbralDe.get(branchId) ?? 0;
            const k = clave(branchId);
            const activo = estados.get(k)?.activo === true;
            if (umbral <= 0) {
                if (activo) await soltarFlanco(companyId, k, now); // apagado: que al encender parta de cero
                continue;
            }
            const tasa = tasaOcupacion(ocupadas, total);
            if (tasa <= Math.max(0, umbral - OCUPACION_HISTERESIS)) {
                if (activo) await soltarFlanco(companyId, k, now);
                continue;
            }
            if (tasa < umbral || activo) continue;

            const flanco = await reclamarFlanco(companyId, k, now);
            if (!flanco || silencio) continue; // en silencio el flanco se reclama pero no se emite
            const r = await emitirNovedad({
                companyId, tipo: 'ocupacion_alta', branchId,
                datos: { porcentaje: tasa, umbral, ocupadas, mesas: total },
                dedupeKey: `ocup:${branchId}:${flanco.episodio}`,
            });
            if (r === 'error') await devolverFlanco(companyId, k, flanco.episodio, flanco.cambioEnAnterior, flanco.fechaAnterior);
            else if (r === 'creada') creadas += 1;
        }
        return creadas;
    },
};
