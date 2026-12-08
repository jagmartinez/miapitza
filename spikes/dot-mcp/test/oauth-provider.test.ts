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

// ── ola final de correcciones ─────────────────────────────────────────────
const tick = () => new Promise(r => setImmediate(r));

test('response line is logged with status, ms and www-authenticate; Location is never logged', async () => {
  const app = mk();
  await request(app).post('/mcp').send({ jsonrpc: '2.0', id: 1, method: 'tools/list' });
  await tick();
  const resp = logged().find(l => l.event === 'response' && l.path === '/mcp');
  expect(resp).toMatchObject({ method: 'POST', status: 401, ms: expect.any(Number) });
  expect(resp.wwwAuthenticate).toContain('resource_metadata=');
  const a = await authorizeViaHttp(app, PASSWORD);
  await tick();
  const out = JSON.stringify(logged());
  expect(out).not.toContain(a.code!);
  expect(logged().find(l => l.event === 'response' && l.path === '/authorize/consent')).toMatchObject({ status: 302 });
});

test('malformed JSON body is logged as request + response 400 (logger runs before express.json)', async () => {
  const app = mk();
  const r = await request(app).post('/mcp').set('content-type', 'application/json').send('{"jsonrpc":');
  expect(r.status).toBe(400);
  await tick();
  expect(logged().find(l => l.event === 'request' && l.path === '/mcp')).toMatchObject({ method: 'POST' });
  expect(logged().find(l => l.event === 'response' && l.path === '/mcp')).toMatchObject({ status: 400 });
});

test('request body is still logged once, before handler events', async () => {
  const app = mk();
  await registerClient(app);
  const lines = logged();
  const reqs = lines.filter(l => l.event === 'request' && l.path === '/register');
  expect(reqs).toHaveLength(1);
  expect(reqs[0].body).toMatchObject({ client_name: 'test' });
  expect(lines.indexOf(reqs[0])).toBeLessThan(lines.findIndex(l => l.event === 'register_client'));
});

test('/confirmar token is redacted in the response line too', async () => {
  const app = mk();
  await request(app).get('/confirmar/TOKEN-SECRETO-123');
  await tick();
  expect(JSON.stringify(logged())).not.toContain('TOKEN-SECRETO-123');
  expect(logged().find(l => l.event === 'response' && l.path === '/confirmar/:token')).toMatchObject({ status: 404 });
});

test('REDACT covers token and access_token', async () => {
  const app = mk();
  await request(app).post('/revoke').type('form').send({ token: 'TOK-SECRET', client_id: 'x' });
  await request(app).post('/register').send({ access_token: 'AT-SECRET', redirect_uris: [REDIRECT] });
  const out = JSON.stringify(logged());
  expect(out).not.toContain('TOK-SECRET');
  expect(out).not.toContain('AT-SECRET');
});

const causas = () => logged().filter(l => l.event === 'token_rechazado').map(l => l.causa);

test('/token logs the cause of every invalid_grant and token_ok without token values', async () => {
  const app = mk();
  const a = await authorizeViaHttp(app, PASSWORD);
  const ok = await tokenReq(app, codeBody(a));
  expect(ok.status).toBe(200);
  const tokOk = logged().find(l => l.event === 'token_ok');
  expect(tokOk).toMatchObject({ grant_type: 'authorization_code', client_id: a.clientId, scopes: ['dot:read'] });
  expect(JSON.stringify(logged())).not.toContain(ok.body.access_token);
  expect(JSON.stringify(logged())).not.toContain(ok.body.refresh_token);

  await tokenReq(app, codeBody(a));                                   // code_usado
  await tokenReq(app, codeBody({ ...a, code: 'no-existe' }));        // code_invalido
  const b = await authorizeViaHttp(app, PASSWORD, a.clientId);
  await tokenReq(app, codeBody(b, { redirect_uri: 'https://chatgpt.com/x' })); // redirect_mismatch
  const c = await authorizeViaHttp(app, PASSWORD, a.clientId);
  await tokenReq(app, codeBody(c, { resource: 'https://evil.example.com/mcp' })); // resource_mismatch
  await tokenReq(app, { grant_type: 'refresh_token', client_id: a.clientId, refresh_token: 'nope' }); // refresh_invalido
  const d = await authorizeViaHttp(app, PASSWORD, a.clientId);
  jest.spyOn(Date, 'now').mockReturnValue(Date.now() + 61_000);
  await tokenReq(app, codeBody(d));                                   // code_expirado
  expect(causas()).toEqual(['code_usado', 'code_invalido', 'redirect_mismatch', 'resource_mismatch', 'refresh_invalido', 'code_expirado']);
});

