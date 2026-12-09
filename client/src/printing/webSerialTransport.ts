import { PrinterError, type PrinterTransport } from './transport';

const CHUNK = 512;
const BAUD_RATE = 9600;

interface SerialWriter {
  write(chunk: Uint8Array): Promise<void>;
  releaseLock(): void;
}
interface SerialPortLike {
  open(o: { baudRate: number }): Promise<void>;
  close(): Promise<void>;
  writable: { getWriter(): SerialWriter } | null;
}
interface SerialLike {
  getPorts(): Promise<SerialPortLike[]>;
  requestPort(): Promise<SerialPortLike>;
}
interface LocksLike {
  request<T>(name: string, cb: () => Promise<T>): Promise<T>;
}
export interface WebSerialEnv {
  serial?: SerialLike;
  locks?: LocksLike;
}

export type WebSerialTransport = PrinterTransport & { pair(): Promise<void>; isPaired(): Promise<boolean> };

function browserEnv(): WebSerialEnv {
  const nav = typeof navigator === 'undefined' ? undefined : (navigator as unknown as Record<string, unknown>);
  return { serial: nav?.serial as SerialLike | undefined, locks: nav?.locks as LocksLike | undefined };
}

const errName = (e: unknown) => (e && typeof e === 'object' && 'name' in e ? String((e as { name: unknown }).name) : '');

export function createWebSerialTransport(env?: WebSerialEnv): WebSerialTransport {
  // Sin argumento se lee `navigator` en cada llamada (el permiso puede cambiar con la sesión).
  const get = () => env ?? browserEnv();

  async function firstPort(serial: SerialLike): Promise<SerialPortLike> {
    const port = (await serial.getPorts())[0];
    if (!port) throw new PrinterError('not-configured');
    return port;
  }

  async function openPort(port: SerialPortLike): Promise<void> {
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

  async function write(serial: SerialLike, bytes: Uint8Array): Promise<void> {
    const port = await firstPort(serial);
    try {
      await openPort(port);
    } catch (e) {
      if (e instanceof PrinterError) throw e;
      throw new PrinterError(errName(e) === 'NetworkError' || errName(e) === 'NotFoundError' ? 'unavailable' : 'io', { cause: e });
    }
    let writer: SerialWriter | undefined;
    try {
      if (!port.writable) throw new PrinterError('io');
      writer = port.writable.getWriter();
      for (let i = 0; i < bytes.length; i += CHUNK) await writer.write(bytes.subarray(i, i + CHUNK));
    } catch (e) {
      throw e instanceof PrinterError ? e : new PrinterError('io', { cause: e });
    } finally {
      try { writer?.releaseLock(); } catch { /* ya liberado */ }
      await port.close().catch(() => undefined);
    }
  }

  return {
    isSupported: () => Boolean(get().serial),

    async send(bytes) {
      const { serial, locks } = get();
      if (!serial) throw new PrinterError('unsupported');
      const run = () => write(serial, bytes);
      await (locks ? locks.request('printer', run) : run());
    },

    async pair() {
      const { serial } = get();
      if (!serial) throw new PrinterError('unsupported');
      try {
        await serial.requestPort();
      } catch (e) {
        // Cancelar el selector no es un error.
        if (errName(e) === 'NotFoundError') return;
        if (errName(e) === 'SecurityError' || errName(e) === 'NotAllowedError') throw new PrinterError('permission', { cause: e });
        throw new PrinterError('io', { cause: e });
      }
    },

    async isPaired() {
      const { serial } = get();
      if (!serial) return false;
      return (await serial.getPorts()).length > 0;
    },
  };
}
