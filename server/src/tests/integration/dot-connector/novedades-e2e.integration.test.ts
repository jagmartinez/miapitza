import { afterAll, beforeAll, beforeEach, describe, expect, it, jest } from '@jest/globals';
import bcrypt from 'bcryptjs';
import type { Express } from 'express';
import prisma from '../../../utils/prisma';
import { invalidatePermissionCache } from '../../../middlewares/auth';
import { SettingService } from '../../../services/setting.service';
import { OvertimeService } from '../../../services/hr-workforce.service';
import { CashArqueoService } from '../../../services/cash-arqueo.service';
import { createPreAuth } from '../../../dot-connector/repo';
import { esperarNovedadesPendientes } from '../../../dot-connector/novedades/ganchos';
import { correrDetectores } from '../../../dot-connector/novedades/detectores';
import type { DotConnectorHandle } from '../../../dot-connector';
import { BASE, REDIRECT, codeBody, codeFrom, openAuthorize, registerClient, submitConsent, tokenReq, webLogin } from './helpers';
import { McpHttpClient } from './mcp-client';

/**
 * Novedades de extremo a extremo sobre la app real (`app.ts`) y la BD de integración:
 * ganchos de RH y caja, detector de stock, tools `novedades` y `confirmar_novedades`,
 * repetición hasta confirmar y confirmaciones por usuario tras revocar y reconectar.
 */

jest.setTimeout(120_000);
const RUN = `${Date.now()}_${process.pid}`;
const PW = 'Clave-Correcta-123!';
const TZ = 'America/Managua';
const WEB = 'https://web.test';

const ENV: Record<string, string> = {
    DOT_CONNECTOR_ENABLED: 'true',
    PUBLIC_BASE_URL: BASE,
    CLIENT_URL: WEB,
    DOT_REDIRECT_URI_ALLOWLIST: REDIRECT,
    DOT_CONNECTOR_ENC_KEY: Buffer.alloc(32, 12).toString('base64'),
    DOT_CIMD_HOST_ALLOWLIST: '',
    PLATFORM_TENANCY_MODE: 'multi',
    PLATFORM_ADMIN_COMPANY_ID: '',
};
const savedEnv: Record<string, string | undefined> = {};

let app: Express;
let handle: DotConnectorHandle | null = null;
let companyId = 0;
let userId = 0;
let username = '';
let branchId = 0;
let registerId = 0;
let warehouseId = 0;
let productId = 0;
let roleIds: number[] = [];

async function seed() {
    const company = await prisma.company.create({ data: { name: `DOT_E2E_NOV_${RUN}`, active: true } });
    companyId = company.id;
    await prisma.setting.create({ data: { companyId, name: `${companyId}_timezone`, value: TZ } });
    SettingService.clearTimezoneCache(companyId);
    const perms = ['hr.workforce.read'];
    for (const name of perms) await prisma.permission.upsert({ where: { name }, update: {}, create: { name, description: name } });
    const role = await prisma.role.create({ data: { name: 'ADMIN', companyId, permissions: { connect: perms.map((name) => ({ name })) } } });
    roleIds = [role.id];
    const branch = await prisma.branch.create({ data: { companyId, name: `Suc ${RUN}`, code: `N${process.pid}` } });
    branchId = branch.id;
    const user = await prisma.user.create({
        data: {
            name: `Dot nov ${RUN}`, email: `dot_nov_${RUN}@example.test`, username: `dot_nov_${RUN}`, password: await bcrypt.hash(PW, 4),
            roleId: role.id, companyId, branchId, status: 'ACTIVE', mustChangePassword: false, passwordChangedAt: new Date(), accountType: 'INTERNAL',
        },
    });
    userId = user.id;
    username = user.username;
    await prisma.employee.create({ data: { companyId, userId, employeeCode: `E${RUN}`, legalName: `Emp ${RUN}`, hireDate: new Date('2020-01-01') } });
    registerId = (await prisma.cashRegister.create({ data: { companyId, branchId, name: `Caja ${RUN}` } })).id;
    warehouseId = (await prisma.warehouse.create({ data: { companyId, name: `Bodega ${RUN}`, code: `W${process.pid}` } })).id;
    productId = (await prisma.product.create({ data: { companyId, name: `Prod ${RUN}`, sku: `NOV-${RUN}`, unit: 'unit', minStock: 10 } })).id;
    await prisma.stock.create({ data: { companyId, warehouseId, productId, quantity: 2 } });
}

