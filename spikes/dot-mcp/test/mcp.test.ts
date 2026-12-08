import type { AddressInfo } from 'node:net';
import type { Server } from 'node:http';
import request from 'supertest';
import { LATEST_PROTOCOL_VERSION } from '@modelcontextprotocol/sdk/types.js';
import { SpikeStore } from '../src/store';
import { createApp } from '../src/app';
import { ELICIT_TIMEOUT_MS } from '../src/mcp';
import { authorizeViaHttp, codeBody, registerClient, tokenReq, tmpFile, BASE, PASSWORD } from './helpers';

let logSpy: jest.SpyInstance;
let http: Server | undefined;
let app: ReturnType<typeof createApp>;
let url: string;

const logged = () => logSpy.mock.calls.map(c => { try { return JSON.parse(c[0]); } catch { return {}; } });

beforeEach(async () => {
  logSpy = jest.spyOn(console, 'log').mockImplementation(() => {});
  app = createApp({ store: new SpikeStore(tmpFile()), password: PASSWORD, baseUrl: BASE, tz: 'America/Managua', elicitTimeoutMs: 300 });
  http = app.listen(0);
  await new Promise<void>(r => http!.once('listening', () => r()));
  url = `http://127.0.0.1:${(http!.address() as AddressInfo).port}/mcp`;
});

afterEach(async () => {
  app.locals.mcp.stop();
  http?.closeAllConnections();
  await new Promise<void>(r => http!.close(() => r()));
  jest.restoreAllMocks();
});

async function token(decide: boolean, clientId?: string): Promise<string> {
  const a = await authorizeViaHttp(app, PASSWORD, clientId, { decide });
  const r = await tokenReq(app, codeBody(a));
  expect(r.status).toBe(200);
  return r.body.access_token;
}

/** Lector SSE incremental: permite leer mensajes mientras el stream sigue abierto. */
class Sse {
  private buf = '';
  private queue: any[] = [];
  private done = false;
  private reader: ReadableStreamDefaultReader<Uint8Array>;
  private dec = new TextDecoder();
  constructor(res: Response) { this.reader = res.body!.getReader(); }
  async next(): Promise<any> {
    while (!this.queue.length) {
      if (this.done) throw new Error('stream cerrado sin más mensajes');
      const { value, done } = await this.reader.read();
      if (done) { this.done = true; continue; }
      this.buf += this.dec.decode(value, { stream: true });
      let i: number;
      while ((i = this.buf.indexOf('\n\n')) >= 0) {
        const ev = this.buf.slice(0, i);
        this.buf = this.buf.slice(i + 2);
        const data = ev.split('\n').filter(l => l.startsWith('data:')).map(l => l.slice(5).trimStart()).join('\n');
        if (data) this.queue.push(JSON.parse(data));
      }
    }
    return this.queue.shift();
  }
  /** Siguiente mensaje que sea respuesta (tiene result o error), no petición del servidor. */
  async nextResponse(): Promise<any> {
    for (;;) { const m = await this.next(); if (!('method' in m)) return m; }
  }
  cancel() { return this.reader.cancel().catch(() => {}); }
}

class Client {
  sessionId?: string;
  private nextId = 1;
  constructor(private tok: string) {}
  headers(): Record<string, string> {
    const h: Record<string, string> = {
      authorization: `Bearer ${this.tok}`,
      accept: 'application/json, text/event-stream',
      'content-type': 'application/json',
      'mcp-protocol-version': LATEST_PROTOCOL_VERSION,
    };
    if (this.sessionId) h['mcp-session-id'] = this.sessionId;
    return h;
  }
  useToken(t: string) { this.tok = t; }
  post(body: unknown) { return fetch(url, { method: 'POST', headers: this.headers(), body: JSON.stringify(body) }); }
  async rpc(method: string, params: unknown = {}): Promise<{ res: Response; sse: Sse }> {
    const res = await this.post({ jsonrpc: '2.0', id: this.nextId++, method, params });
    expect(res.status).toBe(200);
    expect(res.headers.get('content-type')).toContain('text/event-stream');
    return { res, sse: new Sse(res) };
  }
  async init(capabilities: Record<string, unknown> = {}) {
    const { res, sse } = await this.rpc('initialize', { protocolVersion: LATEST_PROTOCOL_VERSION, capabilities, clientInfo: { name: 'test', version: '1' } });
    this.sessionId = res.headers.get('mcp-session-id') ?? undefined;
    expect(this.sessionId).toBeTruthy();
    const r = await sse.nextResponse();
    const n = await this.post({ jsonrpc: '2.0', method: 'notifications/initialized' });
    expect(n.status).toBe(202);
    return r.result;
  }
  async callTool(name: string, args: unknown) {
    const { sse } = await this.rpc('tools/call', { name, arguments: args });
    return (await sse.nextResponse()).result;
  }
}

