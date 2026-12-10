import prisma from '../../utils/prisma';
import { SettingService } from '../../services/setting.service';
import { SettingsScopeService } from '../../services/settings-scope.service';
import { findActiveGrantOfCompany } from '../repo';
import { logDot } from '../log';
import { CATALOGO, type TipoNovedad } from './catalogo';
import { claveCaja, claveEncuesta, claveRh } from './ganchos';
import { dbNow, contarRecientes, insertNovedad, type NovedadNueva } from './repo';
import { enSilencio, finDelSilencio } from './silencio';

/** Solo se carga con el flag encendido (lo requiere `ganchos.ts` de forma diferida). */

const HOUR = 3_600_000;
const MIN = 60_000;

export interface EmisionNovedad {
    companyId: number;
    tipo: TipoNovedad;
    branchId: number | null;
    datos: NovedadNueva['datos'];
    dedupeKey: string;
}

const nombreError = (e: unknown): string => (e instanceof Error ? e.name : typeof e);

/** Nunca lanza. 'omitida' = sin conexión utilizable o descartada por silencio. */
export async function emitirNovedad(e: EmisionNovedad): Promise<'creada' | 'duplicada' | 'omitida' | 'error'> {
    try {
        const now = await dbNow();
        if (!(await findActiveGrantOfCompany(e.companyId, now))) return 'omitida';
        const def = CATALOGO[e.tipo];
        const [tz, ajustes] = await Promise.all([SettingService.getTimezone(e.companyId), SettingsScopeService.resolve(e.companyId, null)]);
        const num = (key: string) => SettingsScopeService.numberFrom(ajustes, key);
        const inicio = num('dot_quiet_start_hour');
        const fin = num('dot_quiet_end_hour');
        const max = num('dot_alerts_max_per_type');
        const vigencia = def.vence === 'ocupacion' ? num('dot_occupancy_alert_expiry_minutes') * MIN : num('dot_alert_expiry_hours') * HOUR;

        const silencio = enSilencio(now, tz, inicio, fin);
        if (silencio && def.silencio === 'descartar') return 'omitida';
        const visibleDesde = silencio && def.silencio === 'retener' ? finDelSilencio(now, tz, inicio, fin) : now;
        const venceEn = new Date(visibleDesde.getTime() + vigencia);

        const agrupada = !def.urgente && (await contarRecientes(e.companyId, e.tipo, e.branchId, new Date(now.getTime() - HOUR))) >= max;

        return await insertNovedad({
            companyId: e.companyId, tipo: e.tipo, branchId: e.branchId, datos: e.datos, dedupeKey: e.dedupeKey,
            urgente: def.urgente, agrupada, creadoEn: now, visibleDesde, venceEn,
        });
    } catch (err) {
        logDot('novedad_error', { tipo: e.tipo, error: nombreError(err) });
        return 'error';
    }
}

/** La sucursal sigue la regla de `listar_pendientes`. Si la solicitud no es de la empresa, no emite. */
export async function emitirSolicitudRh(companyId: number, tipo: 'HORAS_EXTRA' | 'PERMISO', id: number): Promise<void> {
    let branchId: number | null;
    if (tipo === 'HORAS_EXTRA') {
        const r = await prisma.overtimeRequest.findFirst({
            where: { id, companyId },
            select: { dailySummary: { select: { branchId: true } }, user: { select: { branchId: true } } },
        });
        if (!r) return;
        branchId = r.dailySummary?.branchId ?? r.user?.branchId ?? null;
    } else {
        const r = await prisma.leaveRequest.findFirst({ where: { id, companyId }, select: { branchId: true } });
        if (!r) return;
        branchId = r.branchId ?? null;
    }
    await emitirNovedad({
        companyId, tipo: 'solicitud_rh_nueva', branchId, datos: { id, permiso: tipo === 'PERMISO' }, dedupeKey: claveRh(tipo, id),
    });
}

export async function emitirCajaDescuadrada(
    companyId: number,
    turnoId: number,
    d: { diferencia: number; tolerancia: number; forzado: boolean },
): Promise<void> {
    const t = await prisma.cashShift.findFirst({ where: { id: turnoId, companyId }, select: { cashRegister: { select: { branchId: true } } } });
    if (!t) return;
    await emitirNovedad({
        companyId, tipo: 'caja_descuadrada', branchId: t.cashRegister?.branchId ?? null,
        datos: { turnoId, diferencia: d.diferencia, tolerancia: d.tolerancia, forzado: d.forzado },
        dedupeKey: claveCaja(turnoId, d.forzado ? 'FORZADO' : 'RECHAZADO'),
    });
}

export async function emitirClienteInconforme(companyId: number, encuestaId: number, branchId: number, nps: number): Promise<void> {
    const umbral = await SettingsScopeService.getNumber(companyId, null, 'dot_nps_low_score');
    if (nps > umbral) return;
    const e = await prisma.surveyResponse.findFirst({ where: { id: encuestaId, companyId }, select: { id: true } });
    if (!e) return;
    await emitirNovedad({
        companyId, tipo: 'cliente_inconforme', branchId, datos: { encuestaId, nps }, dedupeKey: claveEncuesta(encuestaId),
    });
}
