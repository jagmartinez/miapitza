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
import {
    DotToolError,
    registerDecisionTools,
    registerReadTools,
    willRegisterDecisionTools,
    type DecisionDeps,
    type DecisionToolDef,
    type ReadToolDef,
    type ToolCtx,
} from '../../../dot-connector/tools/registry';
import { resolveBranchIds } from '../../../dot-connector/tools/scope';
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
    const extra: DotAuthExtra = { ctx, familyId: 'fam-1', clientId: 'cli-1', scopes, familyScopes: scopes };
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

    it('tope de 2 consultas en curso por familia: la tercera recibe el aviso; al terminar se libera', async () => {
        const gates: Array<() => void> = [];
        const run = jest.fn(() => new Promise<{ resumen: string; datos: Record<string, unknown> }>(resolve => {
            gates.push(() => resolve({ resumen: 'listo', datos: {} }));
        }));
        const client = await setup([okTool(run)]);
        const first = client.callTool({ name: 'prueba', arguments: {} });
        const second = client.callTool({ name: 'prueba', arguments: {} });
        await new Promise(resolve => setTimeout(resolve, 20));
        expect(run).toHaveBeenCalledTimes(2);

        const third = await client.callTool({ name: 'prueba', arguments: {} });
        expect(third.isError).toBe(true);
        expect(textOf(third)).toBe('Hay otra consulta en curso, intenta en unos segundos');
        expect(run).toHaveBeenCalledTimes(2);

        // Otra familia no comparte el tope.
        const other = await connect([okTool(async () => ({ resumen: 'otra', datos: {} }))], {
            ...makeAuth(makeCtx()),
            extra: { ctx: makeCtx(), familyId: 'fam-2', clientId: 'cli-1', scopes: ['dot:read'] },
        });
        closers.push(async () => { await other.client.close(); await other.server.close(); });
        expect((await other.client.callTool({ name: 'prueba', arguments: {} })).isError).toBeFalsy();

        for (const open of gates) open();
        expect((await first).isError).toBeFalsy();
        expect((await second).isError).toBeFalsy();
        await new Promise(resolve => setTimeout(resolve, 0));
        const fourth = client.callTool({ name: 'prueba', arguments: {} });
        await new Promise(resolve => setTimeout(resolve, 20));
        gates[gates.length - 1]();
        expect((await fourth).isError).toBeFalsy();
    });

    it('tras agotar el tiempo, el cupo sigue ocupado hasta que la consulta termina de verdad', async () => {
        jest.useFakeTimers({ doNotFake: ['nextTick', 'setImmediate', 'queueMicrotask'] });
        const finishers: Array<() => void> = [];
        const slow = okTool(() => new Promise(resolve => { finishers.push(() => resolve({ resumen: 'tarde', datos: {} })); }));
        const client = await setup([slow]);
        const a = client.callTool({ name: 'prueba', arguments: {} });
        const b = client.callTool({ name: 'prueba', arguments: {} });
        await jest.advanceTimersByTimeAsync(8000);
        expect((await a).isError).toBe(true);
        expect((await b).isError).toBe(true);
        // Las dos consultas siguen corriendo en la BD: una tercera no entra.
        const c = await client.callTool({ name: 'prueba', arguments: {} });
        expect(textOf(c)).toBe('Hay otra consulta en curso, intenta en unos segundos');
        expect(finishers).toHaveLength(2);
        for (const f of finishers) f();
        await jest.advanceTimersByTimeAsync(0);
        // Terminadas las dos, el cupo vuelve.
        const d = client.callTool({ name: 'prueba', arguments: {} });
        await jest.advanceTimersByTimeAsync(0);
        expect(finishers).toHaveLength(3);
        finishers[2]();
        expect((await d).isError).toBeFalsy();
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

    it('si el AuditLog falla, la tool igual responde y queda en log sin la pila', async () => {
        audit.mockRejectedValue(new Error('db caída en x.ts:9'));
        const client = await setup([okTool(async () => ({ resumen: 'listo', datos: { a: 1 } }))]);
        const r = await client.callTool({ name: 'prueba', arguments: {} });
        expect(r.isError).toBeFalsy();
        expect((r.structuredContent as Record<string, unknown>).a).toBe(1);
        const logged = (console.log as jest.Mock).mock.calls.map(c => String(c[0])).join('\n');
        expect(logged).toContain('"event":"audit_error"');
        expect(logged).not.toContain('x.ts:9');
    });

    it('args de más de 1 KiB se auditan recortados y redactados', async () => {
        const client = await setup([{ ...okTool(async () => ({ resumen: 'x', datos: {} })), inputSchema: { textos: z.array(z.string()), token: z.string() } }]);
        // redact acota cada texto a 512; cuatro textos de 400 pasan de 1 KiB.
        await client.callTool({ name: 'prueba', arguments: { textos: Array(4).fill('z'.repeat(400)), token: 'secreto-xyz' } });
        const args = (audit.mock.calls[0][0] as AuditCall).details.args as { recortado: boolean; json: string };
        expect(args.recortado).toBe(true);
        expect(Buffer.byteLength(args.json)).toBeLessThanOrEqual(1024);
        expect(JSON.stringify(audit.mock.calls)).not.toContain('secreto-xyz');
    });
});