async function session(decide: boolean, caps: Record<string, unknown> = {}) {
  const clientId = await registerClient(app);
  const c = new Client(await token(decide, clientId));
  const init = await c.init(caps);
  return { c, init, clientId };
}

test('/mcp without bearer answers 401 with resource_metadata', async () => {
  const r = await request(app).post('/mcp').send({ jsonrpc: '2.0', id: 1, method: 'tools/list' });
  expect(r.status).toBe(401);
  expect(r.headers['www-authenticate']).toContain(`resource_metadata="${BASE}/.well-known/oauth-protected-resource/mcp"`);
});

test('initialize returns the Spanish instructions and logs client capabilities', async () => {
  const { init } = await session(false, { elicitation: { form: {} } });
  expect(init.instructions).toBe('Servidor de prueba de MiaPitza. Responde en español. Nunca decidas sin que el dueño confirme.');
  const ev = logged().find(l => l.event === 'mcp_initialize');
  expect(ev).toMatchObject({ capabilities: { elicitation: { form: {} } }, clientInfo: { name: 'test' }, scopes: ['dot:read'] });
});

test('tools/list without hr.decide hides decision_falsa', async () => {
  const { c } = await session(false);
  const { sse } = await c.rpc('tools/list');
  const tools = (await sse.nextResponse()).result.tools;
  expect(tools.map((t: any) => t.name)).toEqual(['hora_servidor']);
  expect(tools[0].annotations).toMatchObject({ readOnlyHint: true, openWorldHint: false });
});

test('tools/list with hr.decide shows decision_falsa as destructive', async () => {
  const { c } = await session(true);
  const { sse } = await c.rpc('tools/list');
  const tools = (await sse.nextResponse()).result.tools;
  expect(tools.map((t: any) => t.name).sort()).toEqual(['decision_falsa', 'hora_servidor']);
  expect(tools.find((t: any) => t.name === 'decision_falsa').annotations).toMatchObject({ destructiveHint: true });
});

test('hora_servidor returns ISO time and datosA', async () => {
  const { c } = await session(false);
  const r = await c.callTool('hora_servidor', {});
  expect(r.structuredContent).toMatchObject({ datosA: expect.stringMatching(/^\d{2}:\d{2}$/) });
  expect(new Date(r.structuredContent.ahora).toISOString()).toBe(r.structuredContent.ahora);
});

test('decision_falsa falls back to a link when client has no elicitation', async () => {
  const { c } = await session(true);
  const r = await c.callTool('decision_falsa', { id: 1, decision: 'APROBAR' });
  expect(r.structuredContent.confirmUrl).toMatch(/\/confirmar\/[A-Za-z0-9_-]{43}$/);
  expect(r.structuredContent.confirmUrl.startsWith(BASE + '/confirmar/')).toBe(true);
  expect(logged().find(l => l.event === 'decision_falsa')).toMatchObject({ via: 'enlace', motivo: 'sin_capability_form' });
});

async function elicitFlow(caps: Record<string, unknown>, answer: ((req: any) => unknown) | null, decision = 'APROBAR') {
  const { c } = await session(true, caps);
  const { sse } = await c.rpc('tools/call', { name: 'decision_falsa', arguments: { id: 7, decision } });
  const req = await sse.next();
  expect(req.method).toBe('elicitation/create');
  const verbo = decision === 'APROBAR' ? 'Aprobar' : 'Rechazar';
  expect(req.params.message).toContain('¿' + verbo);
  expect(req.params.message).toBe(`¿${verbo} 90 min de horas extra a Persona de Prueba?`);
  expect(req.params.requestedSchema).toEqual({ type: 'object', properties: { confirmar: { type: 'boolean' } }, required: ['confirmar'] });
  if (answer) {
    const back = await c.post({ jsonrpc: '2.0', id: req.id, ...(answer(req) as object) });
    expect(back.status).toBe(202);
  }
  return (await sse.nextResponse()).result;
}

test('decision_falsa sends elicitation/create inside the tools/call SSE response (no GET stream opened)', async () => {
  const r = await elicitFlow({ elicitation: { form: {} } }, () => ({ result: { action: 'accept', content: { confirmar: true } } }));
  expect(r.structuredContent).toMatchObject({ estado: 'confirmado', id: 7, decision: 'APROBAR' });
  expect(logged().find(l => l.event === 'decision_falsa')).toMatchObject({ via: 'elicitation', resultado: 'confirmado' });
});

test('RECHAZAR asks ¿Rechazar in the elicitation message', async () => {
  const r = await elicitFlow({ elicitation: { form: {} } }, () => ({ result: { action: 'accept', content: { confirmar: true } } }), 'RECHAZAR');
  expect(r.structuredContent).toMatchObject({ estado: 'confirmado', decision: 'RECHAZAR' });
});

