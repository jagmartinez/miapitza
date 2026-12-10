import { afterAll, afterEach, beforeEach, describe, expect, it, jest } from '@jest/globals';
import { randomUUID } from 'node:crypto';
import prisma from '../../../utils/prisma';
import { sha256Hex } from '../../../dot-connector/crypto';
import { createCode, createPreAuth, upsertClient } from '../../../dot-connector/repo';
import { logDotAlerts, runDotMaintenance, startDotMaintenance } from '../../../dot-connector/maintenance';
import { proposalFingerprint } from '../../../dot-connector/proposals/repo';
import { releaseClaim } from '../../../dot-connector/proposals/repo';
import { CLOSED_MESSAGES } from '../../../dot-connector/proposals/cancel';
import { makeTestCfg } from './test-app';

const RUN = `${Date.now()}_${process.pid}`;
const RESOURCE = 'https://dot.test/mcp';
const REDIRECT = 'https://chatgpt.com/connector/oauth/cb';
const HOUR = 3600_000;
const DAY = 24 * HOUR;
// `purgeExpired` y el borrado de DCR son globales: `now` es el reloj real para no
// borrar filas vigentes de otras pruebas; las filas propias se fechan hacia atrás.
const NOW = new Date();
const ago = (ms: number) => new Date(NOW.getTime() - ms);
const hash = () => sha256Hex(randomUUID());
const cfg = makeTestCfg();

interface Seeded { companyId: number; userId: number; roleId: number }
const seeded: Seeded[] = [];
const clientIds: string[] = [];

async function seedCompany(tag: string): Promise<Seeded> {
    const company = await prisma.company.create({ data: { name: `DOT_MANT_${tag}_${RUN}` } });
    const role = await prisma.role.create({ data: { name: `DOT_MANT_ROLE_${tag}_${RUN}`, companyId: company.id } });
    const user = await prisma.user.create({
        data: {
            name: `Dot ${tag}`,
            email: `dot_mant_${tag}_${RUN}@example.test`,
            username: `dot_mant_${tag}_${RUN}`,
            password: 'x',
            roleId: role.id,
            companyId: company.id,
            status: 'ACTIVE',
        },
    });
    const row = { companyId: company.id, userId: user.id, roleId: role.id };
    seeded.push(row);
    return row;
}

async function client(tag: string, kind: 'DCR' | 'CIMD', createdAt: Date, lastUsedAt: Date | null = null): Promise<string> {
    const clientId = `dot-mant-${tag}-${RUN}`;
    clientIds.push(clientId);
    await upsertClient({ clientId, kind, redirectUris: [REDIRECT] }, createdAt);
    if (lastUsedAt) await prisma.oAuthClient.update({ where: { clientId }, data: { lastUsedAt } });
    return clientId;
}

async function grant(s: Seeded, clientId: string, over: { revokedAt?: Date; revokedReason?: 'SEGURIDAD' | 'MANUAL' | 'VENCIDA'; familyExpiresAt?: Date } = {}) {
    const familyId = randomUUID();
    await prisma.oAuthGrant.create({
        data: {
            familyId, clientId, userId: s.userId, companyId: s.companyId, scopes: ['dot:read'], resource: RESOURCE,
            authStamp: 'a'.repeat(64), createdAt: ago(10 * DAY), revokedAt: over.revokedAt ?? null, revokedReason: over.revokedReason ?? null,
            familyExpiresAt: over.familyExpiresAt ?? null,
        },
    });
    return familyId;
}

