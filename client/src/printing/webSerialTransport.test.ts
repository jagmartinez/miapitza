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
  const locks = { request: vi.fn(async (_n: string, _o: { signal?: AbortSignal }, cb: () => Promise<unknown>) => cb()) };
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
    expect(e.locks.request).toHaveBeenCalledWith('printer', {}, expect.any(Function));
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

// ---- Ronda de correcciones ----
function stateful(name: string, o: { releaseThrows?: boolean; closeFailsOnce?: boolean; hangWrite?: boolean; noForget?: boolean; connected?: boolean } = {}) {
  const log: string[] = [];
  let isOpen = false;
  let closeFails = o.closeFailsOnce ?? false;
  let relThrows = o.releaseThrows ?? false;
  const port: Record<string, unknown> = {
    name,
    connected: o.connected,
    open: vi.fn(async () => {
      log.push('open');
      if (isOpen) throw Object.assign(new Error('open'), { name: 'InvalidStateError' });
      isOpen = true;
    }),
    close: vi.fn(async () => {
      log.push('close');
      if (closeFails) { closeFails = false; throw new Error('locked'); }
      isOpen = false;
    }),
    writable: {
      getWriter: () => ({
        write: vi.fn((c: Uint8Array) => {
          if (o.hangWrite) return new Promise<void>(() => undefined);
          log.push(`write${c.length}`);
          return Promise.resolve();
        }),
        abort: vi.fn(async () => { log.push('abort'); }),
        releaseLock: vi.fn(() => {
          if (relThrows) { relThrows = false; throw new TypeError('pending'); }
          log.push('releaseLock');
        }),
      }),
    },
  };
  if (!o.noForget) port.forget = vi.fn(async () => { log.push('forget'); });
  return { port, log };
}

