import type { Prisma } from '@prisma/client';
import { AuditLogService } from '../../services/audit-log.service';

/**
 * Hoja sin dependencias del conector: la importan `repo.ts`, `proposals/repo.ts`
 * y `revocation.ts` (que `auth.service.ts` carga siempre), así que solo puede
 * depender de `AuditLogService` y de Prisma.
 */
export type CancelCode = 'CONEXION_REVOCADA' | 'CONEXION_VENCIDA' | 'REEMPLAZADA';

/** Textos canónicos de `closedMessage` (C13); ninguna tarea escribe otros. */
export const CLOSED_MESSAGES: Record<'YA_RESUELTA' | 'CONEXION_REVOCADA' | 'CONEXION_VENCIDA' | 'REEMPLAZADA' | 'TOPE', string> = {
    YA_RESUELTA: 'Esta solicitud ya se resolvió en MiaPitza.',
    CONEXION_REVOCADA: 'Se canceló porque cambiaste tu contraseña o se revocó la conexión del asistente; pídele que la proponga de nuevo cuando lo reconectes.',
    CONEXION_VENCIDA: 'Se canceló porque la conexión del asistente venció a los 30 días; reconéctala y pídele que la proponga de nuevo.',
    REEMPLAZADA: 'El asistente reemplazó esta propuesta por otra más reciente.',
    TOPE: 'Supera el tope del asistente; decide esta solicitud en MiaPitza.',
};

const TIPO_PUBLICO = { OVERTIME: 'HORAS_EXTRA', LEAVE: 'PERMISO' } as const;

/**
 * Cancela (solo `PENDING_CONFIRMATION`) las propuestas abiertas de las familias
 * dadas y escribe un `DOT_DECISION_CANCELLED` por fila, a nombre del proponente.
 * Una `APPLYING` no se toca: ya pasó por el step-up. El llamador ya tiene
 * `Company ... FOR UPDATE`. Devuelve cuántas canceló.
 */
export async function cancelOpenProposalsOfFamilies(
    familyIds: string[],
    code: CancelCode,
    now: Date,
    tx: Prisma.TransactionClient,
): Promise<number> {
    if (familyIds.length === 0) return 0;
    const open = await tx.dotDecisionProposal.findMany({
        where: { familyId: { in: familyIds }, status: 'PENDING_CONFIRMATION' },
        orderBy: { id: 'asc' },
    });
    let cancelled = 0;
    for (const p of open) {
        const res = await tx.dotDecisionProposal.updateMany({
            where: { id: p.id, status: 'PENDING_CONFIRMATION' },
            data: { status: 'CANCELLED', closedCode: code, closedMessage: CLOSED_MESSAGES[code], pendingKey: null, closedAt: now },
        });
        if (res.count !== 1) continue;
        cancelled += 1;
        await AuditLogService.log({
            companyId: p.companyId,
            userId: p.userId,
            entityType: 'DotDecisionProposal',
            entityId: p.id,
            action: 'DOT_DECISION_CANCELLED',
            details: {
                via: 'dot', proposalId: p.id, familyId: p.familyId, clientId: p.clientId,
                tipo: TIPO_PUBLICO[p.kind], requestId: p.requestId, decision: p.decision, closedCode: code,
            },
        }, tx);
    }
    return cancelled;
}