async function cleanup() {
    const where = { companyId };
    await prisma.dotNovedadEntrega.deleteMany({ where: { novedad: { companyId } } }).catch(() => undefined);
    await prisma.dotNovedad.deleteMany({ where });
    await prisma.dotDetectorEstado.deleteMany({ where });
    await prisma.oAuthToken.deleteMany({ where });
    await prisma.oAuthAuthorizationCode.deleteMany({ where });
    await prisma.oAuthGrant.deleteMany({ where });
    await prisma.oAuthPreAuthorization.deleteMany({ where });
    await prisma.stock.deleteMany({ where });
    await prisma.product.deleteMany({ where });
    await prisma.warehouse.deleteMany({ where });
    await prisma.cashCount.deleteMany({ where: { shift: { companyId } } });
    await prisma.cashShift.deleteMany({ where });
    await prisma.cashRegister.deleteMany({ where });
    await prisma.overtimeRequest.deleteMany({ where });
    await prisma.attendanceDailySummary.deleteMany({ where });
    await prisma.workforceIdempotencyRecord.deleteMany({ where });
    await prisma.userSession.deleteMany({ where: { userId } });
    await prisma.loginAttempt.deleteMany({ where: { userId } });
    await prisma.auditLog.deleteMany({ where: { OR: [{ companyId }, { userId }] } });
    await prisma.employee.deleteMany({ where });
    await prisma.setting.deleteMany({ where });
    await prisma.user.deleteMany({ where });
    await prisma.role.deleteMany({ where: { id: { in: roleIds } } });
    await prisma.branch.deleteMany({ where });
    await prisma.company.deleteMany({ where: { id: companyId } });
}

beforeAll(async () => {
    for (const [k, v] of Object.entries(ENV)) {
        savedEnv[k] = process.env[k];
        process.env[k] = v;
    }
    // `app.ts` lee DOT_CONNECTOR_ENABLED al cargarse: se pide después de fijar el entorno.
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const mod = require('../../../app') as typeof import('../../../app');
    app = mod.default;
    handle = mod.dotConnector;
    expect(handle).not.toBeNull();
    await seed();
});

beforeEach(() => {
    jest.spyOn(console, 'log').mockImplementation(() => undefined);
    jest.spyOn(console, 'warn').mockImplementation(() => undefined);
    invalidatePermissionCache();
});

afterAll(async () => {
    handle?.stop();
    await esperarNovedadesPendientes();
    await cleanup();
    for (const [k, v] of Object.entries(savedEnv)) {
        if (v === undefined) delete process.env[k];
        else process.env[k] = v;
    }
    await prisma.$disconnect();
});

