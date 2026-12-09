import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import request from 'supertest';
import type { Express } from 'express';

export const REDIRECT = 'https://chatgpt.com/connector/oauth/cb';
export const BASE = 'https://spike.example.com';
export const RESOURCE = BASE + '/mcp';
export const PASSWORD = 'pw-ok';

export const tmpFile = () => path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'dot-spike-')), 'state.json');

export async function registerClient(app: Express) {
  const r = await request(app).post('/register').send({ redirect_uris: [REDIRECT], token_endpoint_auth_method: 'none', client_name: 'test' });
  expect(r.status).toBe(201);
  return r.body.client_id as string;
}

export async function authorizeViaHttp(app: Express, password: string, clientId?: string, extra: { decide?: boolean } = {}) {
  clientId ??= await registerClient(app);
  const verifier = crypto.randomBytes(32).toString('base64url');
  const challenge = crypto.createHash('sha256').update(verifier).digest('base64url');
  const page = await request(app).get('/authorize').query({
    response_type: 'code', client_id: clientId, redirect_uri: REDIRECT, code_challenge: challenge,
    code_challenge_method: 'S256', state: 'st1', resource: RESOURCE, scope: 'dot:read dot:hr.decide',
  });
  expect(page.status).toBe(200);
  const reqId = /name="req" value="([^"]+)"/.exec(page.text)![1];
  const consent = () => request(app).post('/authorize/consent').type('form').send({ req: reqId, password, ...(extra.decide ? { decide: '1' } : {}) });
  const res = await consent();
  const loc = res.headers.location ? new URL(res.headers.location) : undefined;
  return { clientId, verifier, challenge, reqId, consent, res, code: loc?.searchParams.get('code') ?? undefined, state: loc?.searchParams.get('state') };
}

export const tokenReq = (app: Express, body: Record<string, string>) => request(app).post('/token').type('form').send(body);
export const codeBody = (a: { clientId: string; code?: string; verifier: string }, over: Record<string, string> = {}) => ({
  grant_type: 'authorization_code', client_id: a.clientId, code: a.code!, code_verifier: a.verifier, redirect_uri: REDIRECT, resource: RESOURCE, ...over,
});