describe('correcciones de la revisión', () => {
  it('pair olvida los demás puertos y se usa el nuevo', async () => {
    const oldP = stateful('viejo');
    const newP = stateful('nuevo');
    const ports = [oldP.port, newP.port];
    const e = env(ports);
    e.serial.requestPort = vi.fn(async () => newP.port) as never;
    const t = createWebSerialTransport(e);
    await t.pair();
    expect(oldP.port.forget).toHaveBeenCalled();
    expect(newP.port.forget).not.toHaveBeenCalled();
    await t.send(new Uint8Array(3));
    expect(newP.log).toContain('write3');
    expect(oldP.log).not.toContain('open');
  });

  it('sin forget usa el último puerto emparejado', async () => {
    const oldP = stateful('viejo', { noForget: true });
    const newP = stateful('nuevo', { noForget: true });
    const e = env([oldP.port, newP.port]);
    e.serial.requestPort = vi.fn(async () => newP.port) as never;
    const t = createWebSerialTransport(e);
    await t.pair();
    await t.send(new Uint8Array(3));
    expect(newP.log).toContain('write3');
    expect(oldP.log).toEqual([]);
  });

  it('una escritura colgada se corta por tiempo, libera el bloqueo y cierra', async () => {
    const p = stateful('p', { hangWrite: true });
    const e = env([p.port]);
    const t = createWebSerialTransport({ ...e, timeoutMs: 20 } as never);
    const err = await t.send(new Uint8Array(4)).catch((x) => x);
    expect(err.kind).toBe('timeout');
    expect(p.log).toContain('abort');
    expect(p.log).toContain('close');
  });

  it('si releaseLock falla y close rechaza, el siguiente envío cierra y reabre', async () => {
    const p = stateful('p', { releaseThrows: true, closeFailsOnce: true });
    const t = createWebSerialTransport(env([p.port]));
    await t.send(new Uint8Array(2)).catch(() => undefined);
    p.log.length = 0;
    await t.send(new Uint8Array(2));
    expect(p.log).toContain('write2');
    expect(p.log.indexOf('close')).toBeLessThan(p.log.indexOf('write2'));
  });

  it('isPaired no depende de port.connected', async () => {
    const p = stateful('p', { connected: false });
    expect(await createWebSerialTransport(env([p.port])).isPaired()).toBe(true);
  });

  it('abort() que nunca resuelve no impide rechazar con timeout', async () => {
    const p = stateful('p', { hangWrite: true });
    const orig = (p.port.writable as { getWriter(): Record<string, unknown> }).getWriter;
    (p.port.writable as { getWriter(): unknown }).getWriter = () => ({ ...orig(), abort: () => new Promise(() => undefined) });
    const t = createWebSerialTransport({ ...env([p.port]), timeoutMs: 20, cleanupMs: 20 } as never);
    const err = await t.send(new Uint8Array(4)).catch((x) => x);
    expect(err.kind).toBe('timeout');
  });

  it('un open() tardío tras el corte no cierra el puerto reabierto por otro envío', async () => {
    const p = stateful('p');
    let release: () => void = () => undefined;
    const origOpen = p.port.open as () => Promise<void>;
    let first = true;
    p.port.open = vi.fn(() => {
      if (first) { first = false; return new Promise<void>((r) => { release = r; }); }
      return origOpen();
    });
    const t = createWebSerialTransport({ ...env([p.port]), timeoutMs: 20, cleanupMs: 20 } as never);
    await expect(t.send(new Uint8Array(1))).rejects.toMatchObject({ kind: 'timeout' });
    await t.send(new Uint8Array(2));
    const before = p.log.length;
    release();
    await new Promise((r) => setTimeout(r, 10));
    expect(p.log.slice(before)).toEqual([]);
  });

  it('trabajo abandonado mientras espera el bloqueo: no abre el puerto ni escribe', async () => {
    const { port, written } = fakePort();
    const e = env([port]);
    let grant: (() => void) | undefined;
    e.locks.request = vi.fn((_n: string, o: { signal?: AbortSignal }, cb: () => Promise<unknown>) =>
      new Promise((resolve, reject) => {
        // Bloqueo en manos de otra pestaña: se concede al llamar grant(), salvo que la señal ya haya abortado.
        o.signal?.addEventListener('abort', () => reject(Object.assign(new Error('aborted'), { name: 'AbortError' })));
        grant = () => { if (!o.signal?.aborted) cb().then(resolve, reject); };
      })) as never;
    const t = createWebSerialTransport(e);
    const ac = new AbortController();
    const onStart = vi.fn();
    const p = t.send(new Uint8Array(10), { signal: ac.signal, onStart });
    ac.abort();
    await expect(p).rejects.toMatchObject({ kind: 'timeout' });
    grant?.();
    await Promise.resolve();
    expect(onStart).not.toHaveBeenCalled();
    expect(port.open).not.toHaveBeenCalled();
    expect(written).toHaveLength(0);
  });

  it('avisa onStart al obtener el bloqueo y pasa la señal a locks.request', async () => {
    const { port } = fakePort();
    const e = env([port]);
    const ac = new AbortController();
    const onStart = vi.fn();
    await createWebSerialTransport(e).send(new Uint8Array(10), { signal: ac.signal, onStart });
    expect(onStart).toHaveBeenCalledTimes(1);
    expect(e.locks.request).toHaveBeenCalledWith('printer', { signal: ac.signal }, expect.any(Function));
  });

  it('si la señal ya abortó cuando llega el bloqueo, no imprime', async () => {
    const { port, written } = fakePort();
    const e = env([port]);
    const ac = new AbortController();
    ac.abort();
    // Un locks que ignora la señal y concede igual: el callback debe negarse.
    e.locks.request = vi.fn(async (_n: string, _o: unknown, cb: () => Promise<unknown>) => cb()) as never;
    await expect(createWebSerialTransport(e).send(new Uint8Array(10), { signal: ac.signal })).rejects.toMatchObject({ kind: 'timeout' });
    expect(port.open).not.toHaveBeenCalled();
    expect(written).toHaveLength(0);
  });

  it('forgetAll olvida el permiso de todos los puertos (quitar impresora)', async () => {
    const a = fakePort();
    const b = fakePort();
    const fa = vi.fn(async () => undefined);
    const fb = vi.fn(async () => { throw new Error('ya olvidado'); });
    Object.assign(a.port, { forget: fa });
    Object.assign(b.port, { forget: fb });
    await createWebSerialTransport(env([a.port, b.port])).forgetAll();
    expect(fa).toHaveBeenCalledTimes(1);
    expect(fb).toHaveBeenCalledTimes(1);
  });
});
