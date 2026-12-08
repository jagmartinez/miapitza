import request from 'supertest';
import { SpikeStore } from '../src/store';
import { createApp } from '../src/app';
import { authorizeViaHttp, codeBody, tokenReq, tmpFile, registerClient, BASE, PASSWORD, REDIRECT, RESOURCE } from './helpers';

let logSpy: jest.SpyInstance;
const mk = () => createApp({ store: new SpikeStore(tmpFile()), password: PASSWORD, baseUrl: BASE });
const logged = () => logSpy.mock.calls.map(c => { try { return JSON.parse(c[0]); } catch { return {}; } });

beforeEach(() => { logSpy = jest.spyOn(console, 'log').mockImplementation(() => {}); });
afterEach(() => { jest.restoreAllMocks(); jest.useRealTimers(); });

test('/token accepts the right S256 verifier once', async () => {
  const app = mk();
  const a = await authorizeViaHttp(app, PASSWORD);
  expect(a.state).toBe('st1');
  const r = await tokenReq(app, codeBody(a));
  expect(r.status).toBe(200);
  expect(r.body.access_token).toHaveLength(43);
  expect(r.body.expires_in).toBe(3600);
  const again = await tokenReq(app, codeBody(a));
  expect(again.status).toBe(400);
});

test('/token with a wrong verifier answers 400 invalid_grant', async () => {
  const app = mk();
  const a = await authorizeViaHttp(app, PASSWORD);
  const r = await tokenReq(app, codeBody(a, { code_verifier: 'x'.repeat(50) }));
  expect(r.status).toBe(400);
  expect(r.body.error).toBe('invalid_grant');
});

test('/token rejects a code redeemed with another redirect_uri or resource', async () => {
  const app = mk();
  const a = await authorizeViaHttp(app, PASSWORD);
  const bad = await tokenReq(app, codeBody(a, { redirect_uri: 'https://chatgpt.com/other' }));
  expect(bad.status).toBe(400);
  expect(bad.body.error).toBe('invalid_grant');
  // el código se consume aunque falle la comparación
  expect((await tokenReq(app, codeBody(a))).status).toBe(400);

  const b = await authorizeViaHttp(app, PASSWORD);
  const bad2 = await tokenReq(app, codeBody(b, { resource: 'https://evil.example.com/mcp' }));
  expect(bad2.status).toBe(400);
  expect(bad2.body.error).toBe('invalid_grant');
});

test('code expires after 60 s', async () => {
  const app = mk();
  const a = await authorizeViaHttp(app, PASSWORD);
  const now = Date.now();
  jest.spyOn(Date, 'now').mockReturnValue(now + 61_000);
  expect((await tokenReq(app, codeBody(a))).status).toBe(400);
});

test('wrong password renders the form again with "Contraseña incorrecta" and issues no code', async () => {
  const app = mk();
  const a = await authorizeViaHttp(app, 'nope');
  expect(a.res.status).toBe(401);
  expect(a.res.text).toContain('Contraseña incorrecta');
  expect(a.res.text).toContain(`value="${a.reqId}"`);
  expect(a.code).toBeUndefined();
  // se puede reintentar con la clave correcta
  const ok = await request(app).post('/authorize/consent').type('form').send({ req: a.reqId, password: PASSWORD });
  expect(ok.status).toBe(302);
});

test('consent id is single-use and expires in 10 min', async () => {
  const app = mk();
  const a = await authorizeViaHttp(app, PASSWORD);
  expect(a.code).toBeTruthy();
  expect((await a.consent()).status).toBe(400);

  const b = await authorizeViaHttp(app, PASSWORD, a.clientId);
  const c = await authorizeViaHttp(app, 'nope', a.clientId); // pendiente sin consumir
  jest.spyOn(Date, 'now').mockReturnValue(Date.now() + 10 * 60_000 + 1000);
  expect((await c.consent()).status).toBe(400);
});

test('scope dot:hr.decide is granted only when the box is ticked', async () => {
  const app = mk();
  const off = await authorizeViaHttp(app, PASSWORD);
  expect((await tokenReq(app, codeBody(off))).body.scope).toBe('dot:read');
  const on = await authorizeViaHttp(app, PASSWORD, undefined, { decide: true });
  expect((await tokenReq(app, codeBody(on))).body.scope).toBe('dot:read dot:hr.decide');
});

