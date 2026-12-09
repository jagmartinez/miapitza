import { describe, it, expect, vi } from 'vitest';
import { createClaimBackoff, runKitchenPrintCycle, reprintKitchenBatch, type KitchenPrintApi, type PendingConfirmStore } from './kitchenCycle';
import { PrinterError } from './transport';
import type { KitchenPrintPayload } from './escpos/types';

const payload = (id: number) => ({ kind: 'COMANDA', ticket: { id } }) as unknown as KitchenPrintPayload;

function memStore(initial: { jobId: number; token: string }[] = []): PendingConfirmStore & { items: { jobId: number; token: string }[] } {
  const items = [...initial];
  return {
    items,
    list: async () => [...items],
    add: async (e) => { items.push(e); },
    remove: async (id) => { const i = items.findIndex((x) => x.jobId === id); if (i >= 0) items.splice(i, 1); },
  };
}

function makeApi(over: Partial<KitchenPrintApi> = {}): KitchenPrintApi {
  return {
    pending: async () => [],
    claim: async (id) => ({ claimed: true, token: `t${id}`, payload: payload(id) }),
    confirm: async () => true,
    reprintBatch: async () => ({ jobId: 1, payload: payload(1), token: 't1' }),
    ...over,
  };
}
const render = (p: KitchenPrintPayload) => new Uint8Array([(p as any).ticket.id]);

