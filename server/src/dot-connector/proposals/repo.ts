import { createHash } from 'node:crypto';
import type {
    DotDecisionProposal,
    DotProposalDecision,
    DotProposalKind,
    DotProposalStatus,
    Prisma,
} from '@prisma/client';
import prisma from '../../utils/prisma';
import { AuditLogService, type AuditAction } from '../../services/audit-log.service';
import { PROPOSALS_PATH } from '../constants';
import type { DotConfig } from '../config';
import { CLOSED_MESSAGES } from './cancel';
import type { DotCaps } from './caps';
import { tipoPublico } from './public';

/**
 * Repositorio de propuestas de decisión (Fase 2). Cada función recibe
 * `scope = { companyId, userId }` y `now`; la lectura inicial por `scope` va
 * antes del candado. Toda transacción que cambia una propuesta empieza con
 * `Company ... FOR UPDATE` (orden global Company → OAuthGrant → propuesta) y
 * escribe su `AuditLog` en la misma transacción. No importa nada de `../repo`.
 */
export type ProposalScope = { companyId: number; userId: number };

export type OpenResult =
    | { status: 'created' | 'reused'; proposal: DotDecisionProposal }
    | { status: 'over_cap'; ventana: 'hora' | 'dia'; limite: number }
    | { status: 'grant_revoked' };

export interface OpenProposalInput extends ProposalScope {
    familyId: string;
    clientId: string;
    kind: DotProposalKind;
    requestId: number;
    decision: DotProposalDecision;
    approvedMinutes: number | null;
    reason: string;
    caps: DotCaps;
}

type Tx = Prisma.TransactionClient;
type CloseTo = 'CONFIRMED' | 'DECLINED' | 'EXPIRED' | 'CANCELLED' | 'FAILED';
type CloseExtra = { closedCode?: string; closedMessage?: string; resultJson?: object };

const HOUR_MS = 3_600_000;
const DAY_MS = 86_400_000;
const RECENT_CLOSED_MS = 7 * DAY_MS;

const CLOSE_AUDIT: Record<CloseTo, AuditAction> = {
    CONFIRMED: 'DOT_DECISION_CONFIRMED',
    DECLINED: 'DOT_DECISION_DECLINED',
    EXPIRED: 'DOT_DECISION_EXPIRED',
    CANCELLED: 'DOT_DECISION_CANCELLED',
    FAILED: 'DOT_DECISION_FAILED',
};

/** Solo `companyId` y `userId`: un objeto más grande (p. ej. una sesión) nunca llega a un `where`. */
const sc = (scope: ProposalScope): ProposalScope => ({ companyId: scope.companyId, userId: scope.userId });

const lockCompany = (tx: Tx, companyId: number) =>
    tx.$queryRaw`SELECT id FROM \`Company\` WHERE id = ${companyId} FOR UPDATE`;

export function proposalFingerprint(
    kind: DotProposalKind,
    requestId: number,
    decision: DotProposalDecision,
    approvedMinutes: number | null,
    reason: string,
): string {
    return createHash('sha256').update(JSON.stringify([kind, requestId, decision, approvedMinutes ?? null, reason])).digest('hex');
}

export function grantUsable(g: { revokedAt: Date | null; familyExpiresAt: Date | null }, now: Date): boolean {
    return g.revokedAt === null && (g.familyExpiresAt === null || g.familyExpiresAt.getTime() > now.getTime());
}

export function proposalUrl(cfg: DotConfig, id: number): string {
    const url = new URL(PROPOSALS_PATH, cfg.webAppUrl);
    url.searchParams.set('p', String(id));
    return url.toString();
}

function audit(tx: Tx, p: DotDecisionProposal, action: AuditAction, closedCode?: string) {
    return AuditLogService.log({
        companyId: p.companyId,
        userId: p.userId,
        entityType: 'DotDecisionProposal',
        entityId: p.id,
        action,
        details: {
            via: 'dot', proposalId: p.id, familyId: p.familyId, clientId: p.clientId,
            tipo: tipoPublico(p.kind), requestId: p.requestId, decision: p.decision,
            ...(closedCode ? { closedCode } : {}),
        },
    }, tx);
}

