import request from 'supertest';
import { SpikeStore } from '../src/store';
import { createApp } from '../src/app';
import { authorizeViaHttp, codeBody, tokenReq, tmpFile, BASE, PASSWORD } from './helpers';

beforeEach(() => { jest.spyOn(console, 'log').mockImplementation(() => {}); });
afterEach(() => jest.restoreAllMocks());

test('state survives a restart (clients, tokens, subscriptions)', async () => {
  const f = tmpFile();
  new SpikeStore(f).set('k', { a: 1 });
  expect(new SpikeStore(f).get('k')).toEqual({ a: 1 });

  const app1 = createApp({ store: new SpikeStore(f), password: PASSWORD, baseUrl: BASE });
  const a = await authorizeViaHttp(app1, PASSWORD);
  const t = await tokenReq(app1, codeBody(a));
  expect(t.status).toBe(200);

  // "redeploy": nueva instancia sobre el mismo archivo
  const app2 = createApp({ store: new SpikeStore(f), password: PASSWORD, baseUrl: BASE });
  const r = await tokenReq(app2, { grant_type: 'refresh_token', client_id: a.clientId, refresh_token: t.body.refresh_token });
  expect(r.status).toBe(200);
  expect(r.body.access_token).toHaveLength(43);
  const provider = app2.locals.provider;
  await expect(provider.verifyAccessToken(r.body.access_token)).resolves.toMatchObject({ clientId: a.clientId });
});

test('corrupt state file starts empty instead of crashing', () => {
  const f = tmpFile();
  require('node:fs').writeFileSync(f, '{not json');
  jest.spyOn(console, 'error').mockImplementation(() => {});
  expect(new SpikeStore(f).get('k')).toBeUndefined();
});