describe('runKitchenPrintCycle', () => {
  it('imprime pendientes en orden tras reconexión', async () => {
    const printed: number[] = [];
    const api = makeApi({
      pending: async () => [
        { id: 3, createdAt: '2026-12-08T10:03:00.000Z' },
        { id: 1, createdAt: '2026-12-08T10:01:00Z' },
        { id: 2, createdAt: '2026-12-08T10:02:00Z' },
      ],
    });
    const r = await runKitchenPrintCycle({ api, store: memStore(), render, branchId: 1, print: async (b) => { printed.push(b[0]); } });
    expect(printed).toEqual([1, 2, 3]);
    expect(r).toEqual({ printed: 3, failed: 0 });
  });

  it('reintenta confirmaciones guardadas antes de reclamar', async () => {
    const order: string[] = [];
    const store = memStore([{ jobId: 9, token: 'x' }]);
    const api = makeApi({
      pending: async () => { order.push('pending'); return []; },
      confirm: async (id) => { order.push(`confirm${id}`); return true; },
    });
    await runKitchenPrintCycle({ api, store, render, branchId: 1, print: async () => {} });
    expect(order).toEqual(['confirm9', 'pending']);
    expect(store.items).toEqual([]);
  });

  it('confirmación guardada con error de red queda guardada', async () => {
    const store = memStore([{ jobId: 9, token: 'x' }]);
    const api = makeApi({ confirm: async () => { throw new Error('net'); } });
    const r = await runKitchenPrintCycle({ api, store, render, branchId: 1, print: async () => {} });
    expect(store.items).toHaveLength(1);
    expect(r.apiError).toBeDefined();
  });

  it('claimed:false se salta sin imprimir', async () => {
    const print = vi.fn(async () => {});
    const api = makeApi({
      pending: async () => [{ id: 1, createdAt: '2026-12-08T10:00:00.000Z' }, { id: 2, createdAt: '2026-12-08T10:00:01.000Z' }],
      claim: async (id) => (id === 1 ? { claimed: false } : { claimed: true, token: 't', payload: payload(id) }),
    });
    const r = await runKitchenPrintCycle({ api, store: memStore(), render, branchId: 1, print });
    expect(print).toHaveBeenCalledTimes(1);
    expect(r.printed).toBe(1);
  });

  it('fallo de impresión no confirma ni sigue', async () => {
    const confirm = vi.fn(async () => true);
    const print = vi.fn(async () => { throw new PrinterError('unavailable'); });
    const store = memStore();
    const api = makeApi({ pending: async () => [{ id: 1, createdAt: '2026-12-08T10:00:00.000Z' }, { id: 2, createdAt: '2026-12-08T10:00:01.000Z' }], confirm });
    const r = await runKitchenPrintCycle({ api, store, render, branchId: 1, print });
    expect(print).toHaveBeenCalledTimes(1);
    expect(confirm).not.toHaveBeenCalled();
    expect(store.items).toEqual([]);
    expect(r).toMatchObject({ printed: 0, failed: 1 });
    expect(r.lastError?.kind).toBe('unavailable');
  });

  it('impresora no lista: confirma lo guardado pero no consulta ni reclama', async () => {
    const store = memStore([{ jobId: 9, token: 'x' }]);
    const pending = vi.fn(async () => [{ id: 1, createdAt: '2026-12-08T10:00:00Z' }]);
    const claim = vi.fn();
    const confirm = vi.fn(async () => true);
    const api = makeApi({ pending, claim, confirm });
    const r = await runKitchenPrintCycle({
      api, store, render, branchId: 1, print: async () => {},
      ready: async () => { throw new PrinterError('not-configured'); },
    });
    expect(confirm).toHaveBeenCalledWith(9, 'x');
    expect(pending).not.toHaveBeenCalled();
    expect(claim).not.toHaveBeenCalled();
    expect(r.lastError?.kind).toBe('not-configured');
    expect(r.printed).toBe(0);
  });

  it('impresora lista: reclama e imprime como siempre', async () => {
    const printed: number[] = [];
    const api = makeApi({ pending: async () => [{ id: 4, createdAt: '2026-12-08T10:00:00Z' }] });
    const r = await runKitchenPrintCycle({ api, store: memStore(), render, branchId: 1, print: async (b) => { printed.push(b[0]); }, ready: async () => {} });
    expect(printed).toEqual([4]);
    expect(r).toEqual({ printed: 1, failed: 0 });
  });

  it('fallo de impresión libera el reclamo para que otro equipo lo tome', async () => {
    const release = vi.fn(async () => true);
    const api = makeApi({ pending: async () => [{ id: 5, createdAt: '2026-12-08T10:00:00Z' }, { id: 6, createdAt: '2026-12-08T10:01:00Z' }], releaseClaim: release });
    const r = await runKitchenPrintCycle({ api, store: memStore(), render, branchId: 1, print: async () => { throw new PrinterError('unavailable'); } });
    expect(release).toHaveBeenCalledTimes(1);
    expect(release).toHaveBeenCalledWith(5, 't5');
    expect(r.failed).toBe(1);
    expect(r.lastError?.kind).toBe('unavailable');
  });

  it('timeout conserva el reclamo (el envío podría salir tarde)', async () => {
    const release = vi.fn(async () => true);
    const api = makeApi({ pending: async () => [{ id: 5, createdAt: '2026-12-08T10:00:00Z' }], releaseClaim: release });
    const r = await runKitchenPrintCycle({ api, store: memStore(), render, branchId: 1, print: async () => { throw new PrinterError('timeout'); } });
    expect(release).not.toHaveBeenCalled();
    expect(r.lastError?.kind).toBe('timeout');
  });

  it('un fallo al liberar (servidor viejo, red) no cambia el resultado', async () => {
    const api = makeApi({ pending: async () => [{ id: 5, createdAt: '2026-12-08T10:00:00Z' }], releaseClaim: async () => { throw new Error('404'); } });
    const r = await runKitchenPrintCycle({ api, store: memStore(), render, branchId: 1, print: async () => { throw new PrinterError('io'); } });
    expect(r.failed).toBe(1);
    expect(r.lastError?.kind).toBe('io');
    expect(r.apiError).toBeUndefined();
  });

  it('pausa de reclamos: tras un fallo no reclama hasta que vence; imprimir la levanta', async () => {
    let t = 0;
    const backoff = createClaimBackoff(60_000, () => t);
    const inner = vi.fn(async () => {});
    const gate = backoff.ready(inner);
    await expect(gate()).resolves.toBeUndefined();
    backoff.record({ printed: 0, failed: 1, lastError: new PrinterError('timeout') });
    t = 59_999;
    await expect(backoff.ready(inner)()).rejects.toMatchObject({ kind: 'timeout' });
    t = 60_000;
    await expect(backoff.ready(inner)()).resolves.toBeUndefined();
    backoff.record({ printed: 0, failed: 1, lastError: new PrinterError('io') });
    backoff.record({ printed: 1, failed: 0 });
    await expect(backoff.ready()()).resolves.toBeUndefined();
    // Un ciclo sin fallos ni impresiones (nada pendiente, reclamo ajeno) no altera la pausa.
    backoff.record({ printed: 0, failed: 1, lastError: new PrinterError('io') });
    backoff.record({ printed: 0, failed: 0 });
    await expect(backoff.ready()()).rejects.toMatchObject({ kind: 'io' });
  });

  it('error no-PrinterError se envuelve en io', async () => {
    const api = makeApi({ pending: async () => [{ id: 1, createdAt: '2026-12-08T10:00:00.000Z' }] });
    const r = await runKitchenPrintCycle({ api, store: memStore(), render, branchId: 1, print: async () => { throw new Error('boom'); } });
    expect(r.lastError).toBeInstanceOf(PrinterError);
    expect(r.lastError?.kind).toBe('io');
  });

  it('error de red en confirm deja la entrada guardada', async () => {
    const store = memStore();
    const api = makeApi({ pending: async () => [{ id: 1, createdAt: '2026-12-08T10:00:00.000Z' }], confirm: async () => { throw new Error('net'); } });
    const r = await runKitchenPrintCycle({ api, store, render, branchId: 1, print: async () => {} });
    expect(store.items).toEqual([{ jobId: 1, token: 't1' }]);
    expect(r.printed).toBe(1);
    expect(r.apiError).toBeDefined();
  });

  it('confirm false borra la entrada', async () => {
    const store = memStore();
    const api = makeApi({ pending: async () => [{ id: 1, createdAt: '2026-12-08T10:00:00.000Z' }], confirm: async () => false });
    await runKitchenPrintCycle({ api, store, render, branchId: 1, print: async () => {} });
    expect(store.items).toEqual([]);
  });
});

