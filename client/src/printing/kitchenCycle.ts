import { PrinterError } from './transport';
import type { KitchenPrintPayload } from './escpos/types';

export interface KitchenPrintApi {
  pending(branchId: number): Promise<{ id: number; createdAt: string }[]>;
  claim(
    jobId: number,
    branchId: number,
  ): Promise<{ claimed: true; token: string; payload: KitchenPrintPayload } | { claimed: false }>;
  confirm(jobId: number, token: string): Promise<boolean>;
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
}

export interface KitchenCycleResult {
  printed: number;
  failed: number;
  lastError?: PrinterError;
  apiError?: unknown;
}

function toPrinterError(e: unknown): PrinterError {
  return e instanceof PrinterError ? e : new PrinterError('io');
}

export async function runKitchenPrintCycle(deps: KitchenCycleDeps): Promise<KitchenCycleResult> {
  const { api, store, print, render, branchId } = deps;
  const result: KitchenCycleResult = { printed: 0, failed: 0 };
  try {
    // 1) Confirmaciones guardadas
    for (const e of await store.list()) {
      // true: confirmado; false: ya no está pendiente. En ambos casos se borra.
      await api.confirm(e.jobId, e.token);
      await store.remove(e.jobId);
    }
    // 2) Pendientes en orden de creación
    const pending = [...(await api.pending(branchId))].sort((a, b) =>
      a.createdAt < b.createdAt ? -1 : a.createdAt > b.createdAt ? 1 : a.id - b.id,
    );
    for (const job of pending) {
      const claim = await api.claim(job.id, branchId);
      if (!claim.claimed) continue;
      try {
        await print(render(claim.payload));
      } catch (e) {
        result.failed++;
        result.lastError = toPrinterError(e);
        return result;
      }
      result.printed++;
      await store.add({ jobId: job.id, token: claim.token });
      await api.confirm(job.id, claim.token);
      await store.remove(job.id);
    }
  } catch (e) {
    result.apiError = e;
  }
  return result;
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
