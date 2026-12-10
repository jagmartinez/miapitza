// @vitest-environment jsdom
import { act, renderHook } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { KitchenPrintApi, PendingConfirmStore } from './kitchenCycle';
import { PrinterError } from './transport';
import { createLocalPendingConfirmStore, useWebKitchenPrinter } from './useWebKitchenPrinter';

type Handler = (payload: unknown) => void;
function fakeRealtime() {
  const subs = new Map<string, Set<Handler>>();
  return {
    subscribe(type: string, fn: Handler) {
      if (!subs.has(type)) subs.set(type, new Set());
      subs.get(type)!.add(fn);
      return () => subs.get(type)!.delete(fn);
    },
    emit(type: string, payload?: unknown) {
      [...(subs.get(type) ?? [])].forEach((fn) => fn(payload));
    },
    count: () => [...subs.values()].reduce((n, s) => n + s.size, 0),
  };
}

const CFG = { role: 'COCINA' as const, codePage: 'CP850' as const, codePageIndex: 2, branchId: 3 };
const payload = {
  kind: 'COMANDA',
  ticket: {
    orderNumber: '12', table: 'M4', waiter: 'Ana', time: '10:00', batchSequence: 1, notes: null,
    items: [{ quantity: 1, name: 'Pizza', modifiers: [], notes: null, originTableNumber: null }],
  },
};

function setup(over: { pending?: () => Promise<{ id: number; createdAt: string }[]>; print?: () => Promise<void>; claimed?: boolean } = {}) {
  const api = {
    pending: vi.fn(over.pending ?? (async () => [])),
    claim: vi.fn(async () => (over.claimed === false ? { claimed: false as const } : { claimed: true as const, token: 'tok', payload })),
    confirm: vi.fn(async () => true),
    reprintBatch: vi.fn(async () => ({ jobId: 9, payload, token: 'tk9' })),
  } as unknown as KitchenPrintApi;
  const entries: { jobId: number; token: string }[] = [];
  const store: PendingConfirmStore = {
    list: async () => [...entries],
    add: async (e) => void entries.push(e),
    remove: async (id) => void entries.splice(0, entries.length, ...entries.filter((x) => x.jobId !== id)),
  };
  const service = {
    getConfig: vi.fn(() => CFG),
    printBytes: vi.fn(async () => { await (over.print ?? (async () => undefined))(); }),
  };
  const rt = fakeRealtime();
  return { api, store, service, rt, pending: api.pending as unknown as ReturnType<typeof vi.fn> };
}

const flush = () => act(async () => { await vi.advanceTimersByTimeAsync(0); });
const tick = (ms: number) => act(async () => { await vi.advanceTimersByTimeAsync(ms); });

function mount(s: ReturnType<typeof setup>, o: { enabled?: boolean; branchId?: number | null } = {}) {
  return renderHook(() =>
    useWebKitchenPrinter({ api: s.api, service: s.service, store: s.store, realtime: s.rt, branchId: o.branchId === undefined ? 3 : o.branchId, enabled: o.enabled ?? true }),
  );
}

function stubWakeLock() {
  const release = vi.fn(async () => undefined);
  const request = vi.fn(async () => ({ release }));
  Object.defineProperty(navigator, 'wakeLock', { value: { request }, configurable: true });
  return { request, release };
}
function setVisibility(state: 'visible' | 'hidden') {
  Object.defineProperty(document, 'visibilityState', { value: state, configurable: true });
  document.dispatchEvent(new Event('visibilitychange'));
}

