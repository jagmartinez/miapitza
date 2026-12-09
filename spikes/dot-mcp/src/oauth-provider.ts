import crypto from 'node:crypto';
import type { Response } from 'express';
import type { OAuthServerProvider, AuthorizationParams } from '@modelcontextprotocol/sdk/server/auth/provider.js';
import type { OAuthRegisteredClientsStore } from '@modelcontextprotocol/sdk/server/auth/clients.js';
import type { AuthInfo } from '@modelcontextprotocol/sdk/server/auth/types.js';
import { InvalidGrantError, InvalidTokenError } from '@modelcontextprotocol/sdk/server/auth/errors.js';
import type { OAuthClientInformationFull, OAuthTokens } from '@modelcontextprotocol/sdk/shared/auth.js';
import { SpikeStore } from './store';
import { logEvent } from './request-log';
import { readCapped } from './http-util';

export const ACCESS_TTL_S = 3600;
export const REFRESH_TTL_S = 30 * 24 * 3600;
export const CODE_TTL_MS = 60_000;
export const CONSENT_TTL_MS = 10 * 60_000;
const MAX_CONSENT_ATTEMPTS = 5;
const CIMD_MAX_BYTES = 5 * 1024;
const CIMD_TTL_MS = 10 * 60_000;
const SUPPORTED_SCOPES = ['dot:read', 'dot:hr.decide'];
const DECIDE_SCOPE = 'dot:hr.decide';
const CIMD_KEY = 'cimdClients';

const newToken = () => crypto.randomBytes(32).toString('base64url');
const sha = (t: string) => crypto.createHash('sha256').update(t).digest('hex');
const esc = (s: string) => s.replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]!));

interface Pending { clientId: string; clientName?: string; redirectUri: string; codeChallenge: string; scopesPedidos?: string[]; scopes: string[]; resource?: string; state?: string; expires: number; attempts: number }
/** `usedAt` deja una lápida hasta que vence, para distinguir "código usado" de "código inválido" en el log. */
interface CodeRec { clientId: string; redirectUri: string; codeChallenge: string; scopes: string[]; resource?: string; expires: number; usedAt?: number }
interface CimdRec { client: OAuthClientInformationFull; fetchedAt: number }
interface AccessRec { clientId: string; scopes: string[]; resource?: string; expires: number }
interface RefreshRec { clientId: string; scopes: string[]; resource?: string; expires: number; usedAt?: number }