describe('ciclo resistente', () => {
  it('confirmación guardada que lanza no bloquea las comandas nuevas', async () => {
    const store = memStore([{ jobId: 9, token: 'x' }, { jobId: 8, token: 'y' }, { jobId: 7, token: 'z' }]);
    const printed: number[] = [];
    const api = makeApi({
      pending: async () => [{ id: 1, createdAt: '2026-12-08T10:00:00.000Z' }],
      confirm: async (id) => {
        if (id === 9) throw new Error('net');
        return id !== 8; // 8 -> false
      },
    });
    const r = await runKitchenPrintCycle({ api, store, render, branchId: 1, print: async (b) => { printed.push(b[0]); } });
    expect(printed).toEqual([1]);
    expect(store.items).toEqual([{ jobId: 9, token: 'x' }]);
    expect(r.apiError).toBeDefined();
    expect(r.printed).toBe(1);
  });

  it('confirm que lanza tras imprimir no aborta los siguientes', async () => {
    const store = memStore();
    const printed: number[] = [];
    const api = makeApi({
      pending: async () => [{ id: 1, createdAt: '2026-12-08T10:00:00.000Z' }, { id: 2, createdAt: '2026-12-08T10:00:01.000Z' }],
      confirm: async (id) => { if (id === 1) throw new Error('net'); return true; },
    });
    const r = await runKitchenPrintCycle({ api, store, render, branchId: 1, print: async (b) => { printed.push(b[0]); } });
    expect(printed).toEqual([1, 2]);
    expect(store.items).toEqual([{ jobId: 1, token: 't1' }]);
    expect(r.printed).toBe(2);
    expect(r.apiError).toBeDefined();
  });

  it('fallo de claim detiene el ciclo con apiError', async () => {
    const print = vi.fn(async () => {});
    const api = makeApi({
      pending: async () => [{ id: 1, createdAt: '2026-12-08T10:00:00.000Z' }, { id: 2, createdAt: '2026-12-08T10:00:01.000Z' }],
      claim: async () => { throw new Error('net'); },
    });
    const r = await runKitchenPrintCycle({ api, store: memStore(), render, branchId: 1, print });
    expect(print).not.toHaveBeenCalled();
    expect(r.apiError).toBeDefined();
  });

  it('ordena por fecha real, no por texto', async () => {
    const printed: number[] = [];
    const api = makeApi({
      pending: async () => [
        { id: 2, createdAt: '2026-12-08T10:00:00.000+02:00' },
        { id: 1, createdAt: '2026-12-08T09:30:00.000Z' },
      ],
    });
    await runKitchenPrintCycle({ api, store: memStore(), render, branchId: 1, print: async (b) => { printed.push(b[0]); } });
    expect(printed).toEqual([2, 1]);
  });

  it('createdAt inválido se imprime al final', async () => {
    const printed: number[] = [];
    const api = makeApi({
      pending: async () => [{ id: 2, createdAt: 'basura' }, { id: 1, createdAt: '2026-12-08T09:30:00.000Z' }],
    });
    await runKitchenPrintCycle({ api, store: memStore(), render, branchId: 1, print: async (b) => { printed.push(b[0]); } });
    expect(printed).toEqual([1, 2]);
  });

  it('error no-PrinterError conserva la causa', async () => {
    const boom = new Error('boom');
    const api = makeApi({ pending: async () => [{ id: 1, createdAt: '2026-12-08T10:00:00.000Z' }] });
    const r = await runKitchenPrintCycle({ api, store: memStore(), render, branchId: 1, print: async () => { throw boom; } });
    expect((r.lastError as any).cause).toBe(boom);
  });
});

describe('reprintKitchenBatch', () => {
  it('con token confirma', async () => {
    const store = memStore();
    const confirm = vi.fn(async () => true);
    const renderSpy = vi.fn(render);
    await reprintKitchenBatch({ api: makeApi({ confirm }), store, render: renderSpy, branchId: 1, batchId: 5, print: async () => {} });
    expect(renderSpy).toHaveBeenCalledWith(expect.anything(), { reprint: true });
    expect(confirm).toHaveBeenCalledWith(1, 't1');
    expect(store.items).toEqual([]);
  });
  it('sin token no confirma', async () => {
    const confirm = vi.fn(async () => true);
    const api = makeApi({ confirm, reprintBatch: async () => ({ jobId: 1, payload: payload(1), token: null }) });
    await reprintKitchenBatch({ api, store: memStore(), render, branchId: 1, batchId: 5, print: async () => {} });
    expect(confirm).not.toHaveBeenCalled();
  });
});
