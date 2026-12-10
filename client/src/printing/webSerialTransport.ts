import { PrinterError, type PrinterTransport } from './transport';

const CHUNK = 512;
const BAUD_RATE = 9600;

interface SerialWriter {
  write(chunk: Uint8Array): Promise<void>;
  releaseLock(): void;
  abort?(): Promise<void>;
}
interface SerialPortLike {
  open(o: { baudRate: number }): Promise<void>;
  close(): Promise<void>;
  writable: { getWriter(): SerialWriter } | null;
  forget?(): Promise<void>;
  /** Chrome lo expone en puertos Bluetooth; false = dispositivo ausente. */
  connected?: boolean;
}
interface SerialLike {
  getPorts(): Promise<SerialPortLike[]>;
  requestPort(): Promise<SerialPortLike>;
}
interface LocksLike {
  request<T>(name: string, options: { signal?: AbortSignal }, cb: () => Promise<T>): Promise<T>;
}
export interface WebSerialEnv {
  serial?: SerialLike;
  locks?: LocksLike;
  /** Tope por envío, menor que el de la cola (15 s). */
  timeoutMs?: number;
  /** Tope de cada paso de limpieza (abort/close) tras un fallo. */
  cleanupMs?: number;
}

export type WebSerialTransport = PrinterTransport & { pair(): Promise<void>; isPaired(): Promise<boolean>; forgetAll(): Promise<void> };

function browserEnv(): WebSerialEnv {
  const nav = typeof navigator === 'undefined' ? undefined : (navigator as unknown as Record<string, unknown>);
  return { serial: nav?.serial as SerialLike | undefined, locks: nav?.locks as LocksLike | undefined };
}

interface Ctx { aborted: boolean; cleaned: boolean; port?: SerialPortLike; writer?: SerialWriter }

const errName = (e: unknown) => (e && typeof e === 'object' && 'name' in e ? String((e as { name: unknown }).name) : '');

