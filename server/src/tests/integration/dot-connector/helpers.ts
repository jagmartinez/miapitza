import { expect, jest } from '@jest/globals';
import { generate } from 'otplib';
import crypto from 'node:crypto';
import request from 'supertest';
import type { Express } from 'express';
import { REDIRECT } from './test-app';

/**
 * Ayudas del extremo a extremo del conector dot (porte de
 * `spikes/dot-mcp/test/helpers.ts`) sobre supertest, el formulario real de
 * consentimiento y la API web con sesión por cookie y CSRF double-submit.
 * No es un archivo de prueba.
 */

export { REDIRECT };
export const BASE = 'https://dot.test';
export const RESOURCE = `${BASE}/mcp`;
export const ORIGIN = BASE;

export function pkce() {
    const verifier = crypto.randomBytes(32).toString('base64url');
    const challenge = crypto.createHash('sha256').update(verifier).digest('base64url');
    return { verifier, challenge };
}

export async function registerClient(app: Express, redirectUris: string[] = [REDIRECT]) {
    const r = await request(app)
        .post('/register')
        .send({ redirect_uris: redirectUris, token_endpoint_auth_method: 'none', client_name: 'ChatGPT e2e' });
    return r;
}

export interface ConsentForm { req: string; csrf: string }

export function formOf(text: string): ConsentForm {
    const req = /name="req" value="([^"]+)"/.exec(text)?.[1];
    const csrf = /name="csrf" value="([^"]+)"/.exec(text)?.[1];
    if (!req || !csrf) throw new Error('la página no trae el formulario');
    return { req, csrf };
}

/** GET /authorize con PKCE S256; devuelve el formulario de la página de consentimiento. */
export async function openAuthorize(app: Express, clientId: string, over: Record<string, string> = {}) {
    const p = pkce();
    const res = await request(app).get('/authorize').query({
        response_type: 'code',
        client_id: clientId,
        redirect_uri: REDIRECT,
        code_challenge: p.challenge,
        code_challenge_method: 'S256',
        state: 'st-e2e',
        resource: RESOURCE,
        scope: 'dot:read',
        ...over,
    });
    expect(res.status).toBe(200);
    return { ...p, form: formOf(res.text) };
}

/** POST /authorize/consent como lo envía el navegador (Origin propio). */
export function submitConsent(app: Express, form: ConsentForm, fields: Record<string, string>) {
    return request(app).post('/authorize/consent').type('form').set('Origin', ORIGIN).send({ ...form, ...fields });
}

export function codeFrom(res: { headers: Record<string, string> }): { code: string; state: string | null } {
    const loc = new URL(res.headers.location);
    expect(`${loc.origin}${loc.pathname}`).toBe(REDIRECT);
    // RFC 9207: toda respuesta de autorización lleva el emisor exacto de los metadatos.
    expect(loc.searchParams.get('iss')).toBe(`${BASE}/`);
    const code = loc.searchParams.get('code');
    if (!code) throw new Error('Location sin code');
    return { code, state: loc.searchParams.get('state') };
}

export const tokenReq = (app: Express, body: Record<string, string>) => request(app).post('/token').type('form').send(body);

export const codeBody = (clientId: string, code: string, verifier: string, over: Record<string, string> = {}) => ({
    grant_type: 'authorization_code', client_id: clientId, code, code_verifier: verifier, redirect_uri: REDIRECT, resource: RESOURCE, scope: 'dot:read', ...over,
});

export const refreshBody = (clientId: string, refreshToken: string, over: Record<string, string> = {}) => ({
    grant_type: 'refresh_token', client_id: clientId, refresh_token: refreshToken, resource: RESOURCE, ...over,
});

/**
 * Sesión web con cookie (sin Bearer, para que el CSRF aplique): login exento
 * de CSRF, luego un GET bajo /api fija la cookie `csrf_token` y expone el
 * mismo valor en `X-CSRF-Token`.
 */
export async function webLogin(app: Express, username: string, password: string, twoFactorCode?: string) {
    const agent = request.agent(app);
    const login = await agent.post('/api/auth/login').send({ username, password, ...(twoFactorCode ? { twoFactorCode } : {}) });
    expect(login.status).toBe(200);
    expect(String(login.headers['set-cookie'] ?? '')).toContain('auth_token=');
    const status = await agent.get('/api/dot-connector/status');
    expect(status.status).toBe(200);
    const csrf = status.headers['x-csrf-token'];
    expect(typeof csrf).toBe('string');
    return { agent, csrf: csrf as string };
}

export type WebSession = Awaited<ReturnType<typeof webLogin>>;

export function preAuthorize(s: WebSession, body: Record<string, unknown> = {}, withCsrf = true) {
    const r = s.agent.post('/api/dot-connector/pre-authorizations');
    return (withCsrf ? r.set('X-CSRF-Token', s.csrf) : r).send(body);
}

/**
 * Fija `Date.now` (y con ello el `verify` de otplib del servidor, que toma la
 * época de `Date.now()`); `new Date()` no se toca. Devuelve la función que lo restaura.
 */
export function withClock(ms: number): () => void {
    const spy = jest.spyOn(Date, 'now').mockReturnValue(ms);
    return () => spy.mockRestore();
}

/** Código TOTP de 6 dígitos de `secret` para el instante `epochMs` (por defecto, ahora). */
export function totp(secret: string, epochMs: number = Date.now()): Promise<string> {
    return generate({ secret, epoch: Math.floor(epochMs / 1000) });
}
