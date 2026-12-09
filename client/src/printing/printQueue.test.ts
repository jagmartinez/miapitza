import { describe, it, expect, vi, afterEach } from 'vitest';
import { createPrintQueue } from './printQueue';
import { PrinterError, printerErrorMessage, type PrinterTransport } from './transport';

afterEach(() => vi.useRealTimers());
const bytes = new Uint8Array([1]);

describe('printQueue', () => {
  it('serializa envíos simultáneos', async () => {
    const log: string[] = [];
    let n = 0;
    const transport: PrinterTransport = {
      isSupported: () => true,
      send: async () => {
        const id = ++n;
        log.push(`start${id}`);
        await new Promise((r) => setTimeout(r, 5));
        log.push(`end${id}`);
      },
    };
    const q = createPrintQueue(transport);
    await Promise.all([q.run(bytes), q.run(bytes)]);
    expect(log).toEqual(['start1', 'end1', 'start2', 'end2']);
  });

  it('la espera del bloqueo no cuenta: el tiempo corre desde onStart', async () => {
    vi.useFakeTimers();
    const transport: PrinterTransport = {
      isSupported: () => true,
      send: async (_b, opts) => {
        await new Promise((r) => setTimeout(r, 10_000)); // espera del bloqueo de otra pestaña
        opts?.onStart?.();
        await new Promise((r) => setTimeout(r, 10_000)); // envío real
      },
    };
    const q = createPrintQueue(transport);
    let settled: string | undefined;
    const p = q.run(bytes).then(() => { settled = 'ok'; }, (e) => { settled = e.kind; });
    await vi.advanceTimersByTimeAsync(20_000);
    await p;
    expect(settled).toBe('ok');
  });

  it('vence sin empezar: la señal se aborta y un inicio tardío no imprime', async () => {
    vi.useFakeTimers();
    let signal: AbortSignal | undefined;
    const printed = vi.fn();
    const transport: PrinterTransport = {
      isSupported: () => true,
      send: async (_b, opts) => {
        signal = opts?.signal;
        await new Promise((r) => setTimeout(r, 20_000)); // el bloqueo llega tarde
        if (opts?.signal?.aborted) throw new PrinterError('timeout');
        opts?.onStart?.();
        printed();
      },
    };
    const q = createPrintQueue(transport);
    const p = q.run(bytes);
    const assertion = expect(p).rejects.toMatchObject({ kind: 'timeout' });
    await vi.advanceTimersByTimeAsync(15_000);
    await assertion;
    expect(signal?.aborted).toBe(true);
    await vi.advanceTimersByTimeAsync(10_000);
    expect(printed).not.toHaveBeenCalled();
  });

  it('timeout a los 15 s', async () => {
    vi.useFakeTimers();
    const transport: PrinterTransport = { isSupported: () => true, send: () => new Promise(() => {}) };
    const q = createPrintQueue(transport);
    const p = q.run(bytes);
    const assertion = expect(p).rejects.toMatchObject({ kind: 'timeout' });
    await vi.advanceTimersByTimeAsync(15000);
    await assertion;
    await vi.advanceTimersByTimeAsync(15000); // tope de 30 s
    expect(vi.getTimerCount()).toBe(0);
  });

  it('timeout no reintenta y bloquea el siguiente hasta que send termine', async () => {
    vi.useFakeTimers();
    let release!: () => void;
    const send = vi
      .fn()
      .mockImplementationOnce(() => new Promise<void>((r) => { release = r; }))
      .mockResolvedValue(undefined);
    const q = createPrintQueue({ isSupported: () => true, send });
    const first = q.run(bytes);
    const firstAssert = expect(first).rejects.toMatchObject({ kind: 'timeout' });
    const second = q.run(bytes);
    await vi.advanceTimersByTimeAsync(15000);
    await firstAssert;
    expect(send).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(10000);
    expect(send).toHaveBeenCalledTimes(1);
    release();
    await second;
    expect(send).toHaveBeenCalledTimes(2);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('send que nunca termina: siguiente trabajo arranca a los 30 s', async () => {
    vi.useFakeTimers();
    const send = vi.fn().mockImplementationOnce(() => new Promise<void>(() => {})).mockResolvedValue(undefined);
    const q = createPrintQueue({ isSupported: () => true, send });
    const first = q.run(bytes);
    const firstAssert = expect(first).rejects.toMatchObject({ kind: 'timeout' });
    const second = q.run(bytes);
    await vi.advanceTimersByTimeAsync(15000);
    await firstAssert;
    await vi.advanceTimersByTimeAsync(14000);
    expect(send).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(1000);
    await second;
    expect(send).toHaveBeenCalledTimes(2);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('limpia el temporizador tras éxito y tras fallo', async () => {
    vi.useFakeTimers();
    const ok = createPrintQueue({ isSupported: () => true, send: async () => {} });
    await ok.run(bytes);
    expect(vi.getTimerCount()).toBe(0);
    const bad = createPrintQueue({ isSupported: () => true, send: async () => { throw new PrinterError('permission'); } });
    await expect(bad.run(bytes)).rejects.toBeDefined();
    expect(vi.getTimerCount()).toBe(0);
  });

  it('io reintenta una vez', async () => {
    const send = vi.fn().mockRejectedValueOnce(new PrinterError('io')).mockResolvedValueOnce(undefined);
    const q = createPrintQueue({ isSupported: () => true, send });
    await q.run(bytes);
    expect(send).toHaveBeenCalledTimes(2);
  });

  it('io falla tras agotar reintentos', async () => {
    const send = vi.fn().mockRejectedValue(new PrinterError('io'));
    const q = createPrintQueue({ isSupported: () => true, send });
    await expect(q.run(bytes)).rejects.toMatchObject({ kind: 'io' });
    expect(send).toHaveBeenCalledTimes(2);
  });

  it('permission no reintenta', async () => {
    const send = vi.fn().mockRejectedValue(new PrinterError('permission'));
    const q = createPrintQueue({ isSupported: () => true, send });
    await expect(q.run(bytes)).rejects.toMatchObject({ kind: 'permission' });
    expect(send).toHaveBeenCalledTimes(1);
  });

  it('un fallo no bloquea el siguiente trabajo', async () => {
    const send = vi.fn().mockRejectedValueOnce(new PrinterError('unsupported')).mockResolvedValueOnce(undefined);
    const q = createPrintQueue({ isSupported: () => true, send });
    await expect(q.run(bytes)).rejects.toBeInstanceOf(PrinterError);
    await q.run(bytes);
    expect(send).toHaveBeenCalledTimes(2);
  });

  it('mensajes en español', () => {
    expect(printerErrorMessage('unavailable')).toBe('Impresora apagada o fuera de alcance');
    expect(printerErrorMessage('timeout')).toBe('La impresora no respondió a tiempo');
  });
});
