import { afterEach, beforeEach, describe, expect, it, jest } from '@jest/globals';
import { z } from 'zod';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import type { AuthInfo } from '@modelcontextprotocol/sdk/server/auth/types.js';
import prisma from '../../../utils/prisma';
import { invalidatePermissionCache } from '../../../middlewares/auth';
import { AuditLogService } from '../../../services/audit-log.service';
import { SettingsScopeService } from '../../../services/settings-scope.service';
import type { AuthContext } from '../../../services/auth-context.service';
import { DotToolError, registerReadTools, type ReadToolDef } from '../../../dot-connector/tools/registry';
import type { DotAuthExtra } from '../../../dot-connector/tokens';

function makeCtx(over: Partial<AuthContext> = {}): AuthContext {
    return {
        userId: 77,
        role: 'ADMIN',
        roles: ['ADMIN'],
        companyId: 5,
        timezone: 'America/Managua',
        permissions: [],
        passwordChangeRequired: false,
        companyActive: true,
        authStamp: 'x',
        ...over,
    };
}

function makeAuth(ctx: AuthContext, scopes = ['dot:read']): AuthInfo {
    const extra: DotAuthExtra = { ctx, familyId: 'fam-1', clientId: 'cli-1', scopes };
    return {
        token: 'tok-secreto',
        clientId: 'cli-1',
        scopes,
        expiresAt: Math.floor(Date.now() / 1000) + 3600,
        extra: extra as unknown as Record<string, unknown>,
    };
}

async function connect(defs: ReadToolDef<any>[], auth: AuthInfo) {
    const server = new McpServer({ name: 'miapitza', version: 't' });
    registerReadTools(server, defs, auth);
    const [clientT, serverT] = InMemoryTransport.createLinkedPair();
    const send = clientT.send.bind(clientT);
    clientT.send = (m, o) => send(m, { ...o, authInfo: auth });
    await server.connect(serverT);
    const client = new Client({ name: 'c', version: '1' });
    await client.connect(clientT);
    return { client, server };
}

function textOf(r: unknown): string {
    return ((r as { content: Array<{ text: string }> }).content[0]).text;
}

type AuditCall = { action: string; userId: number; companyId: number; entityType: string; entityId: number; details: Record<string, unknown> };

