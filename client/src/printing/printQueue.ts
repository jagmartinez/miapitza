import { PrinterError, type PrinterTransport } from './transport';

const NO_RETRY = new Set(['permission', 'unsupported', 'not-configured', 'timeout']);

function sendWithTimeout(
  transport: PrinterTransport,
  bytes: Uint8Array,
  timeoutMs: number,
  onUnderlying: (settled: Promise<void>) => void,
): Promise<void> {
  return new Promise<void>((resolve, reject) => {
    const abort = new AbortController();
    const expire = () => {
      abort.abort();
      reject(new PrinterError('timeout'));
    };
    let timer = setTimeout(expire, timeoutMs);
    // La espera del bloqueo entre pestañas no cuenta: el tiempo se mide desde que el envío empieza.
    // Si vence antes de empezar, la señal cancela la espera y el trabajo nunca imprime (sin papel tardío).
    const onStart = () => {
      if (abort.signal.aborted) return;
      clearTimeout(timer);
      timer = setTimeout(expire, timeoutMs);
    };
    let p: Promise<void>;
    try {
      p = transport.send(bytes, { signal: abort.signal, onStart });
    } catch (e) {
      clearTimeout(timer);
      reject(e);
      return;
    }
    // Tope absoluto (2 × timeout desde el inicio del envío) para que la cola nunca quede colgada.
    onUnderlying(
      new Promise<void>((done) => {
        const cap = setTimeout(done, timeoutMs * 2);
        const settle = () => {
          clearTimeout(cap);
          done();
        };
        p.then(settle, settle);
      }),
    );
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

  async function attempt(bytes: Uint8Array, onUnderlying: (s: Promise<void>) => void): Promise<void> {
    let lastErr: unknown;
    for (let i = 0; i <= retries; i++) {
      try {
        await sendWithTimeout(transport, bytes, timeoutMs, onUnderlying);
        return;
      } catch (e) {
        const err = e instanceof PrinterError ? e : new PrinterError('io', { cause: e });
        lastErr = err;
        if (NO_RETRY.has(err.kind)) break;
      }
    }
    throw lastErr;
  }

  return {
    run(bytes: Uint8Array): Promise<void> {
      let underlying: Promise<void> = Promise.resolve();
      const job = tail.then(() => attempt(bytes, (s) => { underlying = s; }));
      // El siguiente trabajo espera a que el envío real termine, aunque haya vencido el timeout.
      tail = job.then(() => undefined, () => undefined).then(() => underlying);
      return job;
    },
  };
}
