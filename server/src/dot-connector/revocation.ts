import type { Prisma } from '@prisma/client';
import { AuditLogService } from '../services/audit-log.service';
import { cancelOpenProposalsOfFamilies } from './proposals/cancel';

export type DotRevocationDetalle = 'CAMBIO_CONTRASENA' | 'USUARIO_DESACTIVADO' | 'CAMBIO_ROL';

/**
 * Holgura de la lectura previa: un canje o consentimiento que tomó su `now`
 * justo antes del vencimiento todavía puede avanzar; estas filas siguen contando.
 */
const PRECHECK_SLACK_MS = 5 * 60_000;

/**
 * Revoca, dentro de la transacción del llamador, todas las familias dot activas
 * del usuario y quema sus códigos sin canjear y sus pre-autorizaciones sin usar,
 * para que ninguno cree una familia nueva tras el cambio. Escribe un AuditLog
 * DOT_REVOKED por familia. Devuelve el número de familias revocadas.
 *
 * Primero una lectura sin bloqueo: si el usuario no tiene familia activa,
 * código sin canjear vigente ni pre-autorización vigente (con la holgura de
 * `PRECHECK_SLACK_MS`), devuelve 0 sin
 * escribir ni tomar candados. Así los cambios de contraseña, rol o estado de
 * usuarios sin conector no bloquean `Company` (evita el cruce con un login que
 * tiene candados compartidos sobre User y Company). No depende del flag: si el
 * conector se vuelve a encender, las familias viejas ya quedaron revocadas.
 * Pre-autorización → código → familia avanzan cada una en una sola
 * transacción, así que la lectura previa suele ver al menos una de las tres;
 * pero una conexión que se complete después de una lectura anterior de esta
 * misma transacción puede no verse (ventana de milisegundos: la siguiente
 * revocación o el vencimiento del token la cubren).
 *
 * Con filas, el orden de bloqueo es: pre-autorizaciones (antes del candado: el
 * consentimiento las bloquea antes de necesitar `Company`) → `Company ... FOR
 * UPDATE`, igual que `exchangeCodeAtomically`, así que espera a un canje en
 * curso de la empresa en vez de cruzar bloqueos con él → códigos → filas de
 * familia (`OAuthGrant ... FOR UPDATE`) → propuestas abiertas de esas familias
 * (`DotDecisionProposal`, canceladas con `CONEXION_REVOCADA` en la misma
 * transacción) → auditoría → fila `User` del llamador. Puede llamarse a mitad de una transacción
 * (hr.service la llama tras actualizar el empleado), pero siempre antes de
 * actualizar la fila `User` o de escribir auditoría.
 */
export async function revokeDotGrantsForUser(
    userId: number,
    detalle: DotRevocationDetalle,
    db: Prisma.TransactionClient,
): Promise<number> {
    const now = new Date();
    const liveAfter = new Date(now.getTime() - PRECHECK_SLACK_MS);
    const [grant, code, preAuth] = await Promise.all([
        db.oAuthGrant.findFirst({ where: { userId, revokedAt: null }, select: { id: true } }),
        db.oAuthAuthorizationCode.findFirst({ where: { userId, usedAt: null, expiresAt: { gt: liveAfter } }, select: { id: true } }),
        db.oAuthPreAuthorization.findFirst({ where: { userId, usedAt: null, expiresAt: { gt: liveAfter } }, select: { id: true } }),
    ]);
    if (!grant && !code && !preAuth) return 0;

    await db.oAuthPreAuthorization.updateMany({
        where: { userId, usedAt: null },
        data: { usedAt: now },
    });
    const owner = await db.user.findUnique({ where: { id: userId }, select: { companyId: true } });
    if (owner?.companyId) {
        await db.$queryRaw`SELECT id FROM \`Company\` WHERE id = ${owner.companyId} FOR UPDATE`;
    }
    await db.oAuthAuthorizationCode.updateMany({
        where: { userId, usedAt: null },
        data: { usedAt: now },
    });
    // Lectura con bloqueo (lectura actual, no instantánea): ve toda familia
    // confirmada antes de este punto aunque la transacción ya haya hecho
    // lecturas no bloqueantes, así cada familia que revoca `updateMany` tiene su
    // AuditLog.
    const active = await db.$queryRaw<Array<{ id: number; familyId: string; companyId: number; userId: number }>>`
        SELECT id, familyId, companyId, userId FROM \`OAuthGrant\`
        WHERE userId = ${userId} AND revokedAt IS NULL FOR UPDATE`;
    const result = await db.oAuthGrant.updateMany({
        where: { userId, revokedAt: null },
        data: { revokedAt: now, revokedReason: 'SEGURIDAD' },
    });
    await cancelOpenProposalsOfFamilies(active.map(g => g.familyId), 'CONEXION_REVOCADA', now, db);
    for (const g of active) {
        await AuditLogService.log({
            companyId: g.companyId,
            userId: g.userId,
            entityType: 'OAuthGrant',
            entityId: g.id,
            action: 'DOT_REVOKED',
            details: { via: 'sistema', detalle, familyId: g.familyId },
        }, db);
    }
    return result.count;
}