describe('novedades de extremo a extremo', () => {
    let clientId = '';
    const mcp = () => new McpHttpClient(app);

    async function conectar(): Promise<McpHttpClient> {
        await createPreAuth({ userId, companyId }, new Date(Date.now() - 1000));
        const a = await openAuthorize(app, clientId);
        const consent = await submitConsent(app, a.form, { usuario: username, password: PW, codigo: '' });
        expect(consent.status).toBe(302);
        const tok = await tokenReq(app, codeBody(clientId, codeFrom(consent).code, a.verifier));
        expect(tok.status).toBe(200);
        const c = mcp();
        c.useToken(tok.body.access_token);
        return c;
    }
    const llamar = async (c: McpHttpClient, name: string, args: Record<string, unknown> = {}) => {
        const r = await c.callTool(name, args);
        expect(r.response.result.isError).toBeFalsy();
        return r.response.result.structuredContent as any;
    };
    const idsDe = (r: any): number[] => [...r.novedades.map((n: any) => n.id), ...r.agrupadas.flatMap((g: any) => g.ids)].sort((a, b) => a - b);

    it('del evento al aviso, la repetición hasta confirmar y la confirmación por usuario', async () => {
        const reg = await registerClient(app);
        expect(reg.status).toBe(201);
        clientId = reg.body.client_id as string;
        await prisma.oAuthClient.findUniqueOrThrow({ where: { clientId } });

        // 1. Conectar.
        let c = await conectar();
        const names = ((await c.listTools()).response.result.tools as Array<{ name: string }>).map((t) => t.name);
        expect(names).toEqual(expect.arrayContaining(['novedades', 'confirmar_novedades']));

        // 2. Horas extra, cierre de caja forzado y stock bajo mínimo.
        const date = new Date(Date.UTC(2026, 0, 5));
        const summary = await prisma.attendanceDailySummary.create({
            data: { companyId, userId, branchId, scopeKey: `s${RUN}`, date, timezone: TZ, candidateOvertimeMinutes: 120 },
        });
        const ot = await OvertimeService.create(companyId, userId, {
            dailySummaryId: summary.id, date: date.toISOString().slice(0, 10), requestedMinutes: 30, reason: 'Cierre tarde',
        }, `ot-${RUN}`);
        const turno = (await prisma.cashShift.create({ data: { companyId, cashRegisterId: registerId, userId, startAmount: 1000 } })).id;
        const cierre = await CashArqueoService.closeShiftWithArqueo(
            turno, companyId, 900, ['ADMIN'], userId, 'Faltante justificado',
            { bills: [{ denomination: 100, count: 9 }], coins: [] }, { forceClose: true },
        );
        expect(cierre.forceClosed).toBe(true);
        const detectado = await correrDetectores();
        expect(detectado.stock).toBeGreaterThanOrEqual(1);
        await esperarNovedadesPendientes();

        // 3. Tres avisos (RH con enlace, caja y stock) y estado actual en la primera lectura.
        const r1 = await llamar(c, 'novedades');
        expect(r1.novedades).toHaveLength(3);
        expect(r1.agrupadas).toEqual([]);
        const porTipo = new Map<string, any>(r1.novedades.map((n: any) => [n.tipo, n]));
        expect([...porTipo.keys()].sort()).toEqual(['caja_descuadrada', 'solicitud_rh_nueva', 'stock_critico']);
        expect(porTipo.get('solicitud_rh_nueva').enlace).toMatch(/^https:\/\/web\.test\/.+/);
        expect(porTipo.get('solicitud_rh_nueva').id).toBeDefined();
        expect(ot.id).toBeGreaterThan(0);
        expect(r1.estadoActual).toBeDefined();

        // 4. Sin confirmar, repite los mismos tres y ya sin estado actual.
        const r2 = await llamar(c, 'novedades');
        expect(idsDe(r2)).toEqual(idsDe(r1));
        expect(r2.estadoActual).toBeUndefined();

        // 5. Confirmar con esos ids → la siguiente da "Sin novedades.".
        const ok = await llamar(c, 'confirmar_novedades', { ids: idsDe(r1) });
        expect(ok.confirmadas).toBe(3);
        const r3 = await c.callTool('novedades');
        expect(r3.response.result.structuredContent.novedades).toEqual([]);
        expect(JSON.stringify(r3.response.result.content)).toContain('Sin novedades.');

        // 6. Revocar y reconectar al mismo usuario: las confirmaciones son por usuario, sigue sin novedades.
        const session = await webLogin(app, username, PW);
        const rev = await session.agent.post('/api/dot-connector/revoke').set('X-CSRF-Token', session.csrf).send({});
        expect(rev.status).toBe(200);
        expect((await c.listTools()).status).toBe(401);
        c = await conectar();
        const r4 = await c.callTool('novedades');
        expect(r4.response.result.isError).toBeFalsy();
        expect(JSON.stringify(r4.response.result.content)).toContain('Sin novedades.');
        expect(r4.response.result.structuredContent.novedades).toEqual([]);
    });
});
