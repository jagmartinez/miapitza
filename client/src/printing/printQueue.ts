import { PrinterError, type PrinterTransport } from './transport';

const NO_RETRY = new Set(['permission', 'unsupported', 'not-configured', 'timeout']);

function sendWithTimeout(transport: PrinterTransport, bytes: Uint8Array, timeoutMs: number): Promise<void> {
  return new Promise<void>((resolve, reject) => {
    const timer = setTimeout(() => reject(new PrinterError('timeout')), timeoutMs);
    let p: Promise<void>;
    try {
      p = transport.send(bytes);
    } catch (e) {
      clearTimeout(timer);
      reject(e);
      return;
    }
    p.then(
      () => { clearTimeout(timer); resolve(); },
      (e) => { clearTimeout(timer); reject(e); },
    );
  });
}

export function createPrintQueue(transport: PrinterTransport, opts: { timeoutMs?: number; retries?: number } = {}) {
  const timeoutMs = opts.timeoutMs ?? 15000;
  const retries = opts.retries ?? 1;
  let tail: Promise<unknown> = Promise.resolve();

  async function attempt(bytes: Uint8Array): Promise<void> {
    let lastErr: unknown;
    for (let i = 0; i <= retries; i++) {
      try {
        await sendWithTimeout(transport, bytes, timeoutMs);
        return;
      } catch (e) {
        const err = e instanceof PrinterError ? e : new PrinterError('io');
        lastErr = err;
        if (NO_RETRY.has(err.kind)) break;
      }
    }
    throw lastErr;
  }

  return {
    run(bytes: Uint8Array): Promise<void> {
      const job = tail.then(() => attempt(bytes));
      tail = job.catch(() => undefined);
      return job;
    },
  };
}
