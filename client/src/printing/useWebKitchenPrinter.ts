import { useCallback, useEffect, useRef, useState } from 'react';
import { kitchenPayload } from './escpos/templates';
import { createClaimBackoff, reprintKitchenBatch, runKitchenPrintCycle, type KitchenPrintApi, type PendingConfirmEntry, type PendingConfirmStore } from './kitchenCycle';
import { PrinterError } from './transport';
import type { WebPrinterConfig } from './webPrinterConfig';
import { getApiErrorMessage } from '../utils/apiError';
import { subscribeWebSocket } from '../utils/websocket';

export interface KitchenRealtime {
  subscribe(type: string, fn: (payload?: unknown) => void): () => void;
}

export interface UseWebKitchenPrinterOptions {
  api: KitchenPrintApi;
  service: {
    getConfig(): WebPrinterConfig | null;
    printBytes(bytes: Uint8Array): Promise<void>;
    /** Lanza un PrinterError si no hay impresora emparejada: el ciclo no reclama trabajos. */
    ready?(): Promise<void>;
  };
  store: PendingConfirmStore;
  realtime: KitchenRealtime;
  /** Null = sucursal desconocida: la impresión queda apagada y nunca se llama a la API. */
  branchId: number | null;
  /** Este navegador tiene una impresora con rol COCINA y Web Serial disponible. */
  enabled: boolean;
  intervalMs?: number;
}

export type KitchenPrinterStatus = 'off' | 'ok' | 'error';

export interface WebKitchenPrinter {
  status: KitchenPrinterStatus;
  lastError?: string;
  /** Cuenta las comandas impresas por ciclos automáticos; el tablero se refresca al cambiar. */
  printedCount: number;
  reprint(batchId: number): Promise<void>;
}

export const PENDING_CONFIRM_KEY = 'printer.pendingConfirm.v1';
const CYCLE_MS = 30_000;
const TRIGGERS = ['KITCHEN_PRINT_JOB', 'ORDER_SENT_TO_KITCHEN', 'ORDER_UPDATE', 'CONNECTED'] as const;

/** Tiempo real del navegador: filtra por tipo los mensajes del WebSocket compartido. */
export const webKitchenRealtime: KitchenRealtime = {
  subscribe(type, fn) {
    return subscribeWebSocket((message) => {
      if (message?.type === type) fn(message.payload);
    });
  },
};

/** Confirmaciones pendientes en localStorage: sobreviven a recargas y cierres de pestaña. */
export function createLocalPendingConfirmStore(storage: Pick<Storage, 'getItem' | 'setItem'> = localStorage): PendingConfirmStore {
  const read = (): PendingConfirmEntry[] => {
    try {
      const parsed: unknown = JSON.parse(storage.getItem(PENDING_CONFIRM_KEY) ?? '[]');
      return Array.isArray(parsed)
        ? parsed.filter((e): e is PendingConfirmEntry => typeof e?.jobId === 'number' && typeof e?.token === 'string')
        : [];
    } catch {
      return [];
    }
  };
  const write = (list: PendingConfirmEntry[]) => storage.setItem(PENDING_CONFIRM_KEY, JSON.stringify(list));
  return {
    list: async () => read(),
    add: async (e) => write([...read().filter((x) => x.jobId !== e.jobId), e]),
    remove: async (jobId) => write(read().filter((x) => x.jobId !== jobId)),
  };
}

function errorText(cause: unknown): string {
  if (cause instanceof PrinterError) return cause.message;
  return getApiErrorMessage(cause, 'No se pudo imprimir');
}

type WakeSentinel = { release(): Promise<void> };

