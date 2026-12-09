import { describe, expect, it, vi } from 'vitest';
import { createWebSerialTransport, type WebSerialEnv } from './webSerialTransport';
import { PrinterError } from './transport';

function fakePort(opts: { openFails?: Error[]; writeFails?: Error } = {}) {
  const calls: string[] = [];
  const written: Uint8Array[] = [];
  const openFails = [...(opts.openFails ?? [])];
  const port = {
    open: vi.fn(async () => {
      calls.push('open');
      const e = openFails.shift();
      if (e) throw e;
    }),
    close: vi.fn(async () => { calls.push('close'); }),
    writable: {
      getWriter: () => ({
        write: vi.fn(async (c: Uint8Array) => {
          if (opts.writeFails) throw opts.writeFails;
          calls.push('write');
          written.push(c);
        }),
        releaseLock: vi.fn(() => { calls.push('releaseLock'); }),
      }),
    },
  };
  return { port, calls, written };
}

function env(ports: unknown[]) {
  const serial = { getPorts: vi.fn(async () => ports), requestPort: vi.fn(async () => ports[0]) };
  const locks = { request: vi.fn(async (_n: string, cb: () => Promise<unknown>) => cb()) };
  return { serial, locks } as unknown as WebSerialEnv & { serial: typeof serial; locks: typeof locks };
}

describe('createWebSerialTransport', () => {
  it('escribe en trozos de 512 y cierra el puerto', async () => {
    const { port, calls, written } = fakePort();
    const e = env([port]);
    const t = createWebSerialTransport(e);
    await t.send(new Uint8Array(1200));
    expect(port.open).toHaveBeenCalledWith({ baudRate: 9600 });
    expect(written.map((w) => w.length)).toEqual([512, 512, 176]);
    expect(calls.slice(-2)).toEqual(['releaseLock', 'close']);
    expect(e.locks.request).toHaveBeenCalledWith('printer', expect.any(Function));
  });

  it('libera y cierra tras un error de escritura', async () => {
    const { port, calls } = fakePort({ writeFails: new Error('boom') });
    const t = createWebSerialTransport(env([port]));
    await expect(t.send(new Uint8Array(10))).rejects.toMatchObject({ name: 'PrinterError', kind: 'io' });
    expect(calls.slice(-2)).toEqual(['releaseLock', 'close']);
  });

  it('recupera un puerto que ya estaba abierto', async () => {
    const invalid = Object.assign(new Error('open'), { name: 'InvalidStateError' });
    const { port, calls, written } = fakePort({ openFails: [invalid] });
    const t = createWebSerialTransport(env([port]));
    await t.send(new Uint8Array(5));
    expect(calls.slice(0, 3)).toEqual(['open', 'close', 'open']);
    expect(written).toHaveLength(1);
  });

  it('sin puerto emparejado lanza not-configured', async () => {
    const t = createWebSerialTransport(env([]));
    const err = await t.send(new Uint8Array(1)).catch((e) => e);
    expect(err).toBeInstanceOf(PrinterError);
    expect(err.kind).toBe('not-configured');
    expect(err.message).toBe('Vuelve a emparejar la impresora');
    expect(await t.isPaired()).toBe(false);
  });

  it('sin navigator.serial isSupported es false', () => {
    expect(createWebSerialTransport({ serial: undefined, locks: undefined }).isSupported()).toBe(false);
    expect(createWebSerialTransport(env([])).isSupported()).toBe(true);
  });

  it('pair solicita el puerto', async () => {
    const { port } = fakePort();
    const e = env([port]);
    await createWebSerialTransport(e).pair();
    expect(e.serial.requestPort).toHaveBeenCalled();
  });
});
