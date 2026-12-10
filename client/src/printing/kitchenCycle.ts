import { PrinterError } from './transport';
import type { KitchenPrintPayload } from './escpos/types';

export interface KitchenPrintApi {
  pending(branchId: number): Promise<{ id: number; createdAt: string }[]>;
  claim(
    jobId: number,
    branchId: number,
  ): Promise<{ claimed: true; token: string; payload: KitchenPrintPayload } | { claimed: false }>;
  confirm(jobId: number, token: string): Promise<boolean>;
  /** Devuelve un reclamo tras un fallo de impresión para que otro equipo lo tome ya (idempotente). */
  releaseClaim?(jobId: number, token: string): Promise<boolean>;
  reprintBatch(
    batchId: number,
    branchId: number,
  ): Promise<{ jobId: number; payload: KitchenPrintPayload; token: string | null }>;
}

export interface PendingConfirmEntry {
  jobId: number;
  token: string;
}

export interface PendingConfirmStore {
  list(): Promise<PendingConfirmEntry[]>;
  add(e: PendingConfirmEntry): Promise<void>;
  remove(jobId: number): Promise<void>;
}

export interface KitchenCycleDeps {
  api: KitchenPrintApi;
  store: PendingConfirmStore;
  print: (bytes: Uint8Array) => Promise<void>;
  render: (p: KitchenPrintPayload, opts?: { reprint?: boolean }) => Uint8Array;
  branchId: number;
  /** Lanza un PrinterError si la impresora no está lista (sin emparejar, sin permiso): entonces no se reclama nada. */
  ready?: () => Promise<void>;
}

export interface KitchenCycleResult {
  printed: number;
  failed: number;
  lastError?: PrinterError;
  apiError?: unknown;
}

function toPrinterError(e: unknown): PrinterError {
  return e instanceof PrinterError ? e : new PrinterError('io', { cause: e });
}

export async function runKitchenPrintCycle(deps: KitchenCycleDeps): Promise<KitchenCycleResult> {
  const { api, store, print, render, branchId } = deps;
  const result: KitchenCycleResult = { printed: 0, failed: 0 };
  // 1) Confirmaciones guardadas: un error de red deja la entrada y sigue con las demás
  let stored: PendingConfirmEntry[] = [];
  try {
    stored = await store.list();
  } catch (e) {
    result.apiError ??= e;
  }
  for (const e of stored) {
    try {
      // true: confirmado; false: ya no está pendiente. En ambos casos se borra.
      await api.confirm(e.jobId, e.token);
      await store.remove(e.jobId);
    } catch (err) {
      result.apiError ??= err;
    }
  }
  // 2) Sin impresora lista no se reclama: un equipo sin papel no debe retener los trabajos de la sucursal
  if (deps.ready) {
    try {
      await deps.ready();
    } catch (e) {
      result.lastError = toPrinterError(e);
      return result;
    }
  }
  // 3) Pendientes en orden de creación
  try {
    const time = (s: string) => {
      const t = Date.parse(s);
      return Number.isNaN(t) ? Number.POSITIVE_INFINITY : t;
    };
    const pending = [...(await api.pending(branchId))].sort((a, b) => (time(a.createdAt) === time(b.createdAt) ? 0 : time(a.createdAt) < time(b.createdAt) ? -1 : 1) || a.id - b.id);
    for (const job of pending) {
      const claim = await api.claim(job.id, branchId);
      if (!claim.claimed) continue;
      try {
        await print(render(claim.payload));
      } catch (e) {
        result.failed++;
        result.lastError = toPrinterError(e);
        // Sin papel: se libera el reclamo para que otro equipo lo imprima sin esperar los 2 min.
        // Un vencimiento (timeout) se conserva: el envío aún podría salir tarde y duplicar la comanda.
        if (result.lastError.kind !== 'timeout' && api.releaseClaim) {
          await api.releaseClaim(job.id, claim.token).catch(() => undefined);
        }
        return result;
      }
      result.printed++;
      await store.add({ jobId: job.id, token: claim.token });
      try {
        await api.confirm(job.id, claim.token);
        await store.remove(job.id);
      } catch (err) {
        result.apiError ??= err; // queda guardada; se reintenta en el próximo ciclo
      }
    }
  } catch (e) {
    result.apiError ??= e;
  }
  return result;
}

/** Pausa de reclamos tras un fallo de impresión (menor que el arriendo de 2 min del servidor). */
export const CLAIM_BACKOFF_MS = 60_000;

/**
 * Tras un fallo de impresión el equipo deja de reclamar durante `ms`: una impresora muerta (o colgada, que vence por
 * timeout y conserva el reclamo) no va tomando una comanda tras otra mientras otro equipo podría imprimirlas.
 * Las confirmaciones guardadas siguen corriendo; imprimir algo levanta la pausa.
 */
export function createClaimBackoff(ms = CLAIM_BACKOFF_MS, now: () => number = () => Date.now()) {
  let until = 0;
  let error: PrinterError | undefined;
  return {
    /** `ready` para el ciclo: falla con el último error mientras dure la pausa; si no, delega en `inner`. */
    ready(inner?: () => Promise<void>): () => Promise<void> {
      return async () => {
        if (error && now() < until) throw error;
        if (inner) await inner();
      };
    },
    record(r: KitchenCycleResult): void {
      if (r.failed > 0 && r.lastError) {
        until = now() + ms;
        error = r.lastError;
      } else if (r.printed > 0) {
        until = 0;
        error = undefined;
      }
    },
  };
}

export async function reprintKitchenBatch(deps: KitchenCycleDeps & { batchId: number }): Promise<void> {
  const { api, store, print, render, branchId, batchId } = deps;
  const r = await api.reprintBatch(batchId, branchId);
  await print(render(r.payload, { reprint: true }));
  if (!r.token) return;
  await store.add({ jobId: r.jobId, token: r.token });
  try {
    await api.confirm(r.jobId, r.token);
  } catch {
    return; // queda guardada para el próximo ciclo
  }
  await store.remove(r.jobId);
}