test('refresh grant logs token_ok and refresh reuse logs a cause', async () => {
  const app = mk();
  const a = await authorizeViaHttp(app, PASSWORD);
  const t = (await tokenReq(app, codeBody(a))).body;
  const body = { grant_type: 'refresh_token', client_id: a.clientId, refresh_token: t.refresh_token };
  expect((await tokenReq(app, body)).status).toBe(200);
  expect(logged().filter(l => l.event === 'token_ok').pop()).toMatchObject({ grant_type: 'refresh_token', client_id: a.clientId });
  await tokenReq(app, body);
  expect(causas()).toEqual(['refresh_usado']);
});

test('without requested scopes the base is all supported scopes, still gated by the box; consent_ok logs both', async () => {
  const app = mk();
  const clientId = await registerClient(app);
  const crypto = await import('node:crypto');
  const flow = async (decide: boolean) => {
    const verifier = crypto.randomBytes(32).toString('base64url');
    const challenge = crypto.createHash('sha256').update(verifier).digest('base64url');
    const page = await request(app).get('/authorize').query({
      response_type: 'code', client_id: clientId, redirect_uri: REDIRECT, code_challenge: challenge, code_challenge_method: 'S256', resource: RESOURCE,
    });
    const reqId = /name="req" value="([^"]+)"/.exec(page.text)![1];
    const res = await request(app).post('/authorize/consent').type('form').send({ req: reqId, password: PASSWORD, ...(decide ? { decide: '1' } : {}) });
    const code = new URL(res.headers.location).searchParams.get('code')!;
    return (await tokenReq(app, codeBody({ clientId, code, verifier }))).body.scope;
  };
  expect(await flow(true)).toBe('dot:read dot:hr.decide');
  expect(await flow(false)).toBe('dot:read');
  const ev = logged().filter(l => l.event === 'consent_ok');
  expect(ev[0]).toMatchObject({ client_id: clientId, decide_marcado: true, scopes_otorgados: ['dot:read', 'dot:hr.decide'] });
  expect(ev[0]).toHaveProperty('scopes_pedidos');
  expect(ev[1]).toMatchObject({ decide_marcado: false, scopes_otorgados: ['dot:read'] });
});

test('consent page shows the escaped client name/id and the redirect_uri host, also after a wrong password', async () => {
  const app = mk();
  const r = await request(app).post('/register').send({ redirect_uris: [REDIRECT], token_endpoint_auth_method: 'none', client_name: '<script>x</script>' });
  const a = await authorizeViaHttp(app, 'nope', r.body.client_id);
  for (const html of [a.res.text]) {
    expect(html).toContain('&lt;script&gt;x&lt;/script&gt;');
    expect(html).not.toContain('<script>x');
    expect(html).toContain(r.body.client_id);
    expect(html).toContain('chatgpt.com');
  }
});

describe('CIMD stale + persistence', () => {
  const ID = 'https://client.example.com/meta.json';
  const getClient = (app: any, id: string) => app.locals.provider.clientsStore.getClient(id);

  test('fetch error after TTL serves the stale entry and logs cimd_stale; a restart keeps fetched clients', async () => {
    const file = tmpFile();
    const app = createApp({ store: new SpikeStore(file), password: PASSWORD, baseUrl: BASE });
    jest.spyOn(global, 'fetch').mockImplementation(async () => new Response(JSON.stringify({ client_id: ID, redirect_uris: [REDIRECT], client_name: 'ChatGPT' })));
    expect(await getClient(app, ID)).toMatchObject({ client_id: ID, client_name: 'ChatGPT' });
    (global.fetch as jest.Mock).mockImplementation(async () => { throw new TypeError('fetch failed'); });
    jest.spyOn(Date, 'now').mockReturnValue(Date.now() + 11 * 60_000);
    expect(await getClient(app, ID)).toMatchObject({ client_id: ID });
    expect(logged().some(l => l.event === 'cimd_stale' && l.client_id === ID)).toBe(true);
    const restarted = createApp({ store: new SpikeStore(file), password: PASSWORD, baseUrl: BASE });
    expect(await getClient(restarted, ID)).toMatchObject({ client_id: ID, redirect_uris: [REDIRECT] });
  });

  test('a fetched doc that fails validation is not replaced by the stale entry', async () => {
    const app = mk();
    const f = jest.spyOn(global, 'fetch').mockImplementation(async () => new Response(JSON.stringify({ client_id: ID, redirect_uris: [REDIRECT] })));
    await getClient(app, ID);
    f.mockImplementation(async () => new Response(JSON.stringify({ client_id: 'https://otro.example.com/x', redirect_uris: [REDIRECT] })));
    jest.spyOn(Date, 'now').mockReturnValue(Date.now() + 11 * 60_000);
    expect(await getClient(app, ID)).toBeUndefined();
  });
});