describe('useWebKitchenPrinter', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    Object.defineProperty(document, 'visibilityState', { value: 'visible', configurable: true });
  });
  afterEach(() => {
    vi.useRealTimers();
    Reflect.deleteProperty(navigator, 'wakeLock');
  });

  it('sin rol COCINA (enabled=false) no llama a la API, no pide Wake Lock y queda off', async () => {
    const wl = stubWakeLock();
    const s = setup();
    const h = mount(s, { enabled: false });
    await flush();
    s.rt.emit('KITCHEN_PRINT_JOB');
    setVisibility('visible');
    await tick(60_000);
    expect(s.pending).not.toHaveBeenCalled();
    expect(wl.request).not.toHaveBeenCalled();
    expect(s.rt.count()).toBe(0);
    expect(h.result.current.status).toBe('off');
  });

  it('con sucursal nula nunca llama a la API', async () => {
    const s = setup();
    const h = mount(s, { branchId: null });
    await flush();
    s.rt.emit('KITCHEN_PRINT_JOB');
    await tick(60_000);
    expect(s.pending).not.toHaveBeenCalled();
    expect(h.result.current.status).toBe('off');
  });

  it('corre un ciclo al montar y cada 30 s', async () => {
    const s = setup();
    mount(s);
    await flush();
    expect(s.pending).toHaveBeenCalledTimes(1);
    expect(s.pending).toHaveBeenCalledWith(3);
    await tick(30_000);
    expect(s.pending).toHaveBeenCalledTimes(2);
  });

  it('corre un ciclo con cada evento de impresión e imprime el trabajo', async () => {
    const s = setup({ pending: async () => [{ id: 1, createdAt: '2026-11-21T10:00:00.000Z' }] });
    const h = mount(s);
    await flush();
    const before = s.pending.mock.calls.length;
    for (const type of ['KITCHEN_PRINT_JOB', 'ORDER_SENT_TO_KITCHEN', 'ORDER_UPDATE', 'CONNECTED']) {
      s.rt.emit(type);
      await flush();
    }
    expect(s.pending.mock.calls.length).toBe(before + 4);
    expect(s.service.printBytes).toHaveBeenCalled();
    expect(s.api.confirm).toHaveBeenCalledWith(1, 'tok');
    expect(h.result.current.status).toBe('ok');
    expect(h.result.current.printedCount).toBeGreaterThan(0);
  });

  it('corre un ciclo al volver a ser visible la pestaña (visibilitychange)', async () => {
    const s = setup();
    mount(s);
    await flush();
    const n = s.pending.mock.calls.length;
    setVisibility('hidden');
    await flush();
    expect(s.pending.mock.calls.length).toBe(n);
    setVisibility('visible');
    await flush();
    expect(s.pending.mock.calls.length).toBe(n + 1);
  });

  it('nunca dos ciclos a la vez: los disparos durante un ciclo dejan exactamente una corrida posterior', async () => {
    let release!: () => void;
    let calls = 0;
    const s = setup({
      pending: () => {
        calls++;
        if (calls === 1) return new Promise((r) => { release = () => r([]); });
        return Promise.resolve([]);
      },
    });
    mount(s);
    await flush();
    expect(calls).toBe(1);
    s.rt.emit('KITCHEN_PRINT_JOB');
    s.rt.emit('KITCHEN_PRINT_JOB');
    s.rt.emit('ORDER_UPDATE');
    await flush();
    expect(calls).toBe(1);
    release();
    await flush();
    expect(calls).toBe(2);
    await flush();
    expect(calls).toBe(2);
  });

  it('una corrida pendiente no sobrevive a un deshabilitado', async () => {
    let release!: () => void;
    let calls = 0;
    const s = setup({ pending: () => { calls++; return new Promise((r) => { release = () => r([]); }); } });
    let enabled = true;
    const h = renderHook(() => useWebKitchenPrinter({ api: s.api, service: s.service, store: s.store, realtime: s.rt, branchId: 3, enabled }));
    await flush();
    s.rt.emit('KITCHEN_PRINT_JOB');
    enabled = false;
    h.rerender();
    release();
    await flush();
    await flush();
    expect(calls).toBe(1);
  });

  it('un fallo de impresora deja error en español; un ciclo bueno lo limpia', async () => {
    let fail = true;
    const s = setup({
      pending: async () => [{ id: 1, createdAt: '2026-11-21T10:00:00.000Z' }],
      print: async () => { if (fail) throw new PrinterError('unavailable'); },
    });
    const h = mount(s);
    await flush();
    expect(h.result.current.status).toBe('error');
    expect(h.result.current.lastError).toBe('Impresora apagada o fuera de alcance');
    fail = false;
    await tick(60_000) /* pausa de reclamos tras el fallo */;
    expect(h.result.current.status).toBe('ok');
    expect(h.result.current.lastError).toBeUndefined();
  });

  it('un reclamo claimed:false no limpia un error vigente', async () => {
    let mode: 'fail' | 'skipped' = 'fail';
    const s = setup({ pending: async () => [{ id: 1, createdAt: '2026-11-21T10:00:00.000Z' }], print: async () => { throw new PrinterError('unavailable'); } });
    (s.api.claim as ReturnType<typeof vi.fn>).mockImplementation(async () => (mode === 'fail' ? { claimed: true, token: 't', payload } : { claimed: false }));
    const h = mount(s);
    await flush();
    expect(h.result.current.status).toBe('error');
    mode = 'skipped';
    await tick(30_000);
    expect(h.result.current.status).toBe('error');
  });

  it('un error de API se muestra con el mensaje del servidor, no el texto crudo de axios', async () => {
    const err = Object.assign(new Error('Request failed with status code 500'), { isAxiosError: true, response: { status: 500, data: { message: 'Fallo interno de cocina' } } });
    const s = setup({ pending: async () => { throw err; } });
    const h = mount(s);
    await flush();
    expect(h.result.current.status).toBe('error');
    expect(h.result.current.lastError).not.toMatch(/Request failed/);
    expect(h.result.current.lastError).toBeTruthy();
  });

  it('sin impresora emparejada no reclama trabajos y muestra el error', async () => {
    let paired = false;
    const s = setup({ pending: async () => [{ id: 1, createdAt: '2026-11-21T10:00:00.000Z' }] });
    const service = { ...s.service, ready: vi.fn(async () => { if (!paired) throw new PrinterError('not-configured'); }) };
    const h = renderHook(() => useWebKitchenPrinter({ api: s.api, service, store: s.store, realtime: s.rt, branchId: 3, enabled: true }));
    await flush();
    expect(service.ready).toHaveBeenCalled();
    expect(s.pending).not.toHaveBeenCalled();
    expect(s.api.claim).not.toHaveBeenCalled();
    expect(h.result.current.status).toBe('error');
    expect(h.result.current.lastError).toBe('Vuelve a emparejar la impresora');
    paired = true;
    await tick(30_000);
    expect(s.api.claim).toHaveBeenCalled();
    expect(h.result.current.status).toBe('ok');
  });

  it('un fallo de impresión devuelve el reclamo al servidor', async () => {
    const s = setup({ pending: async () => [{ id: 1, createdAt: '2026-11-21T10:00:00.000Z' }], print: async () => { throw new PrinterError('unavailable'); } });
    const release = vi.fn(async () => true);
    const api = { ...s.api, releaseClaim: release };
    renderHook(() => useWebKitchenPrinter({ api, service: s.service, store: s.store, realtime: s.rt, branchId: 3, enabled: true }));
    await flush();
    expect(release).toHaveBeenCalledWith(1, 'tok');
  });

  it('impresora colgada (timeout): no sigue reclamando comandas mientras dura la pausa', async () => {
    const s = setup({
      pending: async () => [{ id: 1, createdAt: '2026-11-21T10:00:00.000Z' }, { id: 2, createdAt: '2026-11-21T10:01:00.000Z' }],
      print: async () => { throw new PrinterError('timeout'); },
    });
    mount(s);
    await flush();
    expect(s.api.claim).toHaveBeenCalledTimes(1);
    s.rt.emit('KITCHEN_PRINT_JOB');
    await flush();
    await tick(30_000);
    s.rt.emit('ORDER_UPDATE');
    await flush();
    expect(s.api.claim).toHaveBeenCalledTimes(1);
    await tick(30_000); // vence la pausa: vuelve a intentar
    expect((s.api.claim as unknown as ReturnType<typeof vi.fn>).mock.calls.length).toBeGreaterThan(1);
  });

  it('un ciclo sin trabajos pendientes limpia el error', async () => {
    let jobs = 1;
    const s = setup({
      pending: async () => (jobs ? [{ id: 1, createdAt: '2026-11-21T10:00:00.000Z' }] : []),
      print: async () => { throw new PrinterError('unavailable'); },
    });
    const h = mount(s);
    await flush();
    expect(h.result.current.status).toBe('error');
    jobs = 0;
    await tick(60_000) /* pausa de reclamos tras el fallo */;
    expect(h.result.current.status).toBe('ok');
  });

  it('reprint usa reprintBatch con el id de la tanda y reimprime', async () => {
    const s = setup();
    const h = mount(s);
    await flush();
    await act(async () => { await h.result.current.reprint(42); });
    expect(s.api.reprintBatch).toHaveBeenCalledWith(42, 3);
    expect(s.service.printBytes).toHaveBeenCalledTimes(1);
  });

  it('reprint con error de impresora lanza el mensaje en español', async () => {
    const s = setup({ print: async () => { throw new PrinterError('unavailable'); } });
    const h = mount(s);
    await flush();
    await expect(h.result.current.reprint(1)).rejects.toThrow('Impresora apagada o fuera de alcance');
  });

  it('pide Wake Lock al montar, lo vuelve a pedir al ser visible y lo suelta al desmontar', async () => {
    const wl = stubWakeLock();
    const s = setup();
    const h = mount(s);
    await flush();
    expect(wl.request).toHaveBeenCalledWith('screen');
    expect(wl.request).toHaveBeenCalledTimes(1);
    setVisibility('visible');
    await flush();
    expect(wl.request).toHaveBeenCalledTimes(2);
    h.unmount();
    await flush();
    expect(wl.release).toHaveBeenCalled();
  });

  it('ignora fallos del Wake Lock y navegadores sin soporte', async () => {
    const request = vi.fn(async () => { throw new Error('denied'); });
    Object.defineProperty(navigator, 'wakeLock', { value: { request }, configurable: true });
    const s = setup();
    const h = mount(s);
    await flush();
    expect(h.result.current.status).toBe('ok');
    h.unmount();
    Reflect.deleteProperty(navigator, 'wakeLock');
    const s2 = setup();
    mount(s2);
    await flush();
    expect(s2.pending).toHaveBeenCalled();
  });

  it('al desmontar se detienen el temporizador y las suscripciones', async () => {
    const s = setup();
    const h = mount(s);
    await flush();
    h.unmount();
    const n = s.pending.mock.calls.length;
    s.rt.emit('KITCHEN_PRINT_JOB');
    await tick(90_000);
    expect(s.pending.mock.calls.length).toBe(n);
    expect(s.rt.count()).toBe(0);
  });
});

describe('createLocalPendingConfirmStore', () => {
  it('persiste en localStorage bajo printer.pendingConfirm.v1', async () => {
    localStorage.clear();
    const store = createLocalPendingConfirmStore();
    await store.add({ jobId: 1, token: 'a' });
    await store.add({ jobId: 2, token: 'b' });
    expect(JSON.parse(localStorage.getItem('printer.pendingConfirm.v1')!)).toHaveLength(2);
    await store.remove(1);
    expect(await store.list()).toEqual([{ jobId: 2, token: 'b' }]);
    localStorage.setItem('printer.pendingConfirm.v1', 'basura');
    expect(await store.list()).toEqual([]);
  });
});
