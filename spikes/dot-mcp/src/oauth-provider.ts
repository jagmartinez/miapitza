import crypto from 'node:crypto';
import type { Response } from 'express';
import type { OAuthServerProvider, AuthorizationParams } from '@modelcontextprotocol/sdk/server/auth/provider.js';
import type { OAuthRegisteredClientsStore } from '@modelcontextprotocol/sdk/server/auth/clients.js';
import type { AuthInfo } from '@modelcontextprotocol/sdk/server/auth/types.js';
import { InvalidGrantError, InvalidTokenError } from '@modelcontextprotocol/sdk/server/auth/errors.js';
import type { OAuthClientInformationFull, OAuthTokens } from '@modelcontextprotocol/sdk/shared/auth.js';
import { SpikeStore } from './store';
import { logEvent } from './request-log';

export const ACCESS_TTL_S = 3600;
export const REFRESH_TTL_S = 30 * 24 * 3600;
export const CODE_TTL_MS = 60_000;
export const CONSENT_TTL_MS = 10 * 60_000;
const MAX_CONSENT_ATTEMPTS = 5;
const CIMD_MAX_BYTES = 5 * 1024;
const CIMD_TTL_MS = 10 * 60_000;
const SUPPORTED_SCOPES = ['dot:read', 'dot:hr.decide'];
const DECIDE_SCOPE = 'dot:hr.decide';

/** Lee el cuerpo sin pasar de `max` bytes: rechaza por content-length y corta el stream al excederse. */
async function readCapped(r: globalThis.Response, max: number): Promise<string> {
  const tooBig = () => new Error('documento demasiado grande');
  const len = Number(r.headers?.get('content-length'));
  if (Number.isFinite(len) && len > max) { await r.body?.cancel().catch(() => {}); throw tooBig(); }
  if (!r.body) {
    const t = await r.text();
    if (Buffer.byteLength(t) > max) throw tooBig();
    return t;
  }
  const reader = r.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.byteLength;
    if (total > max) { await reader.cancel().catch(() => {}); throw tooBig(); }
    chunks.push(value);
  }
  return Buffer.concat(chunks).toString('utf8');
}

const newToken = () => crypto.randomBytes(32).toString('base64url');
const sha = (t: string) => crypto.createHash('sha256').update(t).digest('hex');
const esc = (s: string) => s.replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]!));

interface Pending { clientId: string; redirectUri: string; codeChallenge: string; scopes: string[]; resource?: string; state?: string; expires: number; attempts: number }
interface CodeRec { clientId: string; redirectUri: string; codeChallenge: string; scopes: string[]; resource?: string; expires: number }
interface AccessRec { clientId: string; scopes: string[]; resource?: string; expires: number }
interface RefreshRec { clientId: string; scopes: string[]; resource?: string; expires: number; usedAt?: number }

export class SpikeOAuthProvider implements OAuthServerProvider {
  private pending = new Map<string, Pending>();
  private codes = new Map<string, CodeRec>();
  private cimdCache = new Map<string, { client: OAuthClientInformationFull; expires: number }>();
  readonly clientsStore: OAuthRegisteredClientsStore;

  constructor(private readonly store: SpikeStore, private readonly opts: { password: string; baseUrl: string }) {
    this.clientsStore = {
      getClient: (id) => this.getClient(id),
      registerClient: (c) => {
        const client = {
          ...c,
          client_id: (c as any).client_id ?? crypto.randomUUID(),
          client_id_issued_at: (c as any).client_id_issued_at ?? Math.floor(Date.now() / 1000),
        } as OAuthClientInformationFull;
        this.store.set('clients', { ...(this.store.get<Record<string, OAuthClientInformationFull>>('clients') ?? {}), [client.client_id]: client });
        logEvent('register_client', { client_id: client.client_id, redirect_uris: client.redirect_uris, client_name: client.client_name, grant_types: client.grant_types, token_endpoint_auth_method: client.token_endpoint_auth_method });
        return client;
      },
    };
  }