export function useWebKitchenPrinter(o: UseWebKitchenPrinterOptions): WebKitchenPrinter {
  const { realtime, branchId, enabled } = o;
  const intervalMs = o.intervalMs ?? CYCLE_MS;
  const active = enabled && branchId !== null;
  const [failure, setFailure] = useState<string | undefined>();
  const [printedCount, setPrintedCount] = useState(0);
  const optsRef = useRef(o);
  optsRef.current = o;
  const running = useRef(false);
  const again = useRef(false);
  const alive = useRef(true);
  const backoff = useRef(createClaimBackoff()).current;

  const deps = useCallback((id: number) => {
    const { api, service, store } = optsRef.current;
    const cfg = service.getConfig();
    if (!cfg) return null;
    return {
      api,
      store,
      branchId: id,
      ready: service.ready ? () => service.ready!() : undefined,
      print: (bytes: Uint8Array) => service.printBytes(bytes),
      render: (p: Parameters<typeof kitchenPayload>[0], opts?: { reprint?: boolean }) =>
        kitchenPayload(p, { codePage: cfg.codePage, codePageIndex: cfg.codePageIndex }, opts),
    };
  }, []);

  const runOnce = useCallback(
    async (id: number) => {
      try {
        const d = deps(id);
        if (!d) return;
        let pendingJobs: number | undefined;
        const api: KitchenPrintApi = {
          ...d.api,
          pending: async (b) => {
            const jobs = await d.api.pending(b);
            pendingJobs = jobs.length;
            return jobs;
          },
        };
        const r = await runKitchenPrintCycle({ ...d, api, ready: backoff.ready(d.ready) });
        backoff.record(r);
        if (!alive.current) return;
        if (r.printed > 0) setPrintedCount((n) => n + r.printed);
        if (r.lastError) setFailure(errorText(r.lastError));
        else if (r.apiError !== undefined) setFailure(errorText(r.apiError));
        // Un reclamo vigente (claimed:false) no prueba nada: solo imprimir, o no tener nada pendiente, limpia el error.
        else if (r.printed > 0 || pendingJobs === 0) setFailure(undefined);
      } catch (cause) {
        if (alive.current) setFailure(errorText(cause));
      }
    },
    [deps, backoff],
  );

  const trigger = useCallback(() => {
    if (!optsRef.current.enabled || optsRef.current.branchId === null) return;
    if (running.current) {
      again.current = true; // una sola corrida posterior, nunca en paralelo
      return;
    }
    running.current = true;
    void (async () => {
      try {
        for (;;) {
          // Siempre las opciones más recientes: una corrida en cola no sobrevive a un deshabilitado ni a otra sucursal.
          const { enabled: on, branchId: id } = optsRef.current;
          if (!on || id === null || !alive.current) break;
          again.current = false;
          await runOnce(id);
          if (!again.current) break;
        }
      } finally {
        running.current = false;
      }
    })();
  }, [runOnce]);

  useEffect(() => {
    alive.current = true;
    if (!active) {
      setFailure(undefined);
      return () => {
        alive.current = false;
      };
    }
    trigger();
    const poll = setInterval(trigger, intervalMs);
    const offs = TRIGGERS.map((type) => realtime.subscribe(type, trigger));

    // Pantalla encendida mientras la vista está abierta; el navegador la suelta al ocultarse, así que se pide de nuevo.
    let sentinel: WakeSentinel | null = null;
    let closed = false;
    const requestWake = () => {
      const wake = (navigator as Navigator & { wakeLock?: { request(type: 'screen'): Promise<WakeSentinel> } }).wakeLock;
      if (!wake) return;
      void wake
        .request('screen')
        .then((s) => {
          if (closed) void s.release().catch(() => undefined);
          else sentinel = s;
        })
        .catch(() => undefined);
    };
    const onVisibility = () => {
      if (document.visibilityState !== 'visible') return;
      requestWake();
      trigger();
    };
    requestWake();
    document.addEventListener('visibilitychange', onVisibility);

    return () => {
      alive.current = false;
      closed = true;
      clearInterval(poll);
      offs.forEach((off) => off());
      document.removeEventListener('visibilitychange', onVisibility);
      if (sentinel) void sentinel.release().catch(() => undefined);
    };
  }, [active, realtime, intervalMs, trigger]);

  const reprint = useCallback(
    async (batchId: number) => {
      const id = optsRef.current.branchId;
      if (id === null) throw new PrinterError('not-configured');
      const d = deps(id);
      if (!d) throw new PrinterError('not-configured');
      try {
        await reprintKitchenBatch({ ...d, batchId });
      } catch (cause) {
        throw new Error(errorText(cause));
      }
    },
    [deps],
  );

  const status: KitchenPrinterStatus = !active ? 'off' : failure ? 'error' : 'ok';
  return { status, lastError: active ? failure : undefined, printedCount, reprint };
}
