import { afterAll, describe, expect, it } from '@jest/globals';
import { randomUUID } from 'node:crypto';
import type { DotProposalKind, DotProposalDecision } from '@prisma/client';
import prisma from '../../../utils/prisma';
import { cancelOpenProposalsOfFamilies, CLOSED_MESSAGES } from '../../../dot-connector/proposals/cancel';
import type { DotCaps } from '../../../dot-connector/proposals/caps';
import {
    claimProposal, closeProposal, findProposalOfUser, listProposalsOfUser, openProposal, releaseClaim,
    type ProposalScope,
} from '../../../dot-connector/proposals/repo';

/**
 * Repositorio de propuestas de decisión sobre la BD de integración.
 * Empresas A y B; en A dos ADMIN (U1, U2), cada uno con su familia viva.
 */

const RUN = `${Date.now()}_${process.pid}`;
const CAPS: DotCaps = { overtimeMaxMinutes: 480, leaveMaxDays: 10, maxPerHour: 10, maxPerDay: 30, expiryMinutes: 1440 };
const HOUR = 3_600_000;

interface Actor extends ProposalScope { roleId: number; familyId: string }
const companies: number[] = [];
const roles: number[] = [];
let seq = 0;

async function seedActor(companyId: number): Promise<Actor> {
    seq += 1;
    const tag = `${RUN}_${seq}`;
    const role = await prisma.role.create({ data: { name: `DOT_PR_ROLE_${tag}`, companyId } });
    roles.push(role.id);
    const user = await prisma.user.create({
        data: { name: `Dot pr ${tag}`, email: `dot_pr_${tag}@example.test`, username: `dot_pr_${tag}`, password: 'x', roleId: role.id, companyId, status: 'ACTIVE' },
    });
    const familyId = randomUUID();
    await prisma.oAuthGrant.create({
        data: { familyId, clientId: `dot-pr-${RUN}`, userId: user.id, companyId, scopes: ['dot:read', 'dot:hr.decide'], resource: 'https://dot.test/mcp', authStamp: 'a'.repeat(64) },
    });
    return { companyId, userId: user.id, roleId: role.id, familyId };
}

async function seedCompany(): Promise<number> {
    const c = await prisma.company.create({ data: { name: `DOT_PR_${RUN}_${companies.length}` } });
    companies.push(c.id);
    return c.id;
}

const input = (a: Actor, over: Partial<{ kind: DotProposalKind; requestId: number; decision: DotProposalDecision; approvedMinutes: number | null; reason: string; caps: DotCaps }> = {}) => ({
    companyId: a.companyId, userId: a.userId, familyId: a.familyId, clientId: `dot-pr-${RUN}`,
    kind: 'OVERTIME' as DotProposalKind, requestId: 101, decision: 'APPROVED' as DotProposalDecision, approvedMinutes: null as number | null,
    reason: 'Cumple el horario', caps: CAPS, ...over,
});
const auditCount = (companyId: number, action: string, entityId?: number) =>
    prisma.auditLog.count({ where: { companyId, action: action as never, ...(entityId ? { entityId } : {}) } });

afterAll(async () => {
    await prisma.auditLog.deleteMany({ where: { companyId: { in: companies } } });
    await prisma.dotDecisionProposal.deleteMany({ where: { companyId: { in: companies } } });
    await prisma.oAuthGrant.deleteMany({ where: { companyId: { in: companies } } });
    await prisma.user.deleteMany({ where: { companyId: { in: companies } } });
    await prisma.role.deleteMany({ where: { id: { in: roles } } });
    await prisma.company.deleteMany({ where: { id: { in: companies } } });
});

