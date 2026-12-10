import http from 'node:http';
import { afterEach, beforeEach, describe, expect, it, jest } from '@jest/globals';
import express from 'express';
import request from 'supertest';
import { z } from 'zod';
import { InvalidTokenError } from '@modelcontextprotocol/sdk/server/auth/errors.js';
import type { AuthInfo } from '@modelcontextprotocol/sdk/server/auth/types.js';
import type { OAuthTokenVerifier } from '@modelcontextprotocol/sdk/server/auth/provider.js';
import { AuditLogService } from '../../../services/audit-log.service';
import { SettingsScopeService } from '../../../services/settings-scope.service';
import type { AuthContext } from '../../../services/auth-context.service';
import { buildMcpRouter } from '../../../dot-connector/mcp-server';
import { DECISION_TOOLS } from '../../../dot-connector/tools';
import { dotResponseLogger } from '../../../dot-connector/log';
import type { DecisionToolDef, ReadToolDef } from '../../../dot-connector/tools/registry';
import { makeTestCfg } from '../../integration/dot-connector/test-app';

const TOKEN = 'tok-AAAA-secreto-1234567890';
const ctx: AuthContext = {
    userId: 9,
    role: 'ADMIN',
    roles: ['ADMIN'],
    companyId: 3,
    timezone: 'America/Managua',
    permissions: [],
    passwordChangeRequired: false,
    companyActive: true,
    authStamp: 's',
};

function authInfo(token: string, over: Partial<AuthInfo> = {}): AuthInfo {
    return {
        token,
        clientId: 'cli-1',
        scopes: ['dot:read'],
        expiresAt: Math.floor(Date.now() / 1000) + 3600,
        resource: new URL('https://dot.test/mcp'),
        extra: { ctx, familyId: 'fam-1', clientId: 'cli-1', scopes: ['dot:read'] },
        ...over,
    };
}

const tool: ReadToolDef<any> = {
    name: 'eco',
    title: 'Eco',
    description: 'Devuelve un texto.',
    inputSchema: { fallar: z.boolean().optional() },
    gate: { tipo: 'autenticado', requiereEmpresa: false },
    async run(args, t) {
        if (args.fallar) throw new Error(`fallo con ${TOKEN}`);
        // La empresa B tarda más: así las peticiones se intercalan.
        await new Promise(r => setTimeout(r, t.ctx.companyId === 4 ? 30 : 5));
        return { resumen: 'hola', datos: { ok: true, empresa: t.ctx.companyId, usuario: t.ctx.userId } };
    },
};

const decisionStub = (name: string, readOnly: boolean): DecisionToolDef<any> => ({
    name,
    title: name,
    description: 'Prueba.',
    inputSchema: { id: z.number().int().optional() },
    gate: { tipo: 'autenticado', requiereEmpresa: false },
    readOnly,
    async run() {
        return { resumen: 'ok', datos: {} };
    },
});

const ACCEPT = 'application/json, text/event-stream';
const init = {
    jsonrpc: '2.0',
    id: 1,
    method: 'initialize',
    params: { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 't', version: '1' } },
};
const list = { jsonrpc: '2.0', id: 2, method: 'tools/list', params: {} };

function sse(text: string): any[] {
    return text
        .split('\n')
        .filter(l => l.startsWith('data: '))
        .map(l => JSON.parse(l.slice(6)));
}

