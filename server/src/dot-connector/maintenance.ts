import { AuditLogService } from '../services/audit-log.service';
import type { DotConfig } from './config';
import { DCR_UNUSED_TTL_MS, MAINTENANCE_EVERY_MS } from './constants';
import type { DotConnectorHandle } from './index';
import { logDot } from './log';
import {
    cancelProposalsOfRevokedFamilies, expireDueProposals, purgeClosedProposals, reconcileStaleApplying,
} from './proposals/maintenance';
import {
    deleteUnusedDcrClients, listExpiredGrants, listGrantsRevokedBetween, listRejectionsBetween, purgeExpired, revokeGrant,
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
        try {
            await AuditLogService.log({
                companyId: g.companyId,
                userId: g.userId,
                entityType: 'OAuthGrant',
                entityId: g.id,
                action: 'DOT_REVOKED',
                details: { via: 'dot', motivo: 'VENCIDA', causa: 'mantenimiento', familyId: g.familyId, detalle: 'VENCIDA_30_DIAS' },
            });
        } catch (error) {
            // La familia ya quedó revocada: un fallo de auditoría no detiene el ciclo.
            logDot('auditoria_no_guardada', { accion: 'DOT_REVOKED', familyId: g.familyId, error: error instanceof Error ? error.message.slice(0, 120) : 'desconocido' });
        }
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
}

/**
 * Purga solicitudes, códigos, pre-autorizaciones, tokens y rechazos vencidos, y DCR sin uso de más de 7 días;
 * y mantiene las propuestas: cancela las de familias revocadas o vencidas, vence las pendientes, reconcilia
 * las `APPLYING` atascadas y borra las cerradas hace más de 30 días.
 */
export async function runDotMaintenance(now: Date, cfg: DotConfig): Promise<DotMaintenanceResult> {
    await revokeExpiredFamilies(now);
    const purgados = await purgeExpired(now, cfg.refreshGraceMs);
    const clientesBorrados = await deleteUnusedDcrClients(new Date(now.getTime() - DCR_UNUSED_TTL_MS));
    const canceladas = await cancelProposalsOfRevokedFamilies(now);
    const vencidas = await expireDueProposals(now);
    const reconciliadas = await reconcileStaleApplying(now);
    const propuestasPurgadas = await purgeClosedProposals(now);
    return { purgados, clientesBorrados, vencidas, canceladas, reconciliadas, propuestasPurgadas };
}

/** Registra `dot_alerta` por cada familia revocada y cada rechazo en `(since, until]`. Devuelve cuántas. */
export async function logDotAlerts(since: Date, until: Date): Promise<number> {
    const [revocadas, rechazos] = await Promise.all([
        listGrantsRevokedBetween(since, until),
        listRejectionsBetween(since, until),
    ]);
    for (const g of revocadas) {
        logDot('dot_alerta', { tipo: 'REVOCACION', companyId: g.companyId, familyId: g.familyId, motivo: g.revokedReason, en: g.revokedAt });
    }
    for (const r of rechazos) {
        logDot('dot_alerta', { tipo: 'RECHAZO', kind: r.kind, valor: r.value, en: r.createdAt });
    }
    return revocadas.length + rechazos.length;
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