export function createWebSerialTransport(env?: WebSerialEnv): WebSerialTransport {
  // Sin argumento se lee `navigator` en cada llamada (el permiso puede cambiar con la sesión).
  const get = () => env ?? browserEnv();
  const timeoutMs = env?.timeoutMs ?? 12000;
  const cleanupMs = env?.cleanupMs ?? 2000;
  let lastPaired: SerialPortLike | undefined;
  let dirty: SerialPortLike | undefined;

  async function firstPort(serial: SerialLike): Promise<SerialPortLike> {
    const ports = await serial.getPorts();
    const port = (lastPaired && ports.includes(lastPaired) ? lastPaired : undefined) ?? ports[0];
    if (!port) throw new PrinterError('not-configured');
    return port;
  }

  async function openPort(port: SerialPortLike): Promise<void> {
    if (dirty === port) {
      // Un envío anterior no pudo liberar el puerto: se cierra antes de abrir.
      await port.close().catch(() => undefined);
      dirty = undefined;
    }
    try {
      await port.open({ baudRate: BAUD_RATE });
    } catch (e) {
      if (errName(e) === 'InvalidStateError') {
        // El puerto quedó abierto (trabajo anterior colgado): se cierra y se reabre.
        await port.close().catch(() => undefined);
        await port.open({ baudRate: BAUD_RATE });
        return;
      }
      throw e;
    }
  }

  /** Espera `p` a lo sumo cleanupMs; devuelve false si venció o falló. */
  async function bounded(p: Promise<void> | undefined): Promise<boolean> {
    if (!p) return true;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const limit = new Promise<boolean>((r) => { timer = setTimeout(() => r(false), cleanupMs); });
    try {
      return await Promise.race([p.then(() => true, () => false), limit]);
    } finally {
      clearTimeout(timer);
    }
  }

  async function cleanup(port: SerialPortLike, writer: SerialWriter | undefined, failed: boolean, ctx: Ctx): Promise<void> {
    if (ctx.cleaned) return;
    ctx.cleaned = true;
    let bad = false;
    if (writer) {
      if (failed && !(await bounded(writer.abort?.()))) bad = true;
      try { writer.releaseLock(); } catch { bad = true; if (!(await bounded(writer.abort?.()))) bad = true; }
    }
    if (!(await bounded(port.close()))) bad = true;
    if (bad) dirty = port;
  }

  async function write(serial: SerialLike, bytes: Uint8Array, ctx: Ctx): Promise<void> {
    const port = await firstPort(serial);
    ctx.port = port;
    try {
      await openPort(port);
    } catch (e) {
      if (e instanceof PrinterError) throw e;
      throw new PrinterError(errName(e) === 'NetworkError' || errName(e) === 'NotFoundError' ? 'unavailable' : 'io', { cause: e });
    }
    // Un open() que resuelve tarde tras el corte no toca el puerto: ya fue limpiado y puede estar en uso.
    if (ctx.aborted) throw new PrinterError('timeout');
    let writer: SerialWriter | undefined;
    let failed = false;
    try {
      if (!port.writable) throw new PrinterError('io');
      writer = port.writable.getWriter();
      ctx.writer = writer;
      for (let i = 0; i < bytes.length; i += CHUNK) {
        if (ctx.aborted) throw new PrinterError('timeout');
        await writer.write(bytes.subarray(i, i + CHUNK));
      }
    } catch (e) {
      failed = true;
      throw e instanceof PrinterError ? e : new PrinterError('io', { cause: e });
    } finally {
      if (!ctx.aborted) await cleanup(port, writer, failed, ctx);
    }
  }

  /** Corta un envío colgado antes que la cola, para no retener el bloqueo ni escribir tarde. */
  async function timed(serial: SerialLike, bytes: Uint8Array): Promise<void> {
    const ctx: Ctx = { aborted: false, cleaned: false };
    const job = write(serial, bytes, ctx);
    let timer: ReturnType<typeof setTimeout> | undefined;
    const limit = new Promise<never>((_, rej) => { timer = setTimeout(() => rej(new PrinterError('timeout')), timeoutMs); });
    try {
      await Promise.race([job, limit]);
    } catch (e) {
      if (e instanceof PrinterError && e.kind === 'timeout' && !ctx.aborted) {
        ctx.aborted = true;
        job.catch(() => undefined);
        if (ctx.port) await cleanup(ctx.port, ctx.writer, true, ctx);
      }
      throw e;
    } finally {
      clearTimeout(timer);
    }
  }

  return {
    isSupported: () => Boolean(get().serial),

    async send(bytes, opts) {
      const { serial, locks } = get();
      if (!serial) throw new PrinterError('unsupported');
      const signal = opts?.signal;
      const run = async () => {
        // La cola ya abandonó el trabajo mientras esperaba el bloqueo: no se imprime.
        if (signal?.aborted) throw new PrinterError('timeout');
        opts?.onStart?.();
        await timed(serial, bytes);
      };
      if (!locks) return run();
      try {
        await locks.request('printer', signal ? { signal } : {}, run);
      } catch (e) {
        if (errName(e) === 'AbortError') throw new PrinterError('timeout', { cause: e });
        throw e;
      }
    },

    async pair() {
      const { serial } = get();
      if (!serial) throw new PrinterError('unsupported');
      let port: SerialPortLike;
      try {
        port = await serial.requestPort();
      } catch (e) {
        // Cancelar el selector no es un error.
        if (errName(e) === 'NotFoundError') return;
        if (errName(e) === 'SecurityError' || errName(e) === 'NotAllowedError') throw new PrinterError('permission', { cause: e });
        throw new PrinterError('io', { cause: e });
      }
      lastPaired = port;
      // Cambiar de impresora: se olvidan los permisos de las demás.
      for (const other of await serial.getPorts()) {
        if (other !== port && typeof other.forget === 'function') await other.forget().catch(() => undefined);
      }
    },

    /** Olvida el permiso de todos los puertos (quitar impresora). Errores ignorados. */
    async forgetAll() {
      const { serial } = get();
      if (!serial) return;
      lastPaired = undefined;
      dirty = undefined;
      const ports = await serial.getPorts().catch(() => [] as SerialPortLike[]);
      for (const p of ports) if (typeof p.forget === 'function') await p.forget().catch(() => undefined);
    },

    async isPaired() {
      const { serial } = get();
      if (!serial) return false;
      try {
        // `connected` no sirve: un puerto Bluetooth inactivo puede reportar false.
        return (await serial.getPorts()).length > 0;
      } catch {
        return false;
      }
    },
  };
}
