import type { Prisma } from '@prisma/client';
import { AuditLogService } from '../services/audit-log.service';

export type DotRevocationDetalle = 'CAMBIO_CONTRASENA' | 'USUARIO_DESACTIVADO' | 'CAMBIO_ROL';

/**
 * Revoca, dentro de la transacción del llamador, todas las familias dot activas
 * del usuario y quema sus códigos de autorización sin canjear, para que ninguno
 * cree una familia nueva tras el cambio. Escribe un AuditLog DOT_REVOKED por
 * familia.
 *
 * Toma primero `Company ... FOR UPDATE`, igual que `exchangeCodeAtomically`, así
 * que se serializa con los canjes de la empresa en el mismo orden de bloqueos
 * (empresa → código → usuario). Por eso debe llamarse al inicio de la
 * transacción, antes de actualizar la fila `User` o de escribir auditoría.
 * Devuelve el número de familias revocadas.
 */
export async function revokeDotGrantsForUser(
    userId: number,
    detalle: DotRevocationDetalle,
    db: Prisma.TransactionClient,
): Promise<number> {
    const owner = await db.user.findUnique({ where: { id: userId }, select: { companyId: true } });
    if (owner?.companyId) {
        await db.$queryRaw`SELECT id FROM \`Company\` WHERE id = ${owner.companyId} FOR UPDATE`;
    }
    const now = new Date();
    await db.oAuthAuthorizationCode.updateMany({
        where: { userId, usedAt: null },
        data: { usedAt: now },
    });
    const active = await db.oAuthGrant.findMany({
        where: { userId, revokedAt: null },
        select: { id: true, familyId: true, companyId: true, userId: true },
    });
    const result = await db.oAuthGrant.updateMany({
        where: { userId, revokedAt: null },
        data: { revokedAt: now, revokedReason: 'SEGURIDAD' },
    });
    for (const grant of active) {
        await AuditLogService.log({
            companyId: grant.companyId,
            userId: grant.userId,
            entityType: 'OAuthGrant',
            entityId: grant.id,
            action: 'DOT_REVOKED',
            details: { via: 'sistema', detalle, familyId: grant.familyId },
        }, db);
    }
    return result.count;
}