  private async getClient(id: string): Promise<OAuthClientInformationFull | undefined> {
    const stored = this.store.get<Record<string, OAuthClientInformationFull>>('clients')?.[id];
    if (stored) return stored;
    if (!/^https:\/\//i.test(id)) return undefined;
    // CIMD: el client_id es la URL de un documento de metadatos del cliente.
    const hit = this.cimdCache.get(id);
    if (hit && hit.expires > Date.now()) return hit.client;
    try {
      const r = await fetch(id, { signal: AbortSignal.timeout(5000), redirect: 'error', headers: { accept: 'application/json' } });
      if (!r.ok) throw new Error(`HTTP ${r.status}`);
      const text = await readCapped(r, CIMD_MAX_BYTES);
      const doc: any = JSON.parse(text);
      logEvent('cimd_fetched', { client_id: id, doc: text.length > 2048 ? text.slice(0, 2048) + '…' : text });
      if (doc.client_id !== id) throw new Error('client_id del documento no coincide');
      if (!Array.isArray(doc.redirect_uris) || !doc.redirect_uris.length) throw new Error('sin redirect_uris');
      const client = { client_id: id, redirect_uris: doc.redirect_uris, token_endpoint_auth_method: 'none' } as OAuthClientInformationFull;
      this.cimdCache.set(id, { client, expires: Date.now() + CIMD_TTL_MS });
      return client;
    } catch (e) {
      logEvent('cimd_error', { client_id: id, error: String(e) });
      return undefined;
    }
  }

  private upd<T>(key: string, fn: (m: Record<string, T>) => void): void {
    const m = { ...(this.store.get<Record<string, T>>(key) ?? {}) };
    fn(m);
    this.store.set(key, m);
  }

  async authorize(client: OAuthClientInformationFull, params: AuthorizationParams, res: Response): Promise<void> {
    const now = Date.now();
    for (const [k, v] of this.pending) if (v.expires < now) this.pending.delete(k);
    const scopes = (params.scopes ?? []).filter(x => SUPPORTED_SCOPES.includes(x));
    const id = newToken();
    this.pending.set(id, {
      clientId: client.client_id,
      redirectUri: params.redirectUri,
      codeChallenge: params.codeChallenge,
      scopes: scopes.length ? scopes : ['dot:read'],
      resource: params.resource?.href,
      state: params.state,
      expires: Date.now() + CONSENT_TTL_MS,
      attempts: 0,
    });
    logEvent('authorize', { client_id: client.client_id, redirect_uri: params.redirectUri, scopes: params.scopes, resource: params.resource?.href });
    this.renderConsent(res, id);
  }

  renderConsent(res: Response, reqId: string, error?: string): void {
    res.status(error ? 401 : 200).set({ 'Cache-Control': 'no-store', 'X-Frame-Options': 'DENY', 'Content-Type': 'text/html; charset=utf-8' }).send(
      `<!doctype html><html lang="es"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Conectar MiaPitza</title></head>` +
      `<body style="font-family:sans-serif;max-width:24rem;margin:3rem auto;padding:0 1rem"><h1>Conectar con MiaPitza</h1>` +
      (error ? `<p style="color:#b00020">${esc(error)}</p>` : '') +
      `<form method="post" action="/authorize/consent"><input type="hidden" name="req" value="${esc(reqId)}">` +
      `<p><label>Contraseña<br><input type="password" name="password" autofocus required></label></p>` +
      `<p><label><input type="checkbox" name="decide" value="1"> Proponer decisiones</label></p>` +
      `<button type="submit">Autorizar</button></form></body></html>`
    );
  }

  /** POST /authorize/consent */
  consent(body: any, res: Response): void {
    const id = typeof body?.req === 'string' ? body.req : '';
    const p = this.pending.get(id);
    if (!p || p.expires < Date.now()) {
      this.pending.delete(id);
      res.status(400).type('text/plain').send('Solicitud expirada o inválida. Vuelve a iniciar la conexión.');
      return;
    }
    const given = Buffer.from(sha(String(body?.password ?? '')));
    const wanted = Buffer.from(sha(this.opts.password));
    if (!crypto.timingSafeEqual(given, wanted)) {
      logEvent('consent_wrong_password', { client_id: p.clientId });
      if (++p.attempts >= MAX_CONSENT_ATTEMPTS) {
        this.pending.delete(id);
        res.status(400).type('text/plain').send('Demasiados intentos. Vuelve a iniciar la conexión.');
        return;
      }
      this.renderConsent(res, id, 'Contraseña incorrecta');
      return;
    }
    this.pending.delete(id);
    const scopes = body?.decide ? p.scopes : p.scopes.filter(s => s !== DECIDE_SCOPE);
    const code = newToken();
    this.codes.set(sha(code), { clientId: p.clientId, redirectUri: p.redirectUri, codeChallenge: p.codeChallenge, scopes, resource: p.resource, expires: Date.now() + CODE_TTL_MS });
    const target = new URL(p.redirectUri);
    target.searchParams.set('code', code);
    if (p.state !== undefined) target.searchParams.set('state', p.state);
    logEvent('consent_ok', { client_id: p.clientId, scopes });
    res.redirect(302, target.toString());
  }

  private liveCode(client: OAuthClientInformationFull, code: string): CodeRec {
    const rec = this.codes.get(sha(code));
    if (!rec || rec.expires < Date.now() || rec.clientId !== client.client_id) throw new InvalidGrantError('Código inválido o expirado');
    return rec;
  }

  async challengeForAuthorizationCode(client: OAuthClientInformationFull, code: string): Promise<string> {
    return this.liveCode(client, code).codeChallenge;
  }

  async exchangeAuthorizationCode(client: OAuthClientInformationFull, code: string, _verifier?: string, redirectUri?: string, resource?: URL): Promise<OAuthTokens> {
    const rec = this.liveCode(client, code);
    this.codes.delete(sha(code)); // un solo uso, aunque falle la comparación
    if (redirectUri !== undefined && redirectUri !== rec.redirectUri) throw new InvalidGrantError('redirect_uri no coincide');
    if (resource !== undefined && resource.href !== rec.resource) throw new InvalidGrantError('resource no coincide');
    return this.issue(client.client_id, rec.scopes, rec.resource);
  }

  private issue(clientId: string, scopes: string[], resource?: string): OAuthTokens {
    const access = newToken();
    const refresh = newToken();
    const now = Date.now();
    this.upd<AccessRec>('access', m => { m[sha(access)] = { clientId, scopes, resource, expires: now + ACCESS_TTL_S * 1000 }; });
    this.upd<RefreshRec>('refresh', m => { m[sha(refresh)] = { clientId, scopes, resource, expires: now + REFRESH_TTL_S * 1000 }; });
    return { access_token: access, token_type: 'Bearer', expires_in: ACCESS_TTL_S, refresh_token: refresh, scope: scopes.join(' ') };
  }

  async exchangeRefreshToken(client: OAuthClientInformationFull, refreshToken: string, scopes?: string[], resource?: URL): Promise<OAuthTokens> {
    const h = sha(refreshToken);
    const rec = this.store.get<Record<string, RefreshRec>>('refresh')?.[h];
    if (!rec || rec.clientId !== client.client_id) throw new InvalidGrantError('refresh_token inválido');
    if (rec.usedAt) {
      logEvent('refresh_reuse', { client_id: client.client_id, first_used_at: new Date(rec.usedAt).toISOString() });
      throw new InvalidGrantError('refresh_token ya usado');
    }
    if (rec.expires < Date.now()) throw new InvalidGrantError('refresh_token expirado');
    if (resource !== undefined && rec.resource !== undefined && resource.href !== rec.resource) throw new InvalidGrantError('resource no coincide');
    if (scopes?.some(s => !rec.scopes.includes(s))) throw new InvalidGrantError('scope no permitido');
    this.upd<RefreshRec>('refresh', m => { m[h] = { ...rec, usedAt: Date.now() }; });
    return this.issue(client.client_id, scopes?.length ? scopes : rec.scopes, rec.resource);
  }

  async verifyAccessToken(token: string): Promise<AuthInfo> {
    const rec = this.store.get<Record<string, AccessRec>>('access')?.[sha(token)];
    if (!rec || rec.expires < Date.now()) throw new InvalidTokenError('Token inválido o expirado');
    return {
      token,
      clientId: rec.clientId,
      scopes: rec.scopes,
      expiresAt: Math.floor(rec.expires / 1000),
      resource: rec.resource ? new URL(rec.resource) : undefined,
      extra: { userId: 'spike-owner' },
    };
  }

  async revokeToken(_client: OAuthClientInformationFull, request: { token: string }): Promise<void> {
    const h = sha(request.token);
    this.upd<AccessRec>('access', m => { delete m[h]; });
    this.upd<RefreshRec>('refresh', m => { delete m[h]; });
  }
}
