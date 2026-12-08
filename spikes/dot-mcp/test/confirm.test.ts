import crypto from 'node:crypto';
import request from 'supertest';
import { SpikeStore } from '../src/store';
import { createApp } from '../src/app';
import { createConfirmation } from '../src/confirm';
import { tmpFile, BASE, PASSWORD } from './helpers';

let logSpy: jest.SpyInstance;
const logged = () => logSpy.mock.calls.map(c => { try { return JSON.parse(c[0]); } catch { return {}; } });

beforeEach(() => { logSpy = jest.spyOn(console, 'log').mockImplementation(() => {}); });
afterEach(() => { jest.restoreAllMocks(); });

function setup() {
  const store = new SpikeStore(tmpFile());
  const app = createApp({ store, password: PASSWORD, baseUrl: BASE });
  const c = createConfirmation(store, 'Aprobar 90 min de horas extra a Persona de Prueba');
  return { store, app, ...c, url: new URL(c.url, BASE).pathname };
}

test('createConfirmation returns a 43-char base64url token', () => {
  const { token, url } = setup();
  expect(token).toMatch(/^[A-Za-z0-9_-]{43}$/);
  expect(url).toBe(`/confirmar/${token}`);
});

test('GET /confirmar/:token does not consume; POST Confirmar consumes once', async () => {
  const { app, url } = setup();
  await request(app).get(url).expect(200);
  await request(app).get(url).expect(200);
  await request(app).post(url).send('accion=confirmar').expect(200);
  await request(app).post(url).send('accion=confirmar').expect(410);
});

test('confirmation page is Spanish HTML with frame-ancestors none and Confirmar/Cancelar buttons', async () => {
  const { app, url } = setup();
  const r = await request(app).get(url).expect(200);
  expect(r.headers['content-type']).toContain('text/html');
  expect(r.headers['content-security-policy']).toContain("frame-ancestors 'none'");
  expect(r.text).toContain('lang="es"');
  expect(r.text).toContain('Aprobar 90 min de horas extra a Persona de Prueba');
  expect(r.text).toMatch(/<form method="post"/);
  expect(r.text).toContain('value="confirmar"');
  expect(r.text).toContain('value="cancelar"');
});

test('POST records date and user-agent', async () => {
  const { app, url, store } = setup();
  await request(app).post(url).set('user-agent', 'Navegador/1.0').send('accion=confirmar').expect(200);
  const recs = Object.values(store.get<Record<string, any>>('confirmations')!);
  expect(recs[0]).toMatchObject({ estado: 'confirmada', userAgent: 'Navegador/1.0', decididaEn: expect.any(String) });
  expect(logged().find(l => l.event === 'confirmacion_decidida')).toMatchObject({ estado: 'confirmada', userAgent: 'Navegador/1.0' });
});

test('Cancelar also consumes the token', async () => {
  const { app, url } = setup();
  await request(app).post(url).send('accion=cancelar').expect(200);
  await request(app).post(url).send('accion=confirmar').expect(410);
});

test('expired token (24 h) answers 410; unknown token 404', async () => {
  const { app, url } = setup();
  const now = Date.now();
  jest.spyOn(Date, 'now').mockReturnValue(now + 24 * 3600_000 + 1000);
  await request(app).get(url).expect(410);
  await request(app).post(url).send('accion=confirmar').expect(410);
  await request(app).get('/confirmar/' + 'x'.repeat(43)).expect(404);
});

test('request log redacts the confirmation token from the path', async () => {
  const { app, url, token } = setup();
  await request(app).get(url).expect(200);
  await request(app).post(url).send('accion=confirmar').expect(200);
  const reqs = logged().filter(l => l.event === 'request' && String(l.path).startsWith('/confirmar'));
  expect(reqs).toHaveLength(2);
  for (const l of reqs) expect(l).toMatchObject({ path: '/confirmar/:token', ref: crypto.createHash('sha256').update(token).digest('hex').slice(0, 12) });
  for (const c of logSpy.mock.calls) expect(String(c[0])).not.toContain(token);
});

test('createConfirmation prunes expired confirmations', () => {
  const store = new SpikeStore(tmpFile());
  createConfirmation(store, 'vieja');
  const now = Date.now();
  jest.spyOn(Date, 'now').mockReturnValue(now + 24 * 3600_000 + 1000);
  createConfirmation(store, 'nueva');
  const recs = Object.values(store.get<Record<string, any>>('confirmations')!);
  expect(recs.map(r => r.summary)).toEqual(['nueva']);
});

test('request log redacts the token even with a differently-cased path', async () => {
  const { app, token } = setup();
  await request(app).get('/Confirmar/' + token).expect(200);
  const reqs = logged().filter(l => l.event === 'request');
  expect(reqs.pop()).toMatchObject({ path: '/confirmar/:token' });
  for (const c of logSpy.mock.calls) expect(String(c[0])).not.toContain(token);
});