describe('/mcp sin estado', () => {
    let verify: jest.Mock<(token: string) => Promise<AuthInfo>>;
    let logs: string[];
    let server: http.Server;
    let stop: () => void;

    beforeEach(() => {
        logs = [];
        jest.spyOn(console, 'log').mockImplementation((...a: unknown[]) => { logs.push(a.map(String).join(' ')); });
        jest.spyOn(AuditLogService, 'log').mockResolvedValue({} as never);
        jest.spyOn(SettingsScopeService, 'resolve').mockResolvedValue({
            currency_symbol: { key: 'currency_symbol', value: 'C$', source: 'default', companyValue: 'C$' },
        });
        verify = jest.fn(async (token: string) => {
            if (token === TOKEN) return authInfo(token);
            if (token === 'tok-B') {
                const ctxB = { ...ctx, companyId: 4, userId: 10 };
                return authInfo(token, { clientId: 'cli-B', extra: { ctx: ctxB, familyId: 'fam-B', clientId: 'cli-B', scopes: ['dot:read'] } });
            }
            if (token === 'tok-decide') {
                const scopes = ['dot:read', 'dot:hr.decide'];
                return authInfo(token, { extra: { ctx, familyId: 'fam-D', clientId: 'cli-1', scopes: ['dot:read'], familyScopes: scopes } });
            }
            if (token === 'otro-resource') return authInfo(token, { resource: new URL('https://otro.test/mcp') });
            if (token === 'sin-scope') return authInfo(token, { scopes: [] });
            throw new InvalidTokenError('Token inválido o vencido');
        });
        const verifier: OAuthTokenVerifier = { verifyAccessToken: verify };
        const mcp = buildMcpRouter({ verifier, cfg: makeTestCfg(), tools: [tool],
            decisionTools: [
                decisionStub('proponer_decision_horas_extra', false),
                decisionStub('proponer_decision_permiso', false),
                decisionStub('estado_propuesta', true),
            ],
        });
        stop = mcp.stop;
        const app = express();
        app.use(dotResponseLogger);
        app.use(mcp.router);
        server = http.createServer(app).listen(0);
    });

    afterEach(async () => {
        stop();
        await new Promise(r => server.close(r));
    });

    const post = (body: unknown, token: string | null = TOKEN) => {
        const r = request(server).post('/mcp').set('Accept', ACCEPT).set('Content-Type', 'application/json');
        if (token) r.set('Authorization', `Bearer ${token}`);
        return r.send(JSON.stringify(body));
    };

    it('sin Bearer → 401 con resource_metadata="https://dot.test/.well-known/oauth-protected-resource/mcp"', async () => {
        const r = await post(init, null);
        expect(r.status).toBe(401);
        expect(r.headers['www-authenticate']).toContain('resource_metadata="https://dot.test/.well-known/oauth-protected-resource/mcp"');
    });

    it('otro resource → 401', async () => {
        const r = await post(init, 'otro-resource');
        expect(r.status).toBe(401);
        expect(r.headers['www-authenticate']).toContain('resource_metadata=');
    });

    it('sin dot:read → 403 insufficient_scope', async () => {
        const r = await post(init, 'sin-scope');
        expect(r.status).toBe(403);
        expect(r.headers['www-authenticate']).toContain('error="insufficient_scope"');
    });

    it('sin estado: initialize y tools/list en dos POST independientes sin mcp-session-id → 200 ambos', async () => {
        const a = await post(init);
        expect(a.status).toBe(200);
        expect(a.headers['mcp-session-id']).toBeUndefined();
        const ia = sse(a.text)[0];
        expect(ia.result.serverInfo.name).toBe('miapitza');
        expect(ia.result.instructions).toMatch(/^MiaPitza es el sistema/);
        const b = await post(list);
        expect(b.status).toBe(200);
        expect(sse(b.text)[0].result.tools.map((t: { name: string }) => t.name)).toEqual(['eco']);
        const c = await post({ jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name: 'eco', arguments: {} } });
        expect(c.status).toBe(200);
        expect(sse(c.text)[0].result.structuredContent).toMatchObject({ ok: true, moneda: 'C$' });
    });

    it('dos POST independientes sin sesión con familia de decisión y los stubs → mismas tools', async () => {
        const expected = ['eco', 'proponer_decision_horas_extra', 'proponer_decision_permiso', 'estado_propuesta'];
        for (const id of [1, 2]) {
            const r = await post({ ...list, id }, 'tok-decide');
            expect(r.status).toBe(200);
            expect(sse(r.text)[0].result.tools.map((t: { name: string }) => t.name)).toEqual(expect.arrayContaining(expected));
        }
        // La familia sin decisión (token normal) no ve los stubs.
        const plain = await post(list);
        expect(sse(plain.text)[0].result.tools.map((t: { name: string }) => t.name)).toEqual(['eco']);
    });

    it('GET /mcp → 405', async () => {
        expect((await request(server).get('/mcp').set('Authorization', `Bearer ${TOKEN}`)).status).toBe(405);
        expect((await request(server).delete('/mcp').set('Authorization', `Bearer ${TOKEN}`)).status).toBe(405);
    });

    it('grant revocado entre dos peticiones → la segunda da 401', async () => {
        expect((await post(list)).status).toBe(200);
        verify.mockImplementationOnce(async () => { throw new InvalidTokenError('Token revocado'); });
        const r = await post(list);
        expect(r.status).toBe(401);
        expect(r.headers['www-authenticate']).toContain('resource_metadata=');
    });

    it('121 peticiones con el mismo token → 429', async () => {
        const ping = { jsonrpc: '2.0', id: 9, method: 'ping', params: {} };
        for (let i = 0; i < 120; i++) {
            expect((await post(ping)).status).toBe(200);
        }
        const r = await post(ping);
        expect(r.status).toBe(429);
        expect(r.body.error.code).toBe(-32000);
        // Otro token tiene su propia cuota.
        verify.mockImplementation(async t => authInfo(t));
        expect((await post(ping, 'otro-token-valido')).status).toBe(200);
    }, 30_000);

    it('dos tokens de empresas distintas en paralelo: cada uno ve solo su contexto y su audit', async () => {
        const audit = AuditLogService.log as unknown as jest.Mock;
        const call = (id: number, token: string) =>
            post({ jsonrpc: '2.0', id, method: 'tools/call', params: { name: 'eco', arguments: {} } }, token);
        const rs = await Promise.all([call(1, 'tok-B'), call(2, TOKEN), call(3, 'tok-B'), call(4, TOKEN)]);
        const empresas = rs.map(r => sse(r.text)[0].result.structuredContent);
        expect(empresas.map(e => [e.empresa, e.usuario])).toEqual([[4, 10], [3, 9], [4, 10], [3, 9]]);
        const rows = audit.mock.calls.map(c => c[0] as { companyId: number; userId: number; details: { familyId: string } });
        expect(rows).toHaveLength(4);
        for (const row of rows) {
            expect([[4, 10, 'fam-B'], [3, 9, 'fam-1']]).toContainEqual([row.companyId, row.userId, row.details.familyId]);
        }
    });

    it('JSON mal formado → 400 -32700 y cuerpo enorme → 413, sin pila', async () => {
        const bad = await request(server).post('/mcp').set('Accept', ACCEPT).set('Content-Type', 'application/json')
            .set('Authorization', `Bearer ${TOKEN}`).send('{"jsonrpc": "2.0", ');
        expect(bad.status).toBe(400);
        expect(bad.body.error.code).toBe(-32700);
        const big = await post({ jsonrpc: '2.0', id: 1, method: 'ping', params: { x: 'a'.repeat(300 * 1024) } });
        expect(big.status).toBe(413);
        expect(`${bad.text}${big.text}`).not.toMatch(/at .+\.(js|ts):\d+|SyntaxError/);
    });

    it('método desconocido → -32601 y queda en log', async () => {
        const r = await post({ jsonrpc: '2.0', id: 4, method: 'eventos/suscribir', params: {} });
        expect(sse(r.text)[0].error.code).toBe(-32601);
        expect(logs.some(l => l.includes('"event":"mcp_metodo_desconocido"') && l.includes('eventos/suscribir'))).toBe(true);
    });

    it('los logs no contienen el token', async () => {
        await post(init);
        await post(list);
        await post({ jsonrpc: '2.0', id: 5, method: 'tools/call', params: { name: 'eco', arguments: { fallar: true } } });
        await post({ jsonrpc: '2.0', id: 6, method: 'nada', params: { token: TOKEN } });
        await post(list, 'tok-invalido-xyz');
        expect(logs.length).toBeGreaterThan(0);
        expect(logs.some(l => l.includes('"event":"tool_error"'))).toBe(true);
        const all = logs.join('\n');
        expect(all).not.toContain(TOKEN);
        expect(all).not.toContain('tok-invalido-xyz');
    });
});