/** Transición a un estado cerrado desde `from`; audita solo si cambió una fila. El llamador ya tiene el candado de Company. */
async function closeInTx(
    tx: Tx, id: number, scope: ProposalScope, to: CloseTo, from: DotProposalStatus[], extra: CloseExtra, now: Date,
): Promise<boolean> {
    const res = await tx.dotDecisionProposal.updateMany({
        where: { id, ...sc(scope), status: { in: from } },
        data: {
            status: to,
            pendingKey: null,
            closedAt: now,
            ...(extra.closedCode !== undefined ? { closedCode: extra.closedCode } : {}),
            ...(extra.closedMessage !== undefined ? { closedMessage: extra.closedMessage } : {}),
            ...(extra.resultJson !== undefined ? { resultJson: extra.resultJson as Prisma.InputJsonValue } : {}),
        },
    });
    if (res.count !== 1) return false;
    const row = await tx.dotDecisionProposal.findFirst({ where: { id, ...sc(scope) } });
    if (row) await audit(tx, row, CLOSE_AUDIT[to], extra.closedCode);
    return true;
}

async function readGrant(tx: Tx, familyId: string, scope: ProposalScope) {
    const rows = await tx.$queryRaw<Array<{ revokedAt: Date | null; familyExpiresAt: Date | null }>>`
        SELECT revokedAt, familyExpiresAt FROM \`OAuthGrant\`
        WHERE familyId = ${familyId} AND companyId = ${scope.companyId} AND userId = ${scope.userId} LOCK IN SHARE MODE`;
    return rows[0] ?? null;
}

export async function openProposal(input: OpenProposalInput, now: Date): Promise<OpenResult> {
    const scope: ProposalScope = { companyId: input.companyId, userId: input.userId };
    const fingerprint = proposalFingerprint(input.kind, input.requestId, input.decision, input.approvedMinutes, input.reason);
    const pendingKey = `${input.userId}:${input.kind}:${input.requestId}`;
    return prisma.$transaction(async (tx): Promise<OpenResult> => {
        await lockCompany(tx, input.companyId);
        const grant = await readGrant(tx, input.familyId, scope);
        if (!grant || !grantUsable(grant, now)) return { status: 'grant_revoked' };

        const open = await tx.dotDecisionProposal.findFirst({ where: { companyId: input.companyId, pendingKey } });
        let replace: DotDecisionProposal | null = null;
        if (open) {
            if (open.status === 'APPLYING') {
                // Ya pasó por el step-up y se está aplicando: no se reemplaza ni se duplica.
                return { status: 'reused', proposal: open };
            }
            if (open.expiresAt.getTime() <= now.getTime()) {
                await closeInTx(tx, open.id, scope, 'EXPIRED', ['PENDING_CONFIRMATION'], {}, now);
            } else if (open.fingerprint === fingerprint && open.familyId === input.familyId) {
                return { status: 'reused', proposal: open };
            } else {
                replace = open;
            }
        }

        // Los topes se miden antes de cancelar nada: una propuesta rechazada por tope no deja la anterior "reemplazada".
        const [lastHour, lastDay] = await Promise.all([
            tx.dotDecisionProposal.count({ where: { ...sc(scope), createdAt: { gte: new Date(now.getTime() - HOUR_MS) } } }),
            tx.dotDecisionProposal.count({ where: { ...sc(scope), createdAt: { gte: new Date(now.getTime() - DAY_MS) } } }),
        ]);
        if (lastHour >= input.caps.maxPerHour) return { status: 'over_cap', ventana: 'hora', limite: input.caps.maxPerHour };
        if (lastDay >= input.caps.maxPerDay) return { status: 'over_cap', ventana: 'dia', limite: input.caps.maxPerDay };

        if (replace) {
            await closeInTx(tx, replace.id, scope, 'CANCELLED', ['PENDING_CONFIRMATION'],
                { closedCode: 'REEMPLAZADA', closedMessage: CLOSED_MESSAGES.REEMPLAZADA }, now);
        }
        const proposal = await tx.dotDecisionProposal.create({
            data: {
                companyId: input.companyId,
                userId: input.userId,
                familyId: input.familyId,
                clientId: input.clientId,
                kind: input.kind,
                requestId: input.requestId,
                decision: input.decision,
                approvedMinutes: input.approvedMinutes,
                reason: input.reason,
                fingerprint,
                pendingKey,
                expiresAt: new Date(now.getTime() + input.caps.expiryMinutes * 60_000),
                createdAt: now,
            },
        });
        await audit(tx, proposal, 'DOT_DECISION_PROPOSED');
        return { status: 'created', proposal };
    });
}

export function findProposalOfUser(id: number, scope: ProposalScope): Promise<DotDecisionProposal | null> {
    return prisma.dotDecisionProposal.findFirst({ where: { id, ...sc(scope) } });
}