describe('registerDecisionTools', () => {
    let audit: jest.SpiedFunction<typeof AuditLogService.log>;
    let closers: Array<() => Promise<void>> = [];
    const deps: DecisionDeps = { cfg: {} as never, now: () => new Date('2026-12-10T12:00:00Z') };
    const DECIDE = ['dot:read', 'dot:hr.decide'];

    beforeEach(() => {
        invalidatePermissionCache();
        jest.spyOn(console, 'log').mockImplementation(() => undefined);
        audit = jest.spyOn(AuditLogService, 'log').mockResolvedValue({} as never);
        jest.spyOn(SettingsScopeService, 'resolve').mockResolvedValue({
            currency_symbol: { key: 'currency_symbol', value: '$', source: 'company', companyValue: '$' },
        });
        jest.spyOn(prisma.user, 'findFirst').mockResolvedValue({ twoFactorEnabled: true } as never);
    });

    afterEach(async () => {
        jest.useRealTimers();
        for (const c of closers) await c();
        closers = [];
    });

    function stub(name: string, readOnly: boolean, run: DecisionToolDef<any>['run'] = async () => ({ resumen: 'listo', datos: { ok: true } })): DecisionToolDef<any> {
        return {
            name,
            title: name,
            description: 'Prueba.',
            inputSchema: { id: z.number().int().optional() },
            gate: { tipo: 'autenticado', requiereEmpresa: false },
            readOnly,
            run,
        };
    }

    function stubs(run?: DecisionToolDef<any>['run']): DecisionToolDef<any>[] {
        return [
            stub('proponer_decision_horas_extra', false, run),
            stub('proponer_decision_permiso', false, run),
            stub('estado_propuesta', true, run),
        ];
    }

    function authWith(familyScopes: string[], tokenScopes = ['dot:read']): AuthInfo {
        const ctx = makeCtx();
        const extra: DotAuthExtra = { ctx, familyId: 'fam-d', clientId: 'cli-1', scopes: tokenScopes, familyScopes };
        return { token: 't', clientId: 'cli-1', scopes: tokenScopes, expiresAt: Math.floor(Date.now() / 1000) + 3600, extra: extra as unknown as Record<string, unknown> };
    }

    async function setup(defs: DecisionToolDef<any>[], registerAuth: AuthInfo, callAuth: AuthInfo = registerAuth) {
        const server = new McpServer({ name: 'miapitza', version: 't' });
        registerReadTools(server, [], registerAuth, !willRegisterDecisionTools(defs, registerAuth));
        registerDecisionTools(server, defs, registerAuth, deps);
        const [clientT, serverT] = InMemoryTransport.createLinkedPair();
        const send = clientT.send.bind(clientT);
        clientT.send = (m, o) => send(m, { ...o, authInfo: callAuth });
        await server.connect(serverT);
        const client = new Client({ name: 'c', version: '1' });
        await client.connect(clientT);
        closers.push(async () => { await client.close(); await server.close(); });
        return client;
    }

    it('familia sin decisión → tools/list no contiene los stubs', async () => {
        const client = await setup(stubs(), authWith(['dot:read']));
        const names = (await client.listTools()).tools.map(t => t.name);
        expect(names).not.toContain('proponer_decision_horas_extra');
        expect(names).not.toContain('estado_propuesta');
    });

    it("familia con decisión y token con scope 'dot:read' → lista los 3 stubs con sus anotaciones", async () => {
        const client = await setup(stubs(), authWith(DECIDE, ['dot:read']));
        const tools = (await client.listTools()).tools;
        expect(tools.map(t => t.name)).toEqual(expect.arrayContaining(['proponer_decision_horas_extra', 'proponer_decision_permiso', 'estado_propuesta']));
        for (const n of ['proponer_decision_horas_extra', 'proponer_decision_permiso']) {
            expect(tools.find(t => t.name === n)!.annotations).toMatchObject({ readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: false });
        }
        expect(tools.find(t => t.name === 'estado_propuesta')!.annotations).toMatchObject({ readOnlyHint: true, openWorldHint: false });
    });

    it('llamada con extra sin autoridad de decisión → isError con verificación en dos pasos, run no llamado, DENEGADO', async () => {
        const run = jest.fn(async () => ({ resumen: 'x', datos: {} }));
        const client = await setup(stubs(run), authWith(DECIDE), authWith(['dot:read']));
        const r = await client.callTool({ name: 'proponer_decision_permiso', arguments: {} });
        expect(r.isError).toBe(true);
        expect(textOf(r)).toContain('verificación en dos pasos');
        expect(run).not.toHaveBeenCalled();
        expect((audit.mock.calls[0][0] as AuditCall).details.resultado).toBe('DENEGADO');
    });

    it('el usuario desactivó el 2FA después de consentir → mismo rechazo en vivo', async () => {
        jest.spyOn(prisma.user, 'findFirst').mockResolvedValue({ twoFactorEnabled: false } as never);
        const run = jest.fn(async () => ({ resumen: 'x', datos: {} }));
        const client = await setup(stubs(run), authWith(DECIDE));
        for (const name of ['proponer_decision_horas_extra', 'estado_propuesta']) {
            const r = await client.callTool({ name, arguments: {} });
            expect(r.isError).toBe(true);
            expect(textOf(r)).toContain('verificación en dos pasos');
        }
        expect(run).not.toHaveBeenCalled();
        expect(prisma.user.findFirst).toHaveBeenCalledWith(expect.objectContaining({ where: { id: 77, companyId: 5 } }));
    });

    it('usuario sin hr.workforce.approve (gate de permiso) → DENEGADO en vivo aunque la familia decida', async () => {
        jest.spyOn(prisma.user, 'findUnique').mockResolvedValue({ role: { permissions: [] }, userRoles: [] } as never);
        jest.spyOn(prisma.permission, 'findUnique').mockResolvedValue({ id: 1 } as never);
        const run = jest.fn(async () => ({ resumen: 'x', datos: {} }));
        const defs = [{ ...stub('proponer_decision_permiso', false, run), gate: { tipo: 'permiso' as const, permiso: 'hr.workforce.approve', rolesRespaldo: ['SUPERADMIN'], requiereEmpresa: true } }];
        const client = await setup(defs, authWith(DECIDE));
        const r = await client.callTool({ name: 'proponer_decision_permiso', arguments: {} });
        expect(textOf(r)).toBe('No tienes permiso para esta consulta (hr.workforce.approve)');
        expect(run).not.toHaveBeenCalled();
    });

    it('readOnly:false audita DOT_TOOL_CALL y readOnly:true DOT_TOOL_READ; run recibe las deps', async () => {
        const run = jest.fn(async (..._a: unknown[]) => ({ resumen: 'listo', datos: {} }));
        const client = await setup(stubs(run as never), authWith(DECIDE));
        await client.callTool({ name: 'proponer_decision_horas_extra', arguments: {} });
        await client.callTool({ name: 'estado_propuesta', arguments: {} });
        expect(audit.mock.calls.map(c => (c[0] as AuditCall).action)).toEqual(['DOT_TOOL_CALL', 'DOT_TOOL_READ']);
        expect(run.mock.calls[0][2]).toBe(deps);
    });

    it('tiempo agotado en una tool de decisión → aviso propio (repite la llamada o consulta estado_propuesta), no el de lectura', async () => {
        jest.useFakeTimers({ doNotFake: ['nextTick', 'setImmediate', 'queueMicrotask'] });
        const slow = (async () => new Promise(resolve => setTimeout(() => resolve({ resumen: 'tarde', datos: {} }), 9000))) as DecisionToolDef<any>['run'];
        const client = await setup(stubs(slow), authWith(DECIDE));
        const pending = client.callTool({ name: 'proponer_decision_permiso', arguments: {} });
        await jest.advanceTimersByTimeAsync(8000);
        const r = await pending;
        expect(r.isError).toBe(true);
        expect(textOf(r)).toBe('La operación tardó demasiado; repite la misma llamada o consulta estado_propuesta');
        expect(textOf(r)).not.toMatch(/periodo|sucursal/);
        await jest.advanceTimersByTimeAsync(2000);
    });

    it('tercera llamada concurrente de la familia (lectura o decisión) → MSG_OCUPADO', async () => {
        const gates: Array<() => void> = [];
        const run = jest.fn(() => new Promise<{ resumen: string; datos: Record<string, unknown> }>(resolve => {
            gates.push(() => resolve({ resumen: 'listo', datos: {} }));
        }));
        const read = { ...okRead(), name: 'lectura' } as ReadToolDef<any>;
        const auth = authWith(DECIDE);
        const server = new McpServer({ name: 'miapitza', version: 't' });
        registerReadTools(server, [{ ...read, run: run as never }], auth);
        registerDecisionTools(server, [stub('proponer_decision_permiso', false, run as never)], auth, deps);
        const [clientT, serverT] = InMemoryTransport.createLinkedPair();
        const send = clientT.send.bind(clientT);
        clientT.send = (m, o) => send(m, { ...o, authInfo: auth });
        await server.connect(serverT);
        const client = new Client({ name: 'c', version: '1' });
        await client.connect(clientT);
        closers.push(async () => { await client.close(); await server.close(); });

        const a = client.callTool({ name: 'lectura', arguments: {} });
        const b = client.callTool({ name: 'proponer_decision_permiso', arguments: {} });
        await new Promise(resolve => setTimeout(resolve, 30));
        expect(run).toHaveBeenCalledTimes(2);
        const c = await client.callTool({ name: 'proponer_decision_permiso', arguments: {} });
        expect(c.isError).toBe(true);
        expect(textOf(c)).toBe('Hay otra consulta en curso, intenta en unos segundos');
        const d = await client.callTool({ name: 'lectura', arguments: {} });
        expect(textOf(d)).toBe('Hay otra consulta en curso, intenta en unos segundos');
        for (const open of gates) open();
        await a;
        await b;
    });

    function okRead(): ReadToolDef<any> {
        return {
            name: 'lectura',
            title: 'Lectura',
            description: 'Prueba.',
            inputSchema: {},
            gate: { tipo: 'autenticado', requiereEmpresa: false },
            run: async () => ({ resumen: 'x', datos: {} }),
        };
    }
});