describe('registerReadTools', () => {
    let audit: jest.SpiedFunction<typeof AuditLogService.log>;
    let closers: Array<() => Promise<void>> = [];

    beforeEach(() => {
        invalidatePermissionCache();
        jest.spyOn(console, 'log').mockImplementation(() => undefined);
        audit = jest.spyOn(AuditLogService, 'log').mockResolvedValue({} as never);
        jest.spyOn(SettingsScopeService, 'resolve').mockResolvedValue({
            currency_symbol: { key: 'currency_symbol', value: '$', source: 'company', companyValue: '$' },
        });
        // Usuario sin permisos; el permiso existe en el catálogo (sin respaldo por rol).
        jest.spyOn(prisma.user, 'findUnique').mockResolvedValue({ role: { permissions: [] }, userRoles: [] } as never);
        jest.spyOn(prisma.permission, 'findUnique').mockResolvedValue({ id: 1 } as never);
    });

    afterEach(async () => {
        jest.useRealTimers();
        for (const c of closers) await c();
        closers = [];
    });

    async function setup(defs: ReadToolDef<any>[], ctx = makeCtx()) {
        const { client, server } = await connect(defs, makeAuth(ctx));
        closers.push(async () => {
            await client.close();
            await server.close();
        });
        return client;
    }

    function okTool(run: ReadToolDef<any>['run'], gate: ReadToolDef<any>['gate'] = { tipo: 'autenticado', requiereEmpresa: false }): ReadToolDef<any> {
        return {
            name: 'prueba',
            title: 'Prueba',
            description: 'Herramienta de prueba.',
            inputSchema: { n: z.number().int().optional() },
            gate,
            run,
        };
    }

    it('permiso definido y no concedido → isError, audit DENEGADO, run no llamado', async () => {
        const run = jest.fn(async () => ({ resumen: 'x', datos: {} }));
        const client = await setup([okTool(run, { tipo: 'permiso', permiso: 'surveys.view', rolesRespaldo: ['ADMIN'], requiereEmpresa: false })]);
        const r = await client.callTool({ name: 'prueba', arguments: {} });
        expect(r.isError).toBe(true);
        expect(textOf(r)).toBe('No tienes permiso para esta consulta (surveys.view)');
        expect(run).not.toHaveBeenCalled();
        expect(audit).toHaveBeenCalledTimes(1);
        expect((audit.mock.calls[0][0] as AuditCall).details.resultado).toBe('DENEGADO');
    });

    it('gate de roles y requiereEmpresa niegan sin llamar a run', async () => {
        const run = jest.fn(async () => ({ resumen: 'x', datos: {} }));
        const cajero = makeCtx({ role: 'CAJERO', roles: ['CAJERO'] });
        let client = await setup([okTool(run, { tipo: 'roles', roles: ['SUPERADMIN', 'ADMIN'] })], cajero);
        let r = await client.callTool({ name: 'prueba', arguments: {} });
        expect(textOf(r)).toBe('No tienes permiso para esta consulta (SUPERADMIN, ADMIN)');
        client = await setup([okTool(run, { tipo: 'autenticado', requiereEmpresa: true })], cajero);
        r = await client.callTool({ name: 'prueba', arguments: {} });
        expect(r.isError).toBe(true);
        expect(run).not.toHaveBeenCalled();
    });

    it('audit DOT_TOOL_READ con userId del contexto', async () => {
        const client = await setup([okTool(async () => ({ resumen: 'listo', datos: { a: 1 } }))]);
        await client.callTool({ name: 'prueba', arguments: { n: 3 } });
        expect(audit).toHaveBeenCalledTimes(1);
        const e = audit.mock.calls[0][0] as AuditCall;
        expect(e).toMatchObject({ action: 'DOT_TOOL_READ', userId: 77, companyId: 5, entityType: 'DotConnector', entityId: 5 });
        expect(e.details).toEqual({ via: 'dot', tool: 'prueba', args: { n: 3 }, clientId: 'cli-1', familyId: 'fam-1', resultado: 'OK' });
    });

    it('DotToolError → su mensaje', async () => {
        const client = await setup([okTool(async () => { throw new DotToolError('Sucursal no encontrada'); })]);
        const r = await client.callTool({ name: 'prueba', arguments: {} });
        expect(r.isError).toBe(true);
        expect(textOf(r)).toBe('Sucursal no encontrada');
        expect((audit.mock.calls[0][0] as AuditCall).details.resultado).toBe('ERROR');
    });

    it("Error genérico → 'Error interno; intenta de nuevo'", async () => {
        const client = await setup([okTool(async () => { throw new Error('SELECT secreto FROM tabla at x.ts:12'); })]);
        const r = await client.callTool({ name: 'prueba', arguments: {} });
        expect(r.isError).toBe(true);
        expect(textOf(r)).toBe('Error interno; intenta de nuevo');
        expect(JSON.stringify(r)).not.toMatch(/secreto|x\.ts/);
    });

    it('run de 9 s (timers falsos) → isError de tiempo y audit TIEMPO', async () => {
        jest.useFakeTimers({ doNotFake: ['nextTick', 'setImmediate', 'queueMicrotask'] });
        const client = await setup([okTool(() => new Promise(resolve => setTimeout(() => resolve({ resumen: 'tarde', datos: {} }), 9000)))]);
        const pending = client.callTool({ name: 'prueba', arguments: {} });
        await jest.advanceTimersByTimeAsync(8000);
        const r = await pending;
        expect(r.isError).toBe(true);
        expect(textOf(r)).toBe('La consulta tardó demasiado; prueba con un periodo o una sucursal más acotados');
        expect((audit.mock.calls[0][0] as AuditCall).details.resultado).toBe('TIEMPO');
        // El run tardío no deja un segundo audit.
        await jest.advanceTimersByTimeAsync(2000);
        expect(audit).toHaveBeenCalledTimes(1);
    });

    it('structuredContent con datosA HH:MM y moneda', async () => {
        const client = await setup([okTool(async (_a, t) => ({ resumen: `moneda ${t.moneda}`, datos: { total: 10 } }))]);
        const r = await client.callTool({ name: 'prueba', arguments: {} });
        expect(r.isError).toBeFalsy();
        expect(textOf(r)).toBe('moneda $');
        const sc = r.structuredContent as Record<string, unknown>;
        expect(sc.total).toBe(10);
        expect(sc.moneda).toBe('$');
        expect(sc.datosA).toMatch(/^\d{2}:\d{2}$/);
        const tools = await client.listTools();
        expect(tools.tools[0].annotations).toMatchObject({ readOnlyHint: true, openWorldHint: false });
    });

    it('sin dot:read no registra tools y tools/list da lista vacía', async () => {
        const server = new McpServer({ name: 'miapitza', version: 't' });
        registerReadTools(server, [okTool(async () => ({ resumen: 'x', datos: {} }))], makeAuth(makeCtx(), ['otro']));
        const [clientT, serverT] = InMemoryTransport.createLinkedPair();
        await server.connect(serverT);
        const client = new Client({ name: 'c', version: '1' });
        await client.connect(clientT);
        closers.push(async () => { await client.close(); await server.close(); });
        expect((await client.listTools()).tools).toEqual([]);
    });
});