/** Abiertas y las cerradas en los últimos 7 días, más recientes primero. Solo lectura. */
export function listProposalsOfUser(scope: ProposalScope, now: Date, limit: number): Promise<DotDecisionProposal[]> {
    return prisma.dotDecisionProposal.findMany({
        where: {
            ...sc(scope),
            OR: [
                { status: { in: ['PENDING_CONFIRMATION', 'APPLYING'] } },
                { closedAt: { gte: new Date(now.getTime() - RECENT_CLOSED_MS) } },
            ],
        },
        orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
        take: limit,
    });
}

export async function claimProposal(
    id: number, scope: ProposalScope, now: Date,
): Promise<'claimed' | 'grant_revoked' | 'expired' | 'not_pending'> {
    const initial = await prisma.dotDecisionProposal.findFirst({ where: { id, ...sc(scope) } });
    if (!initial) return 'not_pending';
    return prisma.$transaction(async (tx) => {
        await lockCompany(tx, scope.companyId);
        const current = await tx.dotDecisionProposal.findFirst({ where: { id, ...sc(scope) } });
        if (!current || current.status !== 'PENDING_CONFIRMATION') return 'not_pending';

        const grant = await readGrant(tx, current.familyId, scope);
        if (!grant || grant.revokedAt !== null || !grantUsable(grant, now)) {
            const code = grant && grant.revokedAt === null ? 'CONEXION_VENCIDA' : 'CONEXION_REVOCADA';
            await closeInTx(tx, id, scope, 'CANCELLED', ['PENDING_CONFIRMATION'],
                { closedCode: code, closedMessage: CLOSED_MESSAGES[code] }, now);
            return 'grant_revoked';
        }

        const res = await tx.dotDecisionProposal.updateMany({
            where: { id, ...sc(scope), status: 'PENDING_CONFIRMATION', expiresAt: { gt: now } },
            data: { status: 'APPLYING', applyingAt: now, firstApplyingAt: current.firstApplyingAt ?? now },
        });
        if (res.count === 1) return 'claimed';
        if (current.expiresAt.getTime() <= now.getTime()) {
            await closeInTx(tx, id, scope, 'EXPIRED', ['PENDING_CONFIRMATION'], {}, now);
            return 'expired';
        }
        return 'not_pending';
    });
}

/** Cierra desde `from`. Con `tx` el llamador ya tiene el candado de Company; sin `tx` abre su transacción y lo toma. */
export async function closeProposal(
    id: number, scope: ProposalScope, to: CloseTo, from: DotProposalStatus[], extra: CloseExtra, now: Date, tx?: Tx,
): Promise<boolean> {
    if (tx) return closeInTx(tx, id, scope, to, from, extra, now);
    return prisma.$transaction(async (inner) => {
        await lockCompany(inner, scope.companyId);
        return closeInTx(inner, id, scope, to, from, extra, now);
    });
}

/** APPLYING → PENDING_CONFIRMATION (o EXPIRED si venció). Conserva `firstApplyingAt`. Con `staleBefore`, solo si `applyingAt` es anterior. */
export async function releaseClaim(
    id: number, scope: ProposalScope, now: Date, staleBefore?: Date,
): Promise<'pending' | 'expired'> {
    const initial = await prisma.dotDecisionProposal.findFirst({ where: { id, ...sc(scope) } });
    if (!initial) return 'pending';
    return prisma.$transaction(async (tx) => {
        await lockCompany(tx, scope.companyId);
        const current = await tx.dotDecisionProposal.findFirst({ where: { id, ...sc(scope) } });
        if (!current) return 'pending';
        if (current.status !== 'APPLYING') return current.status === 'EXPIRED' ? 'expired' : 'pending';
        // Con `staleBefore` (mantenimiento) solo se libera un reclamo todavía viejo: otro proceso pudo renovarlo.
        if (staleBefore && (current.applyingAt === null || current.applyingAt.getTime() >= staleBefore.getTime())) return 'pending';
        if (current.expiresAt.getTime() <= now.getTime()) {
            await closeInTx(tx, id, scope, 'EXPIRED', ['APPLYING'], {}, now);
            return 'expired';
        }
        await tx.dotDecisionProposal.updateMany({
            where: { id, ...sc(scope), status: 'APPLYING' },
            data: { status: 'PENDING_CONFIRMATION', applyingAt: null },
        });
        return 'pending';
    });
}