test('metadata advertises S256 and client_id_metadata_document_supported', async () => {
  const r = await request(mk()).get('/.well-known/oauth-authorization-server');
  expect(r.status).toBe(200);
  expect(r.body.code_challenge_methods_supported).toEqual(['S256']);
  expect(r.body.client_id_metadata_document_supported).toBe(true);
  expect(r.body.issuer).toBe(BASE + '/');
});

test('refresh token reuse is logged and answered, not a crash', async () => {
  const app = mk();
  const a = await authorizeViaHttp(app, PASSWORD);
  const t = (await tokenReq(app, codeBody(a))).body;
  const body = { grant_type: 'refresh_token', client_id: a.clientId, refresh_token: t.refresh_token };
  const first = await tokenReq(app, body);
  expect(first.status).toBe(200);
  const reuse = await tokenReq(app, body);
  expect(reuse.status).toBe(400);
  expect(reuse.body.error).toBe('invalid_grant');
  expect(logged().some(l => l.event === 'refresh_reuse' && l.client_id === a.clientId)).toBe(true);
  // el token nuevo sigue funcionando
  expect((await tokenReq(app, { ...body, refresh_token: first.body.refresh_token })).status).toBe(200);
});

test('verifyAccessToken rejects unknown and expired tokens and returns seconds expiry', async () => {
  const app = mk();
  const provider = app.locals.provider;
  await expect(provider.verifyAccessToken('nope')).rejects.toThrow();
  const a = await authorizeViaHttp(app, PASSWORD);
  const t = (await tokenReq(app, codeBody(a))).body;
  const info = await provider.verifyAccessToken(t.access_token);
  expect(info.expiresAt).toBeLessThan(Date.now() / 1000 + 3601);
  expect(info.expiresAt).toBeGreaterThan(Date.now() / 1000 + 3500);
  expect(info.resource?.href).toBe(RESOURCE);
  expect(info.extra).toEqual({ userId: 'spike-owner' });
  jest.spyOn(Date, 'now').mockReturnValue(Date.now() + 3601_000);
  await expect(provider.verifyAccessToken(t.access_token)).rejects.toThrow();
});

test('registerClient logs redirect_uris and client_id', async () => {
  const app = mk();
  const id = await registerClient(app);
  const l = logged().find(x => x.event === 'register_client');
  expect(l).toMatchObject({ client_id: id, redirect_uris: [REDIRECT] });
});

test('request log redacts secrets and omits authorization', async () => {
  const app = mk();
  await request(app).post('/token').set('Authorization', 'Bearer secret-abc').type('form').send({ grant_type: 'refresh_token', refresh_token: 'RT-SECRET', client_id: 'x' });
  const out = JSON.stringify(logged());
  expect(out).not.toContain('RT-SECRET');
  expect(out).not.toContain('secret-abc');
  expect(logged().some(l => l.event === 'request' && l.path === '/token' && l.body?.refresh_token === '[REDACTED]')).toBe(true);
});

test('scopes are intersected with the supported ones', async () => {
  const app = mk();
  const clientId = await registerClient(app);
  const page = await request(app).get('/authorize').query({
    response_type: 'code', client_id: clientId, redirect_uri: REDIRECT, code_challenge: 'c'.repeat(43),
    code_challenge_method: 'S256', scope: 'admin dot:read',
  });
  const reqId = /name="req" value="([^"]+)"/.exec(page.text)![1];
  const p = (app.locals.provider as any).pending.get(reqId);
  expect(p.scopes).toEqual(['dot:read']);
  const page2 = await request(app).get('/authorize').query({
    response_type: 'code', client_id: clientId, redirect_uri: REDIRECT, code_challenge: 'c'.repeat(43),
    code_challenge_method: 'S256', scope: 'admin',
  });
  const id2 = /name="req" value="([^"]+)"/.exec(page2.text)![1];
  expect((app.locals.provider as any).pending.get(id2).scopes).toEqual(['dot:read']);
});