test('elicitation timeout falls back to the link with motivo timeout (default 5 min)', async () => {
  expect(ELICIT_TIMEOUT_MS).toBe(5 * 60_000);
  const r = await elicitFlow({ elicitation: { form: {} } }, null);
  expect(r.structuredContent.confirmUrl).toMatch(/\/confirmar\/[A-Za-z0-9_-]{43}$/);
  expect(logged().find(l => l.event === 'decision_falsa' && l.via === 'enlace')).toMatchObject({ motivo: 'timeout' });
});

test('bare elicitation: {} capability is treated as form', async () => {
  const r = await elicitFlow({ elicitation: {} }, () => ({ result: { action: 'accept', content: { confirmar: true } } }));
  expect(r.structuredContent.estado).toBe('confirmado');
});

test('decline or confirmar:false returns cancelado, not a link', async () => {
  const r = await elicitFlow({ elicitation: { form: {} } }, () => ({ result: { action: 'decline' } }));
  expect(r.structuredContent).toMatchObject({ estado: 'cancelado' });
  expect(r.structuredContent.confirmUrl).toBeUndefined();
  const r2 = await elicitFlow({ elicitation: { form: {} } }, () => ({ result: { action: 'accept', content: { confirmar: false } } }));
  expect(r2.structuredContent).toMatchObject({ estado: 'cancelado' });
});

test('decision_falsa falls back to the link when elicitation errors or the client only declares elicitation.url', async () => {
  const r = await elicitFlow({ elicitation: { form: {} } }, () => ({ error: { code: -32603, message: 'falló el cliente' } }));
  expect(r.structuredContent.confirmUrl).toMatch(/\/confirmar\/[A-Za-z0-9_-]{43}$/);
  expect(logged().find(l => l.event === 'decision_falsa' && l.via === 'enlace')).toMatchObject({ motivo: 'error_elicitation' });

  const { c } = await session(true, { elicitation: { url: {} } });
  const r2 = await c.callTool('decision_falsa', { id: 2, decision: 'RECHAZAR' });
  expect(r2.structuredContent.confirmUrl).toMatch(/\/confirmar\/[A-Za-z0-9_-]{43}$/);
});

test('decision_falsa rechecks the scope of the token used on each call', async () => {
  const { c, clientId } = await session(true);
  c.useToken(await token(false, clientId));
  const r = await c.callTool('decision_falsa', { id: 1, decision: 'APROBAR' });
  expect(r.isError).toBe(true);
  expect(r.structuredContent).toBeUndefined();
});

test('a session cannot be used with a token from another client', async () => {
  const { c } = await session(false);
  c.useToken(await token(false));
  const r = await c.post({ jsonrpc: '2.0', id: 9, method: 'tools/list' });
  expect(r.status).toBe(404);
});

test('sweep closes sessions idle more than 1 h and logs the live count', async () => {
  const { c: idle } = await session(false);
  const mcp = app.locals.mcp;
  expect(mcp.size()).toBe(1);
  mcp.sweep(Date.now() + 30 * 60_000);
  expect(mcp.size()).toBe(1);
  expect(logged().filter(l => l.event === 'mcp_sweep').pop()).toMatchObject({ cerradas: 0, vivas: 1 });
  mcp.sweep(Date.now() + 61 * 60_000);
  expect(mcp.size()).toBe(0);
  expect(logged().filter(l => l.event === 'mcp_sweep').pop()).toMatchObject({ cerradas: 1, vivas: 0 });
  const r = await idle.post({ jsonrpc: '2.0', id: 5, method: 'tools/list' });
  expect(r.status).toBe(404);
});

test('activity refreshes lastSeen so an active session survives the sweep', async () => {
  const { c } = await session(false);
  const t0 = Date.now();
  jest.spyOn(Date, 'now').mockReturnValue(t0 + 50 * 60_000);
  const { sse } = await c.rpc('tools/list');
  await sse.nextResponse();
  app.locals.mcp.sweep(t0 + 61 * 60_000);
  expect(app.locals.mcp.size()).toBe(1);
});

test('initialize that gets no session id closes its transport and server', async () => {
  const c = new Client(await token(false));
  const res = await fetch(url, {
    method: 'POST',
    headers: { ...c.headers(), accept: 'application/json' },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: LATEST_PROTOCOL_VERSION, capabilities: {}, clientInfo: { name: 't', version: '1' } } }),
  });
  expect(res.status).toBe(406);
  expect(app.locals.mcp.size()).toBe(0);
  expect(logged().find(l => l.event === 'mcp_initialize_sin_sesion')).toMatchObject({ status: 406 });
});

test('unknown mcp-session-id answers 404', async () => {
  const c = new Client(await token(false));
  c.sessionId = 'no-existe';
  const r = await c.post({ jsonrpc: '2.0', id: 1, method: 'tools/list' });
  expect(r.status).toBe(404);
});