afterAll(async () => {
    const companyIds = seeded.map(s => s.companyId);
    await prisma.dotDecisionProposal.deleteMany({ where: { companyId: { in: companyIds } } });
    await prisma.leaveRequest.deleteMany({ where: { companyId: { in: companyIds } } });
    await prisma.leaveType.deleteMany({ where: { companyId: { in: companyIds } } });
    await prisma.oAuthToken.deleteMany({ where: { companyId: { in: companyIds } } });
    await prisma.auditLog.deleteMany({ where: { companyId: { in: companyIds } } });
    await prisma.oAuthGrant.deleteMany({ where: { companyId: { in: companyIds } } });
    await prisma.oAuthAuthorizationCode.deleteMany({ where: { companyId: { in: companyIds } } });
    await prisma.oAuthAuthorizationRequest.deleteMany({ where: { clientId: { in: clientIds } } });
    await prisma.oAuthPreAuthorization.deleteMany({ where: { companyId: { in: companyIds } } });
    await prisma.oAuthClient.deleteMany({ where: { clientId: { in: clientIds } } });
    await prisma.dotRejectedAttempt.deleteMany({ where: { value: { contains: RUN } } });
    await prisma.user.deleteMany({ where: { id: { in: seeded.map(s => s.userId) } } });
    await prisma.role.deleteMany({ where: { id: { in: seeded.map(s => s.roleId) } } });
    await prisma.company.deleteMany({ where: { id: { in: companyIds } } });
});