export class SpikeOAuthProvider implements OAuthServerProvider {
  private pending = new Map<string, Pending>();
  private codes = new Map<string, CodeRec>();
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
    // CIMD: el client_id es la URL de un documento de metadatos del cliente. Se guarda en el store
    // (sobrevive reinicios); fresco 10 min; si la descarga falla se sirve la copia vieja.
    const cached = this.store.get<Record<string, CimdRec>>(CIMD_KEY)?.[id];
    if (cached && cached.fetchedAt + CIMD_TTL_MS > Date.now()) return cached.client;
    let text: string;
    try {
      const r = await fetch(id, { signal: AbortSignal.timeout(5000), redirect: 'error', headers: { accept: 'application/json' } });
      if (!r.ok) throw new Error(`HTTP ${r.status}`);
      text = await readCapped(r, CIMD_MAX_BYTES);
    } catch (e) {
      if (cached) {
        logEvent('cimd_stale', { client_id: id, error: String(e), fetchedAt: new Date(cached.fetchedAt).toISOString() });
        return cached.client;
      }
      logEvent('cimd_error', { client_id: id, error: String(e) });
      return undefined;
    }
    // Un documento descargado pero inválido no se reemplaza por la copia vieja: se rechaza.
    try {
      const doc: any = JSON.parse(text);
      logEvent('cimd_fetched', { client_id: id, doc: text.length > 2048 ? text.slice(0, 2048) + '…' : text });
      if (doc.client_id !== id) throw new Error('client_id del documento no coincide');
      if (!Array.isArray(doc.redirect_uris) || !doc.redirect_uris.length) throw new Error('sin redirect_uris');
      const client = {
        client_id: id, redirect_uris: doc.redirect_uris, token_endpoint_auth_method: 'none',
        ...(typeof doc.client_name === 'string' ? { client_name: doc.client_name } : {}),
      } as OAuthClientInformationFull;
      this.upd<CimdRec>(CIMD_KEY, m => { m[id] = { client, fetchedAt: Date.now() }; });
      return client;
    } catch (e) {
      logEvent('cimd_error', { client_id: id, error: String(e) });
      return undefined;
    }
  }

  /** Registra la causa de un invalid_grant de /token (sin valores de códigos ni tokens) y devuelve el error. */
  private rechazo(causa: string, grant_type: string, client_id: string, msg: string): InvalidGrantError {
    logEvent('token_rechazado', { causa, grant_type, client_id });
    return new InvalidGrantError(msg);
  }

  private upd<T>(key: string, fn: (m: Record<string, T>) => void): void {
    const m = { ...(this.store.get<Record<string, T>>(key) ?? {}) };
    fn(m);
    this.store.set(key, m);
  }

  async authorize(client: OAuthClientInformationFull, params: AuthorizationParams, res: Response): Promise<void> {
    const now = Date.now();
    for (const [k, v] of this.pending) if (v.expires < now) this.pending.delete(k);
    for (const [k, v] of this.codes) if (v.expires < now) this.codes.delete(k);
    // Sin scopes pedidos se parte de todos los soportados (la casilla sigue decidiendo dot:hr.decide);
    // si pidió solo scopes desconocidos, queda dot:read.
    const pedidos = params.scopes ?? [];
    const scopes = pedidos.length ? pedidos.filter(x => SUPPORTED_SCOPES.includes(x)) : [...SUPPORTED_SCOPES];
    const id = newToken();
    this.pending.set(id, {
      clientId: client.client_id,
      clientName: client.client_name,
      redirectUri: params.redirectUri,
      codeChallenge: params.codeChallenge,
      scopesPedidos: params.scopes,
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
    const p = this.pending.get(reqId);
    let host = '';
    try { host = p ? new URL(p.redirectUri).host : ''; } catch { /* redirect_uri ya validada por el SDK */ }
    const quien = p
      ? `<p>Aplicación: <strong>${esc(p.clientName ?? '(sin nombre)')}</strong><br><small>${esc(p.clientId)}</small></p>` +
        `<p>Volverá a: <strong>${esc(host)}</strong></p>`
      : '';
    res.status(error ? 401 : 200).set({ 'Cache-Control': 'no-store', 'X-Frame-Options': 'DENY', 'Content-Type': 'text/html; charset=utf-8' }).send(
      `<!doctype html><html lang="es"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Conectar MiaPitza</title></head>` +
      `<body style="font-family:sans-serif;max-width:24rem;margin:3rem auto;padding:0 1rem"><h1>Conectar con MiaPitza</h1>` +
      quien + (error ? `<p style="color:#b00020">${esc(error)}</p>` : '') +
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
    const decide = !!body?.decide;
    const scopes = decide ? p.scopes : p.scopes.filter(s => s !== DECIDE_SCOPE);
    const code = newToken();
    this.codes.set(sha(code), { clientId: p.clientId, redirectUri: p.redirectUri, codeChallenge: p.codeChallenge, scopes, resource: p.resource, expires: Date.now() + CODE_TTL_MS });
    const target = new URL(p.redirectUri);
    target.searchParams.set('code', code);
    if (p.state !== undefined) target.searchParams.set('state', p.state);
    logEvent('consent_ok', { client_id: p.clientId, scopes_pedidos: p.scopesPedidos ?? null, decide_marcado: decide, scopes_otorgados: scopes });
    res.redirect(302, target.toString());
  }

  private liveCode(client: OAuthClientInformationFull, code: string): CodeRec {
    const rec = this.codes.get(sha(code));
    const no = (causa: string) => this.rechazo(causa, 'authorization_code', client.client_id, 'Código inválido o expirado');
    if (!rec || rec.clientId !== client.client_id) throw no('code_invalido');
    if (rec.usedAt) throw no('code_usado');
    if (rec.expires < Date.now()) throw no('code_expirado');
    return rec;
  }

  async challengeForAuthorizationCode(client: OAuthClientInformationFull, code: string): Promise<string> {
    return this.liveCode(client, code).codeChallenge;
  }

  async exchangeAuthorizationCode(client: OAuthClientInformationFull, code: string, _verifier?: string, redirectUri?: string, resource?: URL): Promise<OAuthTokens> {
    const rec = this.liveCode(client, code);
    rec.usedAt = Date.now(); // un solo uso, aunque falle la comparación
    const no = (causa: string, msg: string) => this.rechazo(causa, 'authorization_code', client.client_id, msg);
    if (redirectUri !== undefined && redirectUri !== rec.redirectUri) throw no('redirect_mismatch', 'redirect_uri no coincide');
    if (resource !== undefined && resource.href !== rec.resource) throw no('resource_mismatch', 'resource no coincide');
    logEvent('token_ok', { grant_type: 'authorization_code', client_id: client.client_id, scopes: rec.scopes });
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
    const no = (causa: string, msg: string) => this.rechazo(causa, 'refresh_token', client.client_id, msg);
    if (!rec || rec.clientId !== client.client_id) throw no('refresh_invalido', 'refresh_token inválido');
    if (rec.usedAt) {
      logEvent('refresh_reuse', { client_id: client.client_id, first_used_at: new Date(rec.usedAt).toISOString() });
      throw no('refresh_usado', 'refresh_token ya usado');
    }
    if (rec.expires < Date.now()) throw no('refresh_expirado', 'refresh_token expirado');
    if (resource !== undefined && rec.resource !== undefined && resource.href !== rec.resource) throw no('resource_mismatch', 'resource no coincide');
    if (scopes?.some(s => !rec.scopes.includes(s))) throw no('scope_no_permitido', 'scope no permitido');
    this.upd<RefreshRec>('refresh', m => { m[h] = { ...rec, usedAt: Date.now() }; });
    const granted = scopes?.length ? scopes : rec.scopes;
    logEvent('token_ok', { grant_type: 'refresh_token', client_id: client.client_id, scopes: granted });
    return this.issue(client.client_id, granted, rec.resource);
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
