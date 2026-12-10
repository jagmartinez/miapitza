import { auditDotRevokedSafe } from './audit';
import type { DotConfig } from './config';
import { DCR_UNUSED_TTL_MS, MAINTENANCE_EVERY_MS } from './constants';
import type { DotConnectorHandle } from './index';
import { logDot } from './log';
import { CANAL_CAIDO_MS } from './novedades/constantes';
import {
    asegurarEstado, empresasConConexion, purgarNovedades, reclamarFlanco, soltarFlanco, ultimaLecturaDeUsuario,
} from './novedades/repo';
import {
    cancelProposalsOfRevokedFamilies, expireDueProposals, purgeClosedProposals, reconcileStaleApplying,
} from './proposals/maintenance';
import {
    deleteUnusedDcrClients, findActiveGrantOfCompany, listExpiredGrants, listGrantsRevokedBetween, listRejectionsBetween, purgeExpired,
    revokeGrant,
} from './repo';

/**
 * Mantenimiento periódico del conector dot: purga de vencidos, borrado de
 * clientes DCR sin uso y una línea `dot_alerta` por cada revocación o rechazo
 * nuevo (los avisos de Fase 1 son el banner y estos logs; no hay correo).
 */

/**
 * Revoca con `VENCIDA` (vía `revokeGrant`) las familias de decisión cuyo
 * `familyExpiresAt` ya pasó y deja `DOT_REVOKED` por cada una. Devuelve cuántas.
 */
export async function revokeExpiredFamilies(now: Date): Promise<number> {
    let revocadas = 0;
    for (const g of await listExpiredGrants(now)) {
        // `true` solo si esta llamada la revocó (otra petición pudo hacerlo antes).
        if (!(await revokeGrant(g.familyId, 'VENCIDA', now))) continue;
        revocadas += 1;
        // La familia ya quedó revocada: un fallo de auditoría no detiene el ciclo.
        await auditDotRevokedSafe({ companyId: g.companyId, userId: g.userId, entityId: g.id }, {
            via: 'dot', motivo: 'VENCIDA', causa: 'mantenimiento', familyId: g.familyId, detalle: 'VENCIDA_30_DIAS',
        }, g.familyId);
    }
    return revocadas;
}

export interface DotMaintenanceResult {
    purgados: number;
    clientesBorrados: number;
    vencidas: number;
    canceladas: number;
    reconciliadas: number;
    propuestasPurgadas: number;
    novedadesPurgadas: number;
}

/**
 * Purga solicitudes, códigos, pre-autorizaciones, tokens y rechazos vencidos, y DCR sin uso de más de 7 días;
 * y mantiene las propuestas: cancela las de familias revocadas o vencidas, vence las pendientes, reconcilia
 * las `APPLYING` atascadas y borra las cerradas hace más de 30 días. Borra también las novedades (con sus
 * entregas) y los estados de detector de más de 30 días.
 */
export async function runDotMaintenance(now: Date, cfg: DotConfig): Promise<DotMaintenanceResult> {
    await revokeExpiredFamilies(now);
    const purgados = await purgeExpired(now, cfg.refreshGraceMs);
    const clientesBorrados = await deleteUnusedDcrClients(new Date(now.getTime() - DCR_UNUSED_TTL_MS));
    const canceladas = await cancelProposalsOfRevokedFamilies(now);
    const vencidas = await expireDueProposals(now);
    const reconciliadas = await reconcileStaleApplying(now);
    const propuestasPurgadas = await purgeClosedProposals(now);
    const novedadesPurgadas = await purgarNovedades(now);
    return { purgados, clientesBorrados, vencidas, canceladas, reconciliadas, propuestasPurgadas, novedadesPurgadas };
}

const CLAVE_CANAL_CAIDO = 'canal_caido';

/**
 * Latido: una conexión de más de 24 h cuyo usuario no ha leído novedades en 24 h. Una línea `dot_alerta`
 * por transición (compare-and-set sobre `canal_caido`); una lectura posterior rearma el aviso.
 * Usa `now` del mantenimiento, no el reloj de la BD (igual que el resto del ciclo).
 */