describe('mantenimiento del conector dot (BD real)', () => {
    let logs: string[];
    beforeEach(() => {
        logs = [];
        jest.spyOn(console, 'log').mockImplementation((...a: unknown[]) => { logs.push(a.map(String).join(' ')); });
    });
    afterEach(() => { jest.restoreAllMocks(); });

    it('purga solicitudes y códigos vencidos', async () => {
        const s = await seedCompany('PURGA');
        const clientId = await client('purga', 'CIMD', ago(DAY));
        const reqVieja = hash();
        const reqVigente = hash();
        const base = { clientId, redirectUri: REDIRECT, scopes: ['dot:read'], codeChallenge: 'c'.repeat(43), resource: RESOURCE, csrfHash: 'f'.repeat(64) };
        await prisma.oAuthAuthorizationRequest.create({ data: { ...base, idHash: reqVieja, createdAt: ago(HOUR), expiresAt: ago(HOUR - 600_000) } });
        await prisma.oAuthAuthorizationRequest.create({ data: { ...base, idHash: reqVigente, createdAt: NOW, expiresAt: new Date(NOW.getTime() + 600_000) } });
        // Los códigos se borran 1 h después de vencer: el reúso de uno ya canjeado se detecta sin depender del temporizador.
        const codeViejo = await createCode({ codeHash: hash(), clientId, userId: s.userId, companyId: s.companyId, scopes: ['dot:read'], codeChallenge: 'c'.repeat(43), redirectUri: REDIRECT, resource: RESOURCE }, ago(2 * HOUR));
        const codeRecienVencido = await createCode({ codeHash: hash(), clientId, userId: s.userId, companyId: s.companyId, scopes: ['dot:read'], codeChallenge: 'c'.repeat(43), redirectUri: REDIRECT, resource: RESOURCE }, ago(30 * 60_000));
        await prisma.oAuthAuthorizationCode.update({ where: { id: codeRecienVencido.id }, data: { usedAt: ago(30 * 60_000) } });
        const codeVigente = await createCode({ codeHash: hash(), clientId, userId: s.userId, companyId: s.companyId, scopes: ['dot:read'], codeChallenge: 'c'.repeat(43), redirectUri: REDIRECT, resource: RESOURCE }, NOW);
        const preVieja = await createPreAuth({ userId: s.userId, companyId: s.companyId }, ago(HOUR));
        const preVigente = await createPreAuth({ userId: s.userId, companyId: s.companyId }, NOW);

        const r = await runDotMaintenance(NOW, cfg);

        expect(r.purgados).toBeGreaterThanOrEqual(3);
        expect(await prisma.oAuthAuthorizationRequest.findUnique({ where: { idHash: reqVieja } })).toBeNull();
        expect(await prisma.oAuthAuthorizationRequest.findUnique({ where: { idHash: reqVigente } })).not.toBeNull();
        expect(await prisma.oAuthAuthorizationCode.findUnique({ where: { id: codeViejo.id } })).toBeNull();
        expect(await prisma.oAuthAuthorizationCode.findUnique({ where: { id: codeVigente.id } })).not.toBeNull();
        expect(await prisma.oAuthAuthorizationCode.findUnique({ where: { id: codeRecienVencido.id } })).not.toBeNull();
        expect(await prisma.oAuthPreAuthorization.findUnique({ where: { id: preVieja.id } })).toBeNull();
        expect(await prisma.oAuthPreAuthorization.findUnique({ where: { id: preVigente.id } })).not.toBeNull();
    });

    it('conserva DCR con familia y borra DCR sin uso de 8 días', async () => {
        const s = await seedCompany('DCR');
        const sinUso = await client('sinuso', 'DCR', ago(8 * DAY));
        const conFamilia = await client('confam', 'DCR', ago(8 * DAY));
        const reciente = await client('reciente', 'DCR', ago(6 * DAY));
        const usado = await client('usado', 'DCR', ago(8 * DAY), ago(DAY));
        await grant(s, conFamilia, { revokedAt: ago(9 * DAY), revokedReason: 'MANUAL' });

        const r = await runDotMaintenance(NOW, cfg);

        expect(r.clientesBorrados).toBeGreaterThanOrEqual(1);
        const left = await prisma.oAuthClient.findMany({ where: { clientId: { in: [sinUso, conFamilia, reciente, usado] } }, select: { clientId: true } });
        expect(left.map(c => c.clientId).sort()).toEqual([conFamilia, reciente, usado].sort());
    });

    it('familia vencida → queda revocada con VENCIDA y con auditoría; las vigentes y las sin vencimiento no se tocan', async () => {
        const s = await seedCompany('VENCIDA');
        const c1 = await client('venc1', 'DCR', ago(DAY), ago(HOUR));
        const c2 = await client('venc2', 'DCR', ago(DAY), ago(HOUR));
        const c3 = await client('venc3', 'DCR', ago(DAY), ago(HOUR));
        const c4 = await client('venc4', 'DCR', ago(DAY), ago(HOUR));
        const vencida = await grant(s, c1, { familyExpiresAt: ago(1000) });
        const vigente = await grant(s, c2, { familyExpiresAt: new Date(NOW.getTime() + DAY) });
        const sinVencimiento = await grant(s, c3);
        const yaRevocada = await grant(s, c4, { familyExpiresAt: ago(DAY), revokedAt: ago(2 * HOUR), revokedReason: 'MANUAL' });

        await runDotMaintenance(NOW, cfg);

        const rows = await prisma.oAuthGrant.findMany({ where: { familyId: { in: [vencida, vigente, sinVencimiento, yaRevocada] } } });
        const by = Object.fromEntries(rows.map(r => [r.familyId, r]));
        expect(by[vencida].revokedReason).toBe('VENCIDA');
        expect(by[vencida].revokedAt).not.toBeNull();
        expect(by[vigente].revokedAt).toBeNull();
        expect(by[sinVencimiento].revokedAt).toBeNull();
        expect(by[yaRevocada].revokedReason).toBe('MANUAL');
        const audits = await prisma.auditLog.findMany({ where: { companyId: s.companyId, action: 'DOT_REVOKED' } });
        expect(audits).toHaveLength(1);
        expect(audits[0].details).toMatchObject({ detalle: 'VENCIDA_30_DIAS', motivo: 'VENCIDA', familyId: vencida });

        // Idempotente: otro ciclo no vuelve a revocar ni a auditar.
        await runDotMaintenance(NOW, cfg);
        expect(await prisma.auditLog.count({ where: { companyId: s.companyId, action: 'DOT_REVOKED' } })).toBe(1);
    });

    it('borra rechazos de más de 7 días', async () => {
        const viejo = await prisma.dotRejectedAttempt.create({ data: { kind: 'CLIENTE', value: `viejo-${RUN}`, createdAt: ago(8 * DAY) } });
        const nuevo = await prisma.dotRejectedAttempt.create({ data: { kind: 'CLIENTE', value: `nuevo-${RUN}`, createdAt: ago(6 * DAY) } });

        await runDotMaintenance(NOW, cfg);

        expect(await prisma.dotRejectedAttempt.findUnique({ where: { id: viejo.id } })).toBeNull();
        expect(await prisma.dotRejectedAttempt.findUnique({ where: { id: nuevo.id } })).not.toBeNull();
    });

    it('dot_alerta una vez por cada revocación o rechazo nuevo de la ventana', async () => {
        const s = await seedCompany('ALERTA');
        const clientId = await client('alerta', 'CIMD', ago(DAY));
        const since = ago(15 * 60_000);
        const dentro = await grant(s, clientId, { revokedAt: ago(5 * 60_000), revokedReason: 'SEGURIDAD' });
        const antes = await grant(s, clientId, { revokedAt: ago(20 * 60_000), revokedReason: 'MANUAL' });
        await prisma.dotRejectedAttempt.create({ data: { kind: 'REDIRECT_URI', value: `https://x.test/${RUN}`, createdAt: ago(60_000) } });
        await prisma.dotRejectedAttempt.create({ data: { kind: 'CLIENTE', value: `antes-${RUN}`, createdAt: ago(20 * 60_000) } });

        await logDotAlerts(since, NOW);

        const alertas = logs.filter(l => l.includes('"event":"dot_alerta"')).map(l => JSON.parse(l));
        const mias = alertas.filter(a => a.familyId === dentro || a.familyId === antes || String(a.valor ?? '').includes(RUN));
        expect(mias).toHaveLength(2);
        expect(mias).toEqual(expect.arrayContaining([
            expect.objectContaining({ tipo: 'REVOCACION', familyId: dentro, companyId: s.companyId, motivo: 'SEGURIDAD' }),
            expect.objectContaining({ tipo: 'RECHAZO', kind: 'REDIRECT_URI', valor: `https://x.test/${RUN}` }),
        ]));

        // La siguiente ventana empieza donde terminó esta: no repite.
        logs.length = 0;
        await logDotAlerts(NOW, new Date(NOW.getTime() + 1));
        expect(logs.filter(l => l.includes(dentro) || l.includes(RUN))).toEqual([]);
    });

    it('purga novedades de 31 días con sus entregas y sus estados, y conserva las de 29', async () => {
        const s = await seedCompany('NOVEDADES');
        const base = { companyId: s.companyId, tipo: 'cliente_inconforme', datos: { encuestaId: 1 }, urgente: false, visibleDesde: ago(40 * DAY) };
        const vieja = await prisma.dotNovedad.create({ data: { ...base, dedupeKey: `nov-vieja-${RUN}`, creadoEn: ago(31 * DAY) } });
        const reciente = await prisma.dotNovedad.create({ data: { ...base, dedupeKey: `nov-reciente-${RUN}`, creadoEn: ago(29 * DAY) } });
        for (const novedadId of [vieja.id, reciente.id]) {
            await prisma.dotNovedadEntrega.create({ data: { novedadId, userId: s.userId, companyId: s.companyId, entregas: 1, primeraEn: ago(DAY), ultimaEn: ago(DAY) } });
        }
        const estadoViejo = await prisma.dotDetectorEstado.create({ data: { companyId: s.companyId, clave: `stock:${RUN}:1`, actualizadoEn: ago(31 * DAY) } });
        const estadoReciente = await prisma.dotDetectorEstado.create({ data: { companyId: s.companyId, clave: `stock:${RUN}:2`, actualizadoEn: ago(29 * DAY) } });

        const r = await runDotMaintenance(NOW, cfg);

        expect(r).toMatchObject({ novedadesPurgadas: expect.any(Number) });
        expect(r.novedadesPurgadas).toBeGreaterThanOrEqual(2);
        expect(await prisma.dotNovedad.findUnique({ where: { id: vieja.id } })).toBeNull();
        expect(await prisma.dotNovedadEntrega.count({ where: { novedadId: vieja.id } })).toBe(0);
        expect(await prisma.dotNovedad.findUnique({ where: { id: reciente.id } })).not.toBeNull();
        expect(await prisma.dotNovedadEntrega.count({ where: { novedadId: reciente.id } })).toBe(1);
        expect(await prisma.dotDetectorEstado.findUnique({ where: { id: estadoViejo.id } })).toBeNull();
        expect(await prisma.dotDetectorEstado.findUnique({ where: { id: estadoReciente.id } })).not.toBeNull();
    });

    it('CANAL_CAIDO una vez por transición y se rearma tras una lectura', async () => {
        const s = await seedCompany('CANAL');
        const clientId = await client('canal', 'DCR', ago(DAY), ago(HOUR));
        await grant(s, clientId);
        const caidos = () => logs.filter(l => l.includes('"event":"dot_alerta"')).map(l => JSON.parse(l))
            .filter(a => a.tipo === 'CANAL_CAIDO' && a.companyId === s.companyId);
        const clave = () => prisma.dotDetectorEstado.findUnique({ where: { companyId_clave: { companyId: s.companyId, clave: 'canal_caido' } } });

        // Conexión de 10 días y nadie ha leído: avisa una vez.
        expect(await logDotAlerts(ago(15 * 60_000), NOW)).toBeGreaterThanOrEqual(1);
        expect(caidos()).toEqual([expect.objectContaining({ tipo: 'CANAL_CAIDO', companyId: s.companyId })]);
        expect((await clave())?.activo).toBe(true);

        // Mientras siga caído, no repite.
        await logDotAlerts(NOW, new Date(NOW.getTime() + 1));
        await logDotAlerts(new Date(NOW.getTime() + 1), new Date(NOW.getTime() + 2));
        expect(caidos()).toHaveLength(1);

        // Una lectura reciente rearma el aviso (suelta el flanco) sin avisar.
        await prisma.dotNovedadesLector.create({ data: { userId: s.userId, companyId: s.companyId, leidoEn: ago(HOUR) } });
        await logDotAlerts(new Date(NOW.getTime() + 2), new Date(NOW.getTime() + 3));
        expect(caidos()).toHaveLength(1);
        expect((await clave())?.activo).toBe(false);

        // 25 h después de esa lectura, otra transición: avisa de nuevo, una sola vez.
        const luego = new Date(NOW.getTime() + 24 * HOUR + 60_000);
        await logDotAlerts(NOW, luego);
        await logDotAlerts(luego, new Date(luego.getTime() + 1));
        expect(caidos()).toHaveLength(2);
    });

    it('CANAL_CAIDO no avisa con una conexión de menos de 24 h ni con una lectura reciente', async () => {
        const reciente = await seedCompany('CANAL_NUEVA');
        const c1 = await client('canalnueva', 'DCR', ago(DAY), ago(HOUR));
        const familyId = await grant(reciente, c1);
        await prisma.oAuthGrant.update({ where: { familyId }, data: { createdAt: ago(3 * HOUR) } });
        const leida = await seedCompany('CANAL_LEIDA');
        const c2 = await client('canalleida', 'DCR', ago(DAY), ago(HOUR));
        await grant(leida, c2);
        await prisma.dotNovedadesLector.create({ data: { userId: leida.userId, companyId: leida.companyId, leidoEn: ago(2 * HOUR) } });

        await logDotAlerts(ago(15 * 60_000), NOW);

        const mios = logs.filter(l => l.includes('"event":"dot_alerta"')).map(l => JSON.parse(l))
            .filter(a => a.tipo === 'CANAL_CAIDO' && [reciente.companyId, leida.companyId].includes(a.companyId));
        expect(mios).toEqual([]);
    });

    it('startDotMaintenance corre en el arranque, no lanza ante errores y se detiene', async () => {
        const handle = { router: null as never, cfg, stop: () => undefined };
        const boom = jest.spyOn(prisma.oAuthAuthorizationRequest, 'deleteMany').mockRejectedValue(new Error('bd caída') as never);
        const stop = startDotMaintenance(handle);
        // Deja correr el primer ciclo (asíncrono).
        for (let i = 0; i < 50 && !logs.some(l => l.includes('dot_mantenimiento_error')); i += 1) {
            await new Promise(r => setTimeout(r, 20));
        }
        stop();
        expect(boom).toHaveBeenCalled();
        const err = logs.find(l => l.includes('dot_mantenimiento_error'));
        expect(err).toBeDefined();
        expect(JSON.parse(err!)).toEqual(expect.objectContaining({ fase: 'purga', error: expect.objectContaining({ message: 'bd caída' }) }));
    });
});