describe('proposals repo (BD real)', () => {
    it('openProposal crea con pendingKey y audita DOT_DECISION_PROPOSED', async () => {
        const a = await seedCompany(); const u1 = await seedActor(a);
        const r = await openProposal(input(u1), new Date());
        expect(r.status).toBe('created');
        if (r.status !== 'created') return;
        expect(r.proposal.pendingKey).toBe(`${u1.userId}:OVERTIME:101`);
        expect(r.proposal.status).toBe('PENDING_CONFIRMATION');
        expect(r.proposal.fingerprint).toMatch(/^[0-9a-f]{64}$/);
        expect(await auditCount(a, 'DOT_DECISION_PROPOSED', r.proposal.id)).toBe(1);
    });

    it('misma petición → reused, mismo id, sin segundo PROPOSED', async () => {
        const a = await seedCompany(); const u1 = await seedActor(a);
        const r1 = await openProposal(input(u1), new Date());
        const r2 = await openProposal(input(u1), new Date());
        expect(r2.status).toBe('reused');
        expect((r2 as { proposal: { id: number } }).proposal.id).toBe((r1 as { proposal: { id: number } }).proposal.id);
        expect(await auditCount(a, 'DOT_DECISION_PROPOSED')).toBe(1);
    });

    it('otra decisión de U1 para la misma solicitud → la anterior CANCELLED REEMPLAZADA', async () => {
        const a = await seedCompany(); const u1 = await seedActor(a);
        const r1 = await openProposal(input(u1), new Date());
        const r2 = await openProposal(input(u1, { decision: 'REJECTED', reason: 'No procede' }), new Date());
        expect(r2.status).toBe('created');
        const old = await prisma.dotDecisionProposal.findUniqueOrThrow({ where: { id: (r1 as { proposal: { id: number } }).proposal.id } });
        expect(old).toMatchObject({ status: 'CANCELLED', closedCode: 'REEMPLAZADA', closedMessage: CLOSED_MESSAGES.REEMPLAZADA, pendingKey: null });
        expect(old.closedAt).not.toBeNull();
        expect(await auditCount(a, 'DOT_DECISION_CANCELLED', old.id)).toBe(1);
    });

    it('U2 propone sobre la misma solicitud → no toca la de U1; ambas abiertas', async () => {
        const a = await seedCompany(); const u1 = await seedActor(a); const u2 = await seedActor(a);
        const r1 = await openProposal(input(u1), new Date());
        const r2 = await openProposal(input(u2), new Date());
        expect([r1.status, r2.status]).toEqual(['created', 'created']);
        const rows = await prisma.dotDecisionProposal.findMany({ where: { companyId: a } });
        expect(rows).toHaveLength(2);
        expect(rows.every(r => r.status === 'PENDING_CONFIRMATION')).toBe(true);
    });

    it('dos openProposal idénticos simultáneos → un created y un reused', async () => {
        const a = await seedCompany(); const u1 = await seedActor(a);
        const rs = await Promise.all([openProposal(input(u1), new Date()), openProposal(input(u1), new Date())]);
        expect(rs.map(r => r.status).sort()).toEqual(['created', 'reused']);
        expect(await prisma.dotDecisionProposal.count({ where: { companyId: a } })).toBe(1);
    });

    it('10 en la última hora → over_cap hora para U1; U2 sigue pudiendo; 30 en 24 h → over_cap dia', async () => {
        const a = await seedCompany(); const u1 = await seedActor(a); const u2 = await seedActor(a);
        const now = new Date();
        const seed = (u: Actor, n: number, ageMs: number, base: number) => prisma.dotDecisionProposal.createMany({
            data: Array.from({ length: n }, (_, i) => ({
                companyId: u.companyId, userId: u.userId, familyId: u.familyId, clientId: 'c', kind: 'OVERTIME' as const,
                requestId: base + i, decision: 'APPROVED' as const, reason: 'r', fingerprint: 'f'.repeat(64),
                status: 'DECLINED' as const, expiresAt: new Date(now.getTime() + HOUR), createdAt: new Date(now.getTime() - ageMs),
            })),
        });
        await seed(u1, 10, 5 * 60_000, 1000);
        expect(await openProposal(input(u1, { requestId: 5 }), now)).toEqual({ status: 'over_cap', ventana: 'hora', limite: 10 });
        expect((await openProposal(input(u2, { requestId: 5 }), now)).status).toBe('created');
        // U1: 30 hace entre 2 y 20 h (ninguna en la última hora).
        await prisma.dotDecisionProposal.deleteMany({ where: { companyId: a, userId: u1.userId } });
        await seed(u1, 30, 3 * HOUR, 2000);
        expect(await openProposal(input(u1, { requestId: 6 }), now)).toEqual({ status: 'over_cap', ventana: 'dia', limite: 30 });
    });

    it('over_cap no cancela la propuesta anterior', async () => {
        const a = await seedCompany(); const u1 = await seedActor(a);
        const r1 = await openProposal(input(u1), new Date());
        const r2 = await openProposal(input(u1, { decision: 'REJECTED', reason: 'otra', caps: { ...CAPS, maxPerHour: 1 } }), new Date());
        expect(r2.status).toBe('over_cap');
        const old = await prisma.dotDecisionProposal.findUniqueOrThrow({ where: { id: (r1 as { proposal: { id: number } }).proposal.id } });
        expect(old.status).toBe('PENDING_CONFIRMATION');
    });

    it('familia revocada o con familyExpiresAt pasado → grant_revoked y nada creado', async () => {
        const a = await seedCompany(); const u1 = await seedActor(a); const u2 = await seedActor(a);
        await prisma.oAuthGrant.update({ where: { familyId: u1.familyId }, data: { revokedAt: new Date(), revokedReason: 'MANUAL' } });
        await prisma.oAuthGrant.update({ where: { familyId: u2.familyId }, data: { familyExpiresAt: new Date(Date.now() - 1000) } });
        expect(await openProposal(input(u1), new Date())).toEqual({ status: 'grant_revoked' });
        expect(await openProposal(input(u2), new Date())).toEqual({ status: 'grant_revoked' });
        expect(await prisma.dotDecisionProposal.count({ where: { companyId: a } })).toBe(0);
    });

    it('una propuesta vencida se marca EXPIRED y se crea otra', async () => {
        const a = await seedCompany(); const u1 = await seedActor(a);
        const t0 = new Date(Date.now() - 2 * 24 * HOUR);
        const r1 = await openProposal(input(u1), t0);
        const r2 = await openProposal(input(u1), new Date());
        expect(r2.status).toBe('created');
        const old = await prisma.dotDecisionProposal.findUniqueOrThrow({ where: { id: (r1 as { proposal: { id: number } }).proposal.id } });
        expect(old.status).toBe('EXPIRED');
        expect(await auditCount(a, 'DOT_DECISION_EXPIRED', old.id)).toBe(1);
    });

    async function openOne(u: Actor, over = {}) {
        const r = await openProposal(input(u, over), new Date());
        if (r.status !== 'created') throw new Error(`no se creó: ${r.status}`);
        return r.proposal;
    }

    it('claimProposal con familia revocada → grant_revoked y CANCELLED CONEXION_REVOCADA', async () => {
        const a = await seedCompany(); const u1 = await seedActor(a);
        const p = await openOne(u1);
        await prisma.oAuthGrant.update({ where: { familyId: u1.familyId }, data: { revokedAt: new Date(), revokedReason: 'MANUAL' } });
        expect(await claimProposal(p.id, u1, new Date())).toBe('grant_revoked');
        const row = await prisma.dotDecisionProposal.findUniqueOrThrow({ where: { id: p.id } });
        expect(row).toMatchObject({ status: 'CANCELLED', closedCode: 'CONEXION_REVOCADA', closedMessage: CLOSED_MESSAGES.CONEXION_REVOCADA, pendingKey: null });
    });

    it('claimProposal con familyExpiresAt pasado y sin revokedAt → grant_revoked y CONEXION_VENCIDA', async () => {
        const a = await seedCompany(); const u1 = await seedActor(a);
        const p = await openOne(u1);
        await prisma.oAuthGrant.update({ where: { familyId: u1.familyId }, data: { familyExpiresAt: new Date(Date.now() - 1000) } });
        expect(await claimProposal(p.id, u1, new Date())).toBe('grant_revoked');
        const row = await prisma.dotDecisionProposal.findUniqueOrThrow({ where: { id: p.id } });
        expect(row).toMatchObject({ status: 'CANCELLED', closedCode: 'CONEXION_VENCIDA', closedMessage: CLOSED_MESSAGES.CONEXION_VENCIDA });
    });

    it('claimProposal concurrente → un claimed y un not_pending', async () => {
        const a = await seedCompany(); const u1 = await seedActor(a);
        const p = await openOne(u1);
        const rs = await Promise.all([claimProposal(p.id, u1, new Date()), claimProposal(p.id, u1, new Date())]);
        expect(rs.sort()).toEqual(['claimed', 'not_pending']);
        const row = await prisma.dotDecisionProposal.findUniqueOrThrow({ where: { id: p.id } });
        expect(row.status).toBe('APPLYING');
        expect(row.applyingAt).not.toBeNull();
        expect(row.firstApplyingAt).not.toBeNull();
    });

    it('claimProposal con el scope de U2 sobre la propuesta de U1 → not_pending y la fila no cambia', async () => {
        const a = await seedCompany(); const u1 = await seedActor(a); const u2 = await seedActor(a);
        const p = await openOne(u1);
        expect(await claimProposal(p.id, u2, new Date())).toBe('not_pending');
        const row = await prisma.dotDecisionProposal.findUniqueOrThrow({ where: { id: p.id } });
        expect(row.status).toBe('PENDING_CONFIRMATION');
        expect(row.applyingAt).toBeNull();
    });

    it('releaseClaim conserva firstApplyingAt y un segundo claim no lo cambia', async () => {
        const a = await seedCompany(); const u1 = await seedActor(a);
        const p = await openOne(u1);
        const t1 = new Date(Date.now() - 60_000);
        expect(await claimProposal(p.id, u1, t1)).toBe('claimed');
        expect(await releaseClaim(p.id, u1, new Date())).toBe('pending');
        const released = await prisma.dotDecisionProposal.findUniqueOrThrow({ where: { id: p.id } });
        expect(released.status).toBe('PENDING_CONFIRMATION');
        expect(released.applyingAt).toBeNull();
        expect(released.firstApplyingAt?.getTime()).toBe(t1.getTime());
        expect(await claimProposal(p.id, u1, new Date())).toBe('claimed');
        const again = await prisma.dotDecisionProposal.findUniqueOrThrow({ where: { id: p.id } });
        expect(again.firstApplyingAt?.getTime()).toBe(t1.getTime());
        expect(again.applyingAt?.getTime()).toBeGreaterThan(t1.getTime());
    });

    it('releaseClaim de una vencida → expired', async () => {
        const a = await seedCompany(); const u1 = await seedActor(a);
        const p = await openOne(u1);
        expect(await claimProposal(p.id, u1, new Date())).toBe('claimed');
        expect(await releaseClaim(p.id, u1, new Date(Date.now() + 2 * 24 * HOUR))).toBe('expired');
        expect((await prisma.dotDecisionProposal.findUniqueOrThrow({ where: { id: p.id } })).status).toBe('EXPIRED');
    });

    it('claimProposal vencida → expired, EXPIRED auditada una vez', async () => {
        const a = await seedCompany(); const u1 = await seedActor(a);
        const p = await openOne(u1);
        const later = new Date(Date.now() + 2 * 24 * HOUR);
        expect(await claimProposal(p.id, u1, later)).toBe('expired');
        expect(await claimProposal(p.id, u1, later)).toBe('not_pending');
        const row = await prisma.dotDecisionProposal.findUniqueOrThrow({ where: { id: p.id } });
        expect(row).toMatchObject({ status: 'EXPIRED', pendingKey: null });
        expect(await auditCount(a, 'DOT_DECISION_EXPIRED', p.id)).toBe(1);
    });

    it('closeProposal fuera de from → false sin audit; con el scope de otro usuario → false', async () => {
        const a = await seedCompany(); const u1 = await seedActor(a); const u2 = await seedActor(a);
        const p = await openOne(u1);
        expect(await closeProposal(p.id, u1, 'CONFIRMED', ['APPLYING'], {}, new Date())).toBe(false);
        expect(await auditCount(a, 'DOT_DECISION_CONFIRMED')).toBe(0);
        expect(await closeProposal(p.id, u2, 'DECLINED', ['PENDING_CONFIRMATION'], {}, new Date())).toBe(false);
        expect((await prisma.dotDecisionProposal.findUniqueOrThrow({ where: { id: p.id } })).status).toBe('PENDING_CONFIRMATION');
        expect(await closeProposal(p.id, u1, 'DECLINED', ['PENDING_CONFIRMATION'], {}, new Date())).toBe(true);
        const row = await prisma.dotDecisionProposal.findUniqueOrThrow({ where: { id: p.id } });
        expect(row).toMatchObject({ status: 'DECLINED', pendingKey: null });
        expect(await auditCount(a, 'DOT_DECISION_DECLINED', p.id)).toBe(1);
    });

    it('closeProposal con tx y resultJson/closedCode', async () => {
        const a = await seedCompany(); const u1 = await seedActor(a);
        const p = await openOne(u1);
        await claimProposal(p.id, u1, new Date());
        const ok = await prisma.$transaction(async tx => {
            await tx.$queryRaw`SELECT id FROM \`Company\` WHERE id = ${a} FOR UPDATE`;
            return closeProposal(p.id, u1, 'FAILED', ['APPLYING'], { closedCode: 'SALDO', closedMessage: 'Saldo insuficiente', resultJson: { x: 1 } }, new Date(), tx);
        });
        expect(ok).toBe(true);
        const row = await prisma.dotDecisionProposal.findUniqueOrThrow({ where: { id: p.id } });
        expect(row).toMatchObject({ status: 'FAILED', closedCode: 'SALDO', resultJson: { x: 1 } });
        const log = await prisma.auditLog.findFirstOrThrow({ where: { companyId: a, action: 'DOT_DECISION_FAILED' } });
        expect(log.details).toMatchObject({ via: 'dot', proposalId: p.id, tipo: 'HORAS_EXTRA', decision: 'APPROVED', closedCode: 'SALDO' });
        expect(log.userId).toBe(u1.userId);
        expect(log.entityType).toBe('DotDecisionProposal');
    });

    it('cancelOpenProposalsOfFamilies con CONEXION_VENCIDA; una APPLYING de la familia no cambia', async () => {
        const a = await seedCompany(); const u1 = await seedActor(a);
        const pend = await openOne(u1, { requestId: 1 });
        const applying = await openOne(u1, { requestId: 2 });
        await claimProposal(applying.id, u1, new Date());
        const n = await prisma.$transaction(async tx => {
            await tx.$queryRaw`SELECT id FROM \`Company\` WHERE id = ${a} FOR UPDATE`;
            return cancelOpenProposalsOfFamilies([u1.familyId], 'CONEXION_VENCIDA', new Date(), tx);
        });
        expect(n).toBe(1);
        expect(await prisma.dotDecisionProposal.findUniqueOrThrow({ where: { id: pend.id } }))
            .toMatchObject({ status: 'CANCELLED', closedCode: 'CONEXION_VENCIDA', closedMessage: CLOSED_MESSAGES.CONEXION_VENCIDA, pendingKey: null });
        expect((await prisma.dotDecisionProposal.findUniqueOrThrow({ where: { id: applying.id } })).status).toBe('APPLYING');
        expect(await auditCount(a, 'DOT_DECISION_CANCELLED', pend.id)).toBe(1);
        expect(await auditCount(a, 'DOT_DECISION_CANCELLED', applying.id)).toBe(0);
    });

    it('findProposalOfUser y listProposalsOfUser: U2 no ve la de U1; B no ve las de A', async () => {
        const a = await seedCompany(); const b = await seedCompany();
        const u1 = await seedActor(a); const u2 = await seedActor(a); const ub = await seedActor(b);
        const p = await openOne(u1);
        expect((await findProposalOfUser(p.id, u1))?.id).toBe(p.id);
        expect(await findProposalOfUser(p.id, u2)).toBeNull();
        expect(await findProposalOfUser(p.id, { companyId: b, userId: u1.userId })).toBeNull();
        expect(await findProposalOfUser(p.id, ub)).toBeNull();
        expect((await listProposalsOfUser(u1, new Date(), 50)).map(x => x.id)).toEqual([p.id]);
        expect(await listProposalsOfUser(u2, new Date(), 50)).toEqual([]);
        expect(await listProposalsOfUser(ub, new Date(), 50)).toEqual([]);
    });

    it('listProposalsOfUser: abiertas más cerradas de los últimos 7 días, más recientes primero, con límite', async () => {
        const a = await seedCompany(); const u1 = await seedActor(a);
        const now = new Date();
        const old = await openOne(u1, { requestId: 1 });
        await closeProposal(old.id, u1, 'DECLINED', ['PENDING_CONFIRMATION'], {}, new Date(now.getTime() - 8 * 24 * HOUR));
        const recent = await openOne(u1, { requestId: 2 });
        await closeProposal(recent.id, u1, 'DECLINED', ['PENDING_CONFIRMATION'], {}, new Date(now.getTime() - HOUR));
        const open = await openOne(u1, { requestId: 3 });
        const ids = (await listProposalsOfUser(u1, now, 50)).map(x => x.id);
        expect(ids).toEqual([open.id, recent.id]);
        expect(await listProposalsOfUser(u1, now, 1)).toHaveLength(1);
    });
});