test('expired pending consents are purged when a new one is created', async () => {
  const app = mk();
  const a = await authorizeViaHttp(app, 'nope');
  const provider = app.locals.provider as any;
  expect(provider.pending.has(a.reqId)).toBe(true);
  jest.spyOn(Date, 'now').mockReturnValue(Date.now() + 11 * 60_000);
  await authorizeViaHttp(app, 'nope', a.clientId);
  expect(provider.pending.has(a.reqId)).toBe(false);
});

test('POST /authorize/consent is rate limited to 20 per 15 min', async () => {
  const app = mk();
  let last = 0;
  for (let i = 0; i < 21; i++) last = (await request(app).post('/authorize/consent').type('form').send({ req: 'x', password: 'y' })).status;
  expect(last).toBe(429);
});

test('request log drops the cookie header', async () => {
  await request(mk()).get('/.well-known/oauth-authorization-server').set('Cookie', 'sid=COOKIE-SECRET');
  expect(JSON.stringify(logged())).not.toContain('COOKIE-SECRET');
});

describe('CIMD client_id documents', () => {
  const ID = 'https://client.example.com/meta.json';
  const mockFetch = (body: string, ok = true) => jest.spyOn(global, 'fetch').mockImplementation(async () => new Response(body, { status: ok ? 200 : 500 }));
  const getClient = (app: any, id: string) => app.locals.provider.clientsStore.getClient(id);

  test('valid doc accepted and cached 10 min', async () => {
    const app = mk();
    const f = mockFetch(JSON.stringify({ client_id: ID, redirect_uris: [REDIRECT] }));
    expect(await getClient(app, ID)).toMatchObject({ client_id: ID, redirect_uris: [REDIRECT], token_endpoint_auth_method: 'none' });
    await getClient(app, ID);
    expect(f).toHaveBeenCalledTimes(1);
    expect(f.mock.calls[0][1]).toMatchObject({ redirect: 'error' });
    jest.spyOn(Date, 'now').mockReturnValue(Date.now() + 10 * 60_000 + 1000);
    await getClient(app, ID);
    expect(f).toHaveBeenCalledTimes(2);
  });

  test('mismatched client_id rejected', async () => {
    mockFetch(JSON.stringify({ client_id: 'https://evil.example.com/x', redirect_uris: [REDIRECT] }));
    expect(await getClient(mk(), ID)).toBeUndefined();
  });

  test('oversized doc rejected', async () => {
    mockFetch(JSON.stringify({ client_id: ID, redirect_uris: [REDIRECT], pad: 'x'.repeat(6000) }));
    expect(await getClient(mk(), ID)).toBeUndefined();
  });

  test('oversized content-length rejected without reading the body', async () => {
    const pull = jest.fn();
    const body = new ReadableStream({ pull(c) { pull(); c.enqueue(new Uint8Array(10)); } }, { highWaterMark: 0 });
    jest.spyOn(global, 'fetch').mockImplementation(async () => new Response(body, { headers: { 'content-length': '999999' } }));
    expect(await getClient(mk(), ID)).toBeUndefined();
    expect(pull).not.toHaveBeenCalled();
  });

  test('streamed body without content-length stops reading past the cap', async () => {
    const pull = jest.fn();
    let cancelled = false;
    const body = new ReadableStream({
      pull(c) { pull(); c.enqueue(new Uint8Array(1024).fill(120)); },
      cancel() { cancelled = true; },
    }, { highWaterMark: 0 });
    jest.spyOn(global, 'fetch').mockImplementation(async () => new Response(body));
    expect(await getClient(mk(), ID)).toBeUndefined();
    expect(pull.mock.calls.length).toBeLessThanOrEqual(7);
    expect(cancelled).toBe(true);
  });

  test('logged doc is trimmed to 2 KiB', async () => {
    mockFetch(JSON.stringify({ client_id: ID, redirect_uris: [REDIRECT], pad: 'x'.repeat(4000) }));
    await getClient(mk(), ID);
    const l = logged().find(x => x.event === 'cimd_fetched');
    expect(l.doc.length).toBeLessThanOrEqual(2100);
  });
});
