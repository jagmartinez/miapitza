import fs from 'node:fs';
import path from 'node:path';
import { EventEmitter } from 'node:events';
import { SpikeStore } from '../src/store';
import { bootProbe, installShutdown } from '../src/boot';
import { tmpFile } from './helpers';

let logSpy: jest.SpyInstance;
const logged = () => logSpy.mock.calls.map(c => { try { return JSON.parse(c[0]); } catch { return {}; } });
beforeEach(() => { logSpy = jest.spyOn(console, 'log').mockImplementation(() => {}); });
afterEach(() => jest.restoreAllMocks());

test('bootProbe writes bootAt and logs arranque with counts', () => {
  const file = tmpFile();
  const s = new SpikeStore(file);
  s.set('clients', { a: {}, b: {} });
  s.set('eventSubscriptions', { x: {} });
  s.set('refresh', { r1: {}, r2: {}, r3: {} });
  s.set('cimdClients', { 'https://c.example.com/m.json': {} });
  bootProbe(s);
  const again = new SpikeStore(file);
  expect(typeof again.get('bootAt')).toBe('string');
  expect(logged().find(l => l.event === 'arranque')).toMatchObject({ clientes: 2, clientes_cimd: 1, suscripciones: 1, tokens: 3 });
});

test('bootProbe throws loudly when the data dir is not writable', () => {
  const dir = path.dirname(tmpFile());
  const asFile = path.join(dir, 'soy-archivo');
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(asFile, 'x');
  const s = new SpikeStore(path.join(asFile, 'state.json'));
  jest.spyOn(console, 'error').mockImplementation(() => {});
  expect(() => bootProbe(s)).toThrow();
});

test('installShutdown closes the server, stops the sweep and exits 0 on SIGTERM', () => {
  const proc = new EventEmitter() as any;
  proc.exit = jest.fn();
  const server = { close: jest.fn((cb?: () => void) => cb?.()), closeAllConnections: jest.fn() };
  const stop = jest.fn();
  installShutdown(server as any, stop, proc);
  proc.emit('SIGTERM');
  expect(stop).toHaveBeenCalled();
  expect(server.close).toHaveBeenCalled();
  expect(server.closeAllConnections).toHaveBeenCalled();
  expect(proc.exit).toHaveBeenCalledWith(0);
  expect(logged().find(l => l.event === 'apagado')).toMatchObject({ signal: 'SIGTERM' });
});
