import type { Prisma } from '@prisma/client';
import { AuditLogService } from '../services/audit-log.service';
import { logDot } from './log';

/** A quién se atribuye el `DOT_REVOKED`: por defecto la familia (`OAuthGrant`); la revocación web usa la empresa. */
export interface DotRevokedTarget {
    companyId: number;
    userId: number;
    entityId: number;
    entityType?: 'OAuthGrant' | 'Company';
}

/** Escribe `DOT_REVOKED`. Lanza si falla: úsalo dentro de una transacción o cuando el llamador decide qué hacer. */
export function auditDotRevoked(
    target: DotRevokedTarget,
    details: Record<string, unknown>,
    db?: Prisma.TransactionClient,
) {
    return AuditLogService.log({
        companyId: target.companyId,
        userId: target.userId,
        entityType: target.entityType ?? 'OAuthGrant',
        entityId: target.entityId,
        action: 'DOT_REVOKED',
        details,
    }, db);
}

/** Igual, pero nunca lanza: la revocación ya ocurrió y un fallo de auditoría solo se registra en el log. */
export async function auditDotRevokedSafe(
    target: DotRevokedTarget,
    details: Record<string, unknown>,
    familyId: string,
): Promise<void> {
    try {
        await auditDotRevoked(target, details);
    } catch (error) {
        logDot('auditoria_no_guardada', {
            accion: 'DOT_REVOKED',
            familyId,
            error: error instanceof Error ? error.message.slice(0, 120) : 'desconocido',
        });
    }
}
