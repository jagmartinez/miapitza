import type { AddressInfo } from 'node:net';
import type { Server } from 'node:http';
import request from 'supertest';
import { Webhook } from 'standardwebhooks';
import { SpikeStore } from '../src/store';
import { createApp } from '../src/app';
import { emit, listSubscriptions } from '../src/events';
import { Client } from './mcp-client';
import { authorizeViaHttp, codeBody, tokenReq, tmpFile, BASE, PASSWORD } from './helpers';

const SECRET = 'whsec_' + Buffer.from('s'.repeat(32)).toString('base64');
const CB = 'https://cb.example.com/hooks/dot';
const ADMIN_KEY = 'clave-admin-de-prueba';

let logSpy: jest.SpyInstance;
let http: Server | undefined;
let app: ReturnType<typeof createApp>;
let store: SpikeStore;
let file: string;
let url: string;

interface Hit { url: string; init: RequestInit; body: string; headers: Record<string, string> }
let hits: Hit[];
/** Respuesta del callback falso; por defecto contesta el challenge y acepta eventos. */
let respond: (h: Hit, json: any) => Response;
const defaultRespond = (_h: Hit, json: any) =>
  json?.type === 'verification' ? Response.json({ challenge: json.challenge }) : new Response(null, { status: 200 });

const logged = () => logSpy.mock.calls.map(c => { try { return JSON.parse(c[0]); } catch { return {}; } });
const rawLogs = () => logSpy.mock.calls.map(c => String(c[0])).join('\n');

