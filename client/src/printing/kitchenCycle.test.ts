import { describe, it, expect, vi } from 'vitest';
import { runKitchenPrintCycle, reprintKitchenBatch, type KitchenPrintApi, type PendingConfirmStore } from './kitchenCycle';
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