async function logCanalCaido(now: Date): Promise<number> {
    const empresas = await empresasConConexion(now);
    if (empresas.length === 0) return 0;
    let emitidas = 0;
    for (const companyId of empresas) {
        const activa = await findActiveGrantOfCompany(companyId, now);
        if (!activa) continue;
        const lectura = await ultimaLecturaDeUsuario(activa.userId);
        const caido = now.getTime() - activa.createdAt.getTime() > CANAL_CAIDO_MS
            && (lectura === null || now.getTime() - lectura.getTime() > CANAL_CAIDO_MS);
        if (!caido) {
            await soltarFlanco(companyId, CLAVE_CANAL_CAIDO, now);
            continue;
        }
        await asegurarEstado(companyId, [CLAVE_CANAL_CAIDO]);
        if ((await reclamarFlanco(companyId, CLAVE_CANAL_CAIDO, now)) !== null) {
            logDot('dot_alerta', { tipo: 'CANAL_CAIDO', companyId });
            emitidas += 1;
        }
    }
    return emitidas;
}

/** Registra `dot_alerta` por cada familia revocada y cada rechazo en `(since, until]`, y el latido `CANAL_CAIDO`. Devuelve cuántas. */
export async function logDotAlerts(since: Date, until: Date): Promise<number> {
    const [revocadas, rechazos] = await Promise.all([
        listGrantsRevokedBetween(since, until),
        listRejectionsBetween(since, until),
    ]);
    // Su fallo nunca debe impedir las alertas de seguridad: se registra y sigue (el latido se reintenta en el próximo ciclo).
    let canalCaido = 0;
    try {
        canalCaido = await logCanalCaido(until);
    } catch (error) {
        logDot('dot_mantenimiento_error', { fase: 'canal_caido', error: error instanceof Error ? error : String(error) });
    }
    for (const g of revocadas) {
        logDot('dot_alerta', { tipo: 'REVOCACION', companyId: g.companyId, familyId: g.familyId, motivo: g.revokedReason, en: g.revokedAt });
    }
    for (const r of rechazos) {
        logDot('dot_alerta', { tipo: 'RECHAZO', kind: r.kind, valor: r.value, en: r.createdAt });
    }
    return revocadas.length + rechazos.length + canalCaido;
}

/**
 * Arranca el mantenimiento: un ciclo inmediato y luego cada `MAINTENANCE_EVERY_MS`.
 * Nunca lanza fuera del timer (los errores van a `logDot`), no solapa ciclos y
 * el timer no retiene el proceso. Devuelve la función que lo detiene.
 */
export function startDotMaintenance(h: DotConnectorHandle, deps: { now?: () => Date } = {}): () => void {
    const clock = deps.now ?? (() => new Date());
    let since = new Date(clock().getTime() - MAINTENANCE_EVERY_MS);
    let running = false;
    let stopped = false;

    const fail = (fase: string, error: unknown) => {
        logDot('dot_mantenimiento_error', { fase, error: error instanceof Error ? error : String(error) });
    };

    const tick = async (): Promise<void> => {
        if (running || stopped) return;
        running = true;
        try {
            const now = clock();
            try {
                await logDotAlerts(since, now);
                // Solo avanza la ventana si las alertas salieron; si no, se reintenta.
                since = now;
            } catch (error) {
                fail('alertas', error);
            }
            try {
                const r = await runDotMaintenance(now, h.cfg);
                if (Object.values(r).some(v => v > 0)) logDot('dot_mantenimiento', { ...r });
            } catch (error) {
                fail('purga', error);
            }
        } catch (error) {
            fail('ciclo', error);
        } finally {
            running = false;
        }
    };

    const run = () => {
        tick().catch(error => fail('ciclo', error));
    };
    const timer = setInterval(run, MAINTENANCE_EVERY_MS);
    timer.unref?.();
    run();

    return () => {
        stopped = true;
        clearInterval(timer);
    };
}