describe('resolveBranchIds', () => {
    const t: ToolCtx = { ctx: makeCtx({ companyId: 5 }), familyId: 'f', clientId: 'c', tz: 'America/Managua', moneda: 'C$', datosA: '10:00' };

    it('sin ids → [] sin consultar', async () => {
        const find = jest.spyOn(prisma.branch, 'findFirst');
        expect(await resolveBranchIds(t)).toEqual([]);
        expect(await resolveBranchIds(t, [])).toEqual([]);
        expect(find).not.toHaveBeenCalled();
    });

    it('busca cada sucursal con companyId del token y deduplica', async () => {
        const find = jest.spyOn(prisma.branch, 'findFirst').mockResolvedValue({ id: 1 } as never);
        expect(await resolveBranchIds(t, [1, 2, 1])).toEqual([1, 2]);
        expect(find).toHaveBeenCalledTimes(2);
        expect(find.mock.calls[0][0]).toMatchObject({ where: { id: 1, companyId: 5 } });
        expect(find.mock.calls[1][0]).toMatchObject({ where: { id: 2, companyId: 5 } });
    });

    it("sucursal de otra empresa o id inválido → DotToolError('Sucursal no encontrada')", async () => {
        jest.spyOn(prisma.branch, 'findFirst').mockResolvedValue(null as never);
        await expect(resolveBranchIds(t, [99])).rejects.toThrow(new DotToolError('Sucursal no encontrada'));
        await expect(resolveBranchIds(t, [-1])).rejects.toBeInstanceOf(DotToolError);
        await expect(resolveBranchIds(t, [1.5])).rejects.toBeInstanceOf(DotToolError);
    });
});