beforeEach(async () => {
  logSpy = jest.spyOn(console, 'log').mockImplementation(() => {});
  hits = [];
  respond = defaultRespond;
  const realFetch = globalThis.fetch;
  jest.spyOn(globalThis, 'fetch').mockImplementation(async (input: any, init?: any) => {
    const u = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
    if (!u.startsWith('https://cb.example.com/')) return realFetch(input, init);
    const headers: Record<string, string> = {};
    new Headers(init?.headers).forEach((v, k) => { headers[k] = v; });
    const h: Hit = { url: u, init: init ?? {}, body: String(init?.body ?? ''), headers };
    hits.push(h);
    return respond(h, JSON.parse(h.body || 'null'));
  });
  file = tmpFile();
  store = new SpikeStore(file);
  app = createApp({ store, password: PASSWORD, baseUrl: BASE, adminKey: ADMIN_KEY });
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

async function session() {
  const a = await authorizeViaHttp(app, PASSWORD);
  const t = await tokenReq(app, codeBody(a));
  expect(t.status).toBe(200);
  const c = new Client(t.body.access_token, url);
  const init = await c.init();
  return { c, init };
}

async function rpc(c: Client, method: string, params: unknown = {}) {
  const { sse } = await c.rpc(method, params);
  return sse.nextResponse();
}

const subParams = (cbUrl = CB, extra: Record<string, unknown> = {}) => ({
  name: 'prueba', arguments: {}, delivery: { mode: 'webhook', url: cbUrl, secret: SECRET }, cursor: null, ...extra,
});

const verify = (h: Hit) => new Webhook(SECRET).verify(h.body, {
  'webhook-id': h.headers['webhook-id'], 'webhook-timestamp': h.headers['webhook-timestamp'], 'webhook-signature': h.headers['webhook-signature'],
});

test('initialize declares the events capability at top level', async () => {
  const { init } = await session();
  expect(init.capabilities.events).toEqual({});
});

test('events/list returns one event named prueba', async () => {
  const { c } = await session();
  const r = await rpc(c, 'events/list');
  expect(r.result.events).toHaveLength(1);
  const ev = r.result.events[0];
  expect(ev).toMatchObject({ name: 'prueba', delivery: ['webhook'] });
  expect(typeof ev.description).toBe('string');
  expect(ev.inputSchema).toMatchObject({ type: 'object' });
  expect(ev.payloadSchema.properties).toHaveProperty('emitidoEn');
});

test('events/subscribe rejects http:// callbacks and logs the host of every callback', async () => {
  const { c } = await session();
  const bad = await rpc(c, 'events/subscribe', subParams('http://evil.example.net/cb'));
  expect(bad.error.code).toBe(-32602);
  expect(hits).toHaveLength(0);

  const ok = await rpc(c, 'events/subscribe', subParams());
  expect(ok.result).toMatchObject({ cursor: null, truncated: false });
  expect(ok.result.id).toMatch(/^sub_/);
  expect(typeof ok.result.refreshBefore).toBe('string');

  // challenge firmado, sin redirects, con X-MCP-Subscription-Id
  expect(hits).toHaveLength(1);
  const ch = hits[0];
  expect(JSON.parse(ch.body)).toEqual({ type: 'verification', challenge: expect.any(String) });
  expect(ch.headers['x-mcp-subscription-id']).toBe(ok.result.id);
  expect(ch.init.redirect).toBe('manual');
  expect(() => verify(ch)).not.toThrow();

  const subs = logged().filter(l => l.event === 'events_subscribe');
  expect(subs.map(l => l.host)).toEqual(['evil.example.net', 'cb.example.com']);
  expect(subs[0]).toMatchObject({ resultado: 'rechazado' });
  expect(subs[1]).toMatchObject({ resultado: 'activa' });
  expect(rawLogs()).not.toContain('whsec_');
});

test('events/subscribe with a wrong challenge echo answers -32015 challenge_failed', async () => {
  const { c } = await session();
  respond = () => Response.json({ challenge: 'otro' });
  const r = await rpc(c, 'events/subscribe', subParams());
  expect(r.error.code).toBe(-32015);
  expect(r.error.data).toMatchObject({ reason: 'challenge_failed' });
  expect(listSubscriptions(store)).toHaveLength(0);
});

test('re-subscribing (refresh) keeps the same id; unsubscribe is idempotent', async () => {
  const { c } = await session();
  const a = await rpc(c, 'events/subscribe', subParams());
  const b = await rpc(c, 'events/subscribe', subParams(CB, { ttlMs: 120_000 }));
  expect(b.result.id).toBe(a.result.id);
  expect(listSubscriptions(store)).toHaveLength(1);
  const un = { name: 'prueba', arguments: {}, delivery: { mode: 'webhook', url: CB } };
  expect((await rpc(c, 'events/unsubscribe', un)).result).toEqual({});
  expect((await rpc(c, 'events/unsubscribe', un)).result).toEqual({});
  expect(await emit(store, 'prueba', { x: 1 })).toEqual([]);
});

test('subscription survives a store reload', async () => {
  const { c } = await session();
  const ok = await rpc(c, 'events/subscribe', subParams());
  const reloaded = new SpikeStore(file);
  const subs = listSubscriptions(reloaded);
  expect(subs).toHaveLength(1);
  expect(subs[0]).toMatchObject({ id: ok.result.id, url: CB, name: 'prueba', estado: 'activa' });
  hits = [];
  const res = await emit(reloaded, 'prueba', { x: 1 });
  expect(res).toHaveLength(1);
  expect(res[0]).toMatchObject({ ok: true, status: 200 });
});

test('unknown JSON-RPC method returns -32601 and is logged; session keeps working', async () => {
  const { c } = await session();
  const r = await rpc(c, 'events/foo', { delivery: { url: CB, secret: SECRET } });
  expect(r.error.code).toBe(-32601);
  const ev = logged().find(l => l.event === 'jsonrpc_metodo_desconocido');
  expect(ev).toMatchObject({ method: 'events/foo', params: { delivery: { url: CB, secret: '[REDACTED]' } } });
  const t = await rpc(c, 'tools/list');
  expect(t.result.tools.map((x: any) => x.name)).toContain('hora_servidor');
  expect(rawLogs()).not.toContain('whsec_');
});

test('emit posts body {eventId,name,timestamp,data,cursor} with signature headers; 410 marks subscription ended', async () => {
  const { c } = await session();
  const sub = await rpc(c, 'events/subscribe', subParams());
  hits = [];
  const res = await emit(store, 'prueba', { x: 1 });
  expect(res).toEqual([expect.objectContaining({ subscriptionId: sub.result.id, host: 'cb.example.com', status: 200, ok: true, latencyMs: expect.any(Number) })]);
  expect(hits).toHaveLength(1);
  const h = hits[0];
  const body = JSON.parse(h.body);
  expect(Object.keys(body).sort()).toEqual(['cursor', 'data', 'eventId', 'name', 'timestamp']);
  expect(body).toMatchObject({ name: 'prueba', cursor: null, data: { x: 1 } });
  expect(body.timestamp).toMatch(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d+)?Z$/);
  expect(h.headers['webhook-id']).toBe(body.eventId);
  expect(h.headers['x-mcp-subscription-id']).toBe(sub.result.id);
  expect(h.headers['content-type']).toBe('application/json');
  expect(h.init.redirect).toBe('manual');
  expect(() => verify(h)).not.toThrow();
  expect(logged().find(l => l.event === 'events_entrega')).toMatchObject({ host: 'cb.example.com', status: 200 });

  respond = () => new Response(null, { status: 302, headers: { location: 'https://otro.example.com/' } });
  expect((await emit(store, 'prueba', { x: 2 }))[0]).toMatchObject({ ok: false, status: 302 });
  expect(listSubscriptions(store)[0].estado).toBe('activa');

  respond = () => new Response('gone', { status: 410 });
  expect((await emit(store, 'prueba', { x: 3 }))[0]).toMatchObject({ ok: false, status: 410 });
  expect(listSubscriptions(store)[0]).toMatchObject({ estado: 'terminada' });
  hits = [];
  expect(await emit(store, 'prueba', { x: 4 })).toEqual([]);
  expect(hits).toHaveLength(0);
  expect(rawLogs()).not.toContain('whsec_');
});

test('/spike/emitir without x-spike-key answers 401', async () => {
  expect((await request(app).post('/spike/emitir')).status).toBe(401);
  expect((await request(app).post('/spike/emitir').set('x-spike-key', 'mala')).status).toBe(401);
});

test('/spike/emitir with the key clamps n to 5 and sends emitidoEn', async () => {
  const { c } = await session();
  await rpc(c, 'events/subscribe', subParams());
  hits = [];
  const r = await request(app).post('/spike/emitir?n=9').set('x-spike-key', ADMIN_KEY);
  expect(r.status).toBe(200);
  expect(r.body.n).toBe(5);
  expect(hits).toHaveLength(5);
  for (const h of hits) expect(JSON.parse(h.body).data.emitidoEn).toMatch(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}/);
  expect(JSON.stringify(r.body)).not.toContain('whsec_');
  const r0 = await request(app).post('/spike/emitir?n=abc').set('x-spike-key', ADMIN_KEY);
  expect(r0.body.n).toBe(1);
});

test('/spike/emitir is disabled (404) when no admin key is configured', async () => {
  const other = createApp({ store: new SpikeStore(tmpFile()), password: PASSWORD, baseUrl: BASE });
  try {
    expect((await request(other).post('/spike/emitir').set('x-spike-key', 'x')).status).toBe(404);
  } finally {
    other.locals.mcp.stop();
  }
});
