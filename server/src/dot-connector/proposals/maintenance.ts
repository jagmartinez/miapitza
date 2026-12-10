import type { DotDecisionProposal } from '@prisma/client';
import prisma from '../../utils/prisma';
import { APPLYING_STALE_MS, PROPOSAL_RETENTION_MS } from '../constants';
import { logDot } from '../log';
import { cancelOpenProposalsOfFamilies } from './cancel';
import { reconcile } from './confirm';
import { closeProposal, releaseClaim, type ProposalScope } from './repo';

/**
 * Mantenimiento de propuestas de decisión (Fase 2). `runDotMaintenance` las
 * llama en orden; ningún archivo de `proposals/` importa este (sin ciclos).
 * Cada fila se procesa con su propio `scope` y un fallo en una no detiene el resto.
 * Las transacciones propias empiezan con `Company ... FOR UPDATE` (orden global).
 */

const scopeOf = (p: Pick<DotDecisionProposal, 'companyId' | 'userId'>): ProposalScope => ({ companyId: p.companyId, userId: p.userId });

function failed(fase: string, proposalId: number | null, error: unknown): void {
    logDot('dot_mantenimiento_error', { fase, proposalId, error: error instanceof Error ? error.name : 'desconocido' });
}

/** Vence las pendientes cuyo `expiresAt` ya pasó. Una a una; audita solo si la fila cambió. */
export async function expireDueProposals(now: Date): Promise<number> {
    const due = await prisma.dotDecisionProposal.findMany({
        where: { status: 'PENDING_CONFIRMATION', expiresAt: { lte: now } },
        select: { id: true, companyId: true, userId: true },
        orderBy: { id: 'asc' },
    });
    let n = 0;
    for (const p of due) {
        try {
            if (await closeProposal(p.id, scopeOf(p), 'EXPIRED', ['PENDING_CONFIRMATION'], {}, now)) n += 1;
        } catch (error) {
            failed('vencer', p.id, error);
        }
    }
    return n;
}

/** Cancela, por empresa y bajo `Company ... FOR UPDATE`, las pendientes de las familias de `familyIds`. */
async function cancelFamilies(companyId: number, familyIds: string[], code: 'CONEXION_REVOCADA' | 'CONEXION_VENCIDA', now: Date): Promise<number> {
    return prisma.$transaction(async (tx) => {
        await tx.$queryRaw`SELECT id FROM \`Company\` WHERE id = ${companyId} FOR UPDATE`;
        return cancelOpenProposalsOfFamilies(familyIds, code, now, tx);
    });
}

/**
 * Respaldo de la cancelación en la revocación: pendientes de familias revocadas
 * → `CONEXION_REVOCADA`; de familias con `familyExpiresAt` pasado y sin
 * `revokedAt` → `CONEXION_VENCIDA`. Una `APPLYING` no se toca.
 */
export async function cancelProposalsOfRevokedFamilies(now: Date): Promise<number> {
    // Igual que `revokeGrant`: una familia revocada por `VENCIDA` cancela con el texto de conexión vencida.
    const groups: Array<[Record<string, unknown>, 'CONEXION_REVOCADA' | 'CONEXION_VENCIDA']> = [
        [{ revokedAt: { not: null }, OR: [{ revokedReason: null }, { revokedReason: { not: 'VENCIDA' } }] }, 'CONEXION_REVOCADA'],
        [{ revokedAt: { not: null }, revokedReason: 'VENCIDA' }, 'CONEXION_VENCIDA'],
        [{ revokedAt: null, familyExpiresAt: { lte: now } }, 'CONEXION_VENCIDA'],
    ];
    let total = 0;
    for (const [grantWhere, code] of groups) {
        const rows = await prisma.dotDecisionProposal.findMany({
            where: { status: 'PENDING_CONFIRMATION', grant: grantWhere },
            select: { companyId: true, familyId: true },
        });
        const byCompany = new Map<number, Set<string>>();
        for (const r of rows) {
            const set = byCompany.get(r.companyId) ?? new Set<string>();
            set.add(r.familyId);
            byCompany.set(r.companyId, set);
        }
        for (const [companyId, families] of byCompany) {
            try {
                total += await cancelFamilies(companyId, [...families], code, now);
            } catch (error) {
                failed('cancelar_familias', null, error);
            }
        }
    }
    return total;
}

/**
 * `APPLYING` con `applyingAt` anterior a `now − APPLYING_STALE_MS`: `reconcile`
 * (que cierra por sí misma) y, con `still_pending`, `releaseClaim`. No reaplica nada.
 */
export async function reconcileStaleApplying(now: Date): Promise<number> {
    const cutoff = new Date(now.getTime() - APPLYING_STALE_MS);
    const stale = await prisma.dotDecisionProposal.findMany({
        where: { status: 'APPLYING', applyingAt: { lt: cutoff } },
        orderBy: { id: 'asc' },
    });
    let n = 0;
    for (const p of stale) {
        try {
            if ((await reconcile(p, now)) === 'still_pending') {
                // La lectura puede ser vieja: solo se libera si el reclamo sigue siendo anterior al corte.
                await releaseClaim(p.id, scopeOf(p), now, cutoff);
                // No cuenta una fila que otro proceso ya cerró o renovó.
                const after = await prisma.dotDecisionProposal.findUnique({ where: { id: p.id }, select: { status: true } });
                if (after?.status === 'APPLYING') continue;
            }
            n += 1;
        } catch (error) {
            failed('reconciliar', p.id, error);
        }
    }
    return n;
}

/** Borra las cerradas hace más de 30 días (`closedAt`); las abiertas nunca. Una transacción por empresa. */
export async function purgeClosedProposals(now: Date): Promise<number> {
    const cutoff = new Date(now.getTime() - PROPOSAL_RETENTION_MS);
    const companies = await prisma.dotDecisionProposal.findMany({
        where: { closedAt: { lt: cutoff }, status: { notIn: ['PENDING_CONFIRMATION', 'APPLYING'] } },
        select: { companyId: true },
        distinct: ['companyId'],
    });
    let n = 0;
    for (const { companyId } of companies) {
        try {
            n += await prisma.$transaction(async (tx) => {
                await tx.$queryRaw`SELECT id FROM \`Company\` WHERE id = ${companyId} FOR UPDATE`;
                const res = await tx.dotDecisionProposal.deleteMany({
                    where: { companyId, closedAt: { lt: cutoff }, status: { notIn: ['PENDING_CONFIRMATION', 'APPLYING'] } },
                });
                return res.count;
            });
        } catch (error) {
            failed('purgar_propuestas', null, error);
        }
    }
    return n;
}