describe('mantenimiento de propuestas (BD real)', () => {
    const MIN = 60_000;
    let seq = 0;

    interface Ctx { s: Seeded; clientId: string; familyId: string; leaveTypeId: number }
    async function ctx(tag: string, grantOver: Parameters<typeof grant>[2] = {}): Promise<Ctx> {
        const s = await seedCompany(`P${tag}`);
        const clientId = await client(`prop-${tag}`, 'CIMD', ago(DAY));
        const familyId = await grant(s, clientId, grantOver);
        const lt = await prisma.leaveType.create({ data: { companyId: s.companyId, code: `L${tag}${RUN}`.slice(0, 50), name: 'Vacaciones' } });
        return { s, clientId, familyId, leaveTypeId: lt.id };
    }

    async function leave(c: Ctx, over: { status?: 'PENDING' | 'APPROVED' | 'REJECTED'; decidedAt?: Date; decidedById?: number } = {}) {
        seq += 1;
        const day = new Date(Date.UTC(2026, 5, 1) + seq * DAY);
        const r = await prisma.leaveRequest.create({
            data: {
                companyId: c.s.companyId, userId: c.s.userId, leaveTypeId: c.leaveTypeId, startDate: day, endDate: day,
                fraction: 'FULL_DAY', requestedAmount: 1, balanceUnit: 'DAYS', reason: 'Trámite', status: over.status ?? 'PENDING',
                requestedById: c.s.userId, submittedAt: ago(DAY),
                ...(over.decidedAt ? { decidedAt: over.decidedAt, decidedById: over.decidedById ?? c.s.userId } : {}),
            },
        });
        return r.id;
    }

    async function proposal(c: Ctx, requestId: number, over: {
        status?: 'PENDING_CONFIRMATION' | 'APPLYING' | 'CONFIRMED' | 'CANCELLED'; expiresAt?: Date;
        applyingAt?: Date | null; firstApplyingAt?: Date | null; closedAt?: Date | null; familyId?: string;
    } = {}) {
        const status = over.status ?? 'PENDING_CONFIRMATION';
        const open = status === 'PENDING_CONFIRMATION' || status === 'APPLYING';
        return prisma.dotDecisionProposal.create({
            data: {
                companyId: c.s.companyId, userId: c.s.userId, familyId: over.familyId ?? c.familyId, clientId: c.clientId, kind: 'LEAVE', requestId,
                decision: 'APPROVED', reason: 'Cumple', fingerprint: proposalFingerprint('LEAVE', requestId, 'APPROVED', null, 'Cumple'),
                pendingKey: open ? `${c.s.userId}:LEAVE:${requestId}` : null, status,
                expiresAt: over.expiresAt ?? new Date(NOW.getTime() + DAY), applyingAt: over.applyingAt ?? null,
                firstApplyingAt: over.firstApplyingAt ?? null, closedAt: over.closedAt ?? (open ? null : ago(HOUR)),
            },
        });
    }

    /** La marca que deja `applyDecision` al decidir: sin ella la conciliación no atribuye la decisión al dot. */
    const dotMark = (c: Ctx, requestId: number, proposalId: number) => prisma.auditLog.create({
        data: {
            companyId: c.s.companyId, userId: c.s.userId, entityType: 'LeaveRequest', entityId: requestId, action: 'UPDATE',
            details: { via: 'dot', proposalId, transition: 'PENDING->APPROVED' },
        },
    });

    const row = (id: number) => prisma.dotDecisionProposal.findUnique({ where: { id } });
    const auditCount = (companyId: number, action: string) => prisma.auditLog.count({ where: { companyId, action: action as never } });

    it('vence la pendiente y audita una vez aunque corra dos veces', async () => {
        const c = await ctx('exp');
        const vencida = await proposal(c, await leave(c), { expiresAt: ago(MIN) });
        const vigente = await proposal(c, await leave(c));

        const r1 = await runDotMaintenance(NOW, cfg);
        const r2 = await runDotMaintenance(NOW, cfg);

        expect(r1.vencidas).toBeGreaterThanOrEqual(1);
        expect(await row(vencida.id)).toMatchObject({ status: 'EXPIRED', pendingKey: null });
        expect((await row(vencida.id))!.closedAt).not.toBeNull();
        expect(await row(vigente.id)).toMatchObject({ status: 'PENDING_CONFIRMATION' });
        // La segunda corrida no vuelve a vencer esta fila.
        expect(r2.vencidas).toBeLessThan(r1.vencidas);
        expect(await auditCount(c.s.companyId, 'DOT_DECISION_EXPIRED')).toBe(1);
    });

    it('pendiente de una familia revocada a mano en la BD → CANCELLED CONEXION_REVOCADA', async () => {
        const c = await ctx('rev', { revokedAt: ago(HOUR), revokedReason: 'MANUAL' });
        const abierta = await proposal(c, await leave(c));
        const aplicando = await proposal(c, await leave(c), { status: 'APPLYING', applyingAt: ago(MIN), firstApplyingAt: ago(MIN) });

        const r = await runDotMaintenance(NOW, cfg);

        expect(r.canceladas).toBeGreaterThanOrEqual(1);
        expect(await row(abierta.id)).toMatchObject({ status: 'CANCELLED', closedCode: 'CONEXION_REVOCADA', closedMessage: CLOSED_MESSAGES.CONEXION_REVOCADA, pendingKey: null });
        // Una aplicación en curso no se detiene.
        expect(await row(aplicando.id)).toMatchObject({ status: 'APPLYING' });
        expect(await auditCount(c.s.companyId, 'DOT_DECISION_CANCELLED')).toBe(1);
    });

    it('pendiente de una familia con familyExpiresAt pasado y sin revokedAt → CANCELLED CONEXION_VENCIDA', async () => {
        const c = await ctx('ven', { familyExpiresAt: ago(MIN) });
        const abierta = await proposal(c, await leave(c));

        await runDotMaintenance(NOW, cfg);

        expect(await row(abierta.id)).toMatchObject({ status: 'CANCELLED', closedCode: 'CONEXION_VENCIDA', closedMessage: CLOSED_MESSAGES.CONEXION_VENCIDA });
    });

    it('APPLYING de hace 11 min con la solicitud decidida por el usuario (mismos minutos) después de firstApplyingAt → CONFIRMED', async () => {
        const c = await ctx('rc1');
        const requestId = await leave(c, { status: 'APPROVED', decidedAt: ago(10 * MIN) });
        const p = await proposal(c, requestId, { status: 'APPLYING', applyingAt: ago(11 * MIN), firstApplyingAt: ago(11 * MIN) });
        await dotMark(c, requestId, p.id);

        const r = await runDotMaintenance(NOW, cfg);

        expect(r.reconciliadas).toBeGreaterThanOrEqual(1);
        expect(await row(p.id)).toMatchObject({ status: 'CONFIRMED', pendingKey: null });
        expect(await auditCount(c.s.companyId, 'DOT_DECISION_CONFIRMED')).toBe(1);
    });

    it('APPLYING de hace 11 min, liberado y reclamado de nuevo, con la decisión entre firstApplyingAt y applyingAt → CONFIRMED (no YA_RESUELTA)', async () => {
        const c = await ctx('rc2');
        const requestId = await leave(c, { status: 'APPROVED', decidedAt: ago(15 * MIN) });
        const p = await proposal(c, requestId, { status: 'APPLYING', applyingAt: ago(11 * MIN), firstApplyingAt: ago(20 * MIN) });
        await dotMark(c, requestId, p.id);

        await runDotMaintenance(NOW, cfg);

        expect(await row(p.id)).toMatchObject({ status: 'CONFIRMED' });
    });

    it('APPLYING de hace 11 min decidida por otro después → CANCELLED YA_RESUELTA', async () => {
        const c = await ctx('rc3');
        const requestId = await leave(c, { status: 'REJECTED', decidedAt: ago(10 * MIN) });
        const p = await proposal(c, requestId, { status: 'APPLYING', applyingAt: ago(11 * MIN), firstApplyingAt: ago(11 * MIN) });

        await runDotMaintenance(NOW, cfg);

        expect(await row(p.id)).toMatchObject({ status: 'CANCELLED', closedCode: 'YA_RESUELTA', closedMessage: CLOSED_MESSAGES.YA_RESUELTA });
    });

    it('APPLYING de hace 11 min con la solicitud PENDING y la propuesta sin vencer → PENDING_CONFIRMATION', async () => {
        const c = await ctx('rc4');
        const p = await proposal(c, await leave(c), { status: 'APPLYING', applyingAt: ago(11 * MIN), firstApplyingAt: ago(11 * MIN) });

        await runDotMaintenance(NOW, cfg);

        const after = await row(p.id);
        expect(after).toMatchObject({ status: 'PENDING_CONFIRMATION', applyingAt: null, pendingKey: `${c.s.userId}:LEAVE:${p.requestId}` });
        // Conserva el primer reclamo.
        expect(after!.firstApplyingAt).not.toBeNull();
    });

    it('APPLYING de hace 11 min con la solicitud PENDING y la propuesta vencida → EXPIRED', async () => {
        const c = await ctx('rc5');
        const p = await proposal(c, await leave(c), { status: 'APPLYING', applyingAt: ago(11 * MIN), firstApplyingAt: ago(11 * MIN), expiresAt: ago(MIN) });

        await runDotMaintenance(NOW, cfg);

        expect(await row(p.id)).toMatchObject({ status: 'EXPIRED', pendingKey: null });
    });

    it('APPLYING de hace 5 min no se toca', async () => {
        const c = await ctx('rc6');
        const requestId = await leave(c, { status: 'APPROVED', decidedAt: ago(4 * MIN) });
        const p = await proposal(c, requestId, { status: 'APPLYING', applyingAt: ago(5 * MIN), firstApplyingAt: ago(5 * MIN) });

        await runDotMaintenance(NOW, cfg);

        expect(await row(p.id)).toMatchObject({ status: 'APPLYING' });
    });

    it('una reclamación renovada después de la lectura no se libera (releaseClaim con corte de antigüedad)', async () => {
        const c = await ctx('rc7');
        const p = await proposal(c, await leave(c), { status: 'APPLYING', applyingAt: ago(MIN), firstApplyingAt: ago(20 * MIN) });
        const scope = { companyId: c.s.companyId, userId: c.s.userId };

        // Instantánea vieja: el corte (now - 10 min) es anterior al `applyingAt` nuevo.
        await releaseClaim(p.id, scope, NOW, ago(10 * MIN));
        expect(await row(p.id)).toMatchObject({ status: 'APPLYING' });

        // Con un reclamo realmente viejo sí se libera.
        const vieja = await proposal(c, await leave(c), { status: 'APPLYING', applyingAt: ago(11 * MIN), firstApplyingAt: ago(11 * MIN) });
        await releaseClaim(vieja.id, scope, NOW, ago(10 * MIN));
        expect(await row(vieja.id)).toMatchObject({ status: 'PENDING_CONFIRMATION', applyingAt: null });
    });

    it('familia revocada por VENCIDA y con pendiente → CONEXION_VENCIDA (no REVOCADA)', async () => {
        const c = await ctx('revv', { revokedAt: ago(HOUR), revokedReason: 'VENCIDA', familyExpiresAt: ago(2 * HOUR) });
        const abierta = await proposal(c, await leave(c));

        await runDotMaintenance(NOW, cfg);

        expect(await row(abierta.id)).toMatchObject({ status: 'CANCELLED', closedCode: 'CONEXION_VENCIDA' });
    });

    it('cerrada hace 31 días → borrada; hace 29 → se conserva; las abiertas nunca', async () => {
        const c = await ctx('ret');
        const vieja = await proposal(c, await leave(c), { status: 'CONFIRMED', closedAt: ago(31 * DAY) });
        const reciente = await proposal(c, await leave(c), { status: 'CANCELLED', closedAt: ago(29 * DAY) });
        const abierta = await proposal(c, await leave(c), { expiresAt: new Date(NOW.getTime() + 60 * DAY) });
        // La reconciliación no la toca: `applyingAt` es nuevo.
        const aplicando = await proposal(c, await leave(c), { status: 'APPLYING', applyingAt: ago(MIN), firstApplyingAt: ago(MIN) });

        const r = await runDotMaintenance(NOW, cfg);

        expect(r.propuestasPurgadas).toBeGreaterThanOrEqual(1);
        expect(await row(vieja.id)).toBeNull();
        expect(await row(reciente.id)).not.toBeNull();
        expect(await row(abierta.id)).not.toBeNull();
        expect(await row(aplicando.id)).not.toBeNull();
    });
});