describe('/mcp con las tools de decisión reales', () => {
    it('familia de decisión → tools/list contiene las tres; las proponer_* con destructiveHint', async () => {
        jest.spyOn(console, 'log').mockImplementation(() => undefined);
        const decideCtx = { ...ctx };
        const verifier: OAuthTokenVerifier = {
            verifyAccessToken: async token =>
                authInfo(token, { extra: { ctx: decideCtx, familyId: 'fam-D', clientId: 'cli-1', scopes: ['dot:read'], familyScopes: ['dot:read', 'dot:hr.decide'] } }),
        };
        const mcp = buildMcpRouter({ verifier, cfg: makeTestCfg(), tools: [tool], decisionTools: DECISION_TOOLS });
        const app = express();
        app.use(mcp.router);
        const server = http.createServer(app).listen(0);
        try {
            const r = await request(server).post('/mcp').set('Accept', ACCEPT).set('Content-Type', 'application/json')
                .set('Authorization', `Bearer ${TOKEN}`).send(JSON.stringify(list));
            expect(r.status).toBe(200);
            const tools: Array<{ name: string; annotations: Record<string, unknown> }> = sse(r.text)[0].result.tools;
            expect(tools.map(t => t.name)).toEqual(
                expect.arrayContaining(['proponer_decision_horas_extra', 'proponer_decision_permiso', 'estado_propuesta']),
            );
            for (const n of ['proponer_decision_horas_extra', 'proponer_decision_permiso']) {
                expect(tools.find(t => t.name === n)!.annotations).toMatchObject({ readOnlyHint: false, destructiveHint: true });
            }
            expect(tools.find(t => t.name === 'estado_propuesta')!.annotations).toMatchObject({ readOnlyHint: true });
            expect(tools.map(t => t.name).filter(n => /confirm|aplicar|aprobar_directo/.test(n))).toEqual([]);
        } finally {
            mcp.stop();
            await new Promise(r => server.close(r));
        }
    });
});
