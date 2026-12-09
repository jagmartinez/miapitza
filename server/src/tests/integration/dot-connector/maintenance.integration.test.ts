import { afterAll, afterEach, beforeEach, describe, expect, it, jest } from '@jest/globals';
import { randomUUID } from 'node:crypto';
import prisma from '../../../utils/prisma';
import { sha256Hex } from '../../../dot-connector/crypto';
import { createCode, createPreAuth, upsertClient } from '../../../dot-connector/repo';
import { logDotAlerts, runDotMaintenance, startDotMaintenance } from '../../../dot-connector/maintenance';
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

async function grant(s: Seeded, clientId: string, over: { revokedAt?: Date; revokedReason?: 'SEGURIDAD' | 'MANUAL'; familyExpiresAt?: Date } = {}) {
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
