import { act, renderHook } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { KitchenPrintApi, PendingConfirmStore } from '@web/printing/kitchenCycle';
import { PrinterError } from '@web/printing/transport';
import type { PrintService } from '../print/printService';
import { useKitchenPrinter } from './useKitchenPrinter';

const app = vi.hoisted(() => ({
    listeners: [] as { event: string; cb: () => void; remove: () => Promise<void> }[],
}));
vi.mock('@capacitor/app', () => ({
    App: {
        addListener: vi.fn(async (event: string, cb: () => void) => {
            const entry = { event, cb, remove: vi.fn(async () => undefined) };
            app.listeners.push(entry);
            return { remove: entry.remove };
        }),
    },
}));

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
    };
}

const CFG = { address: 'AA', name: 'Cocina', role: 'COCINA' as const, codePage: 'CP850' as const, codePageIndex: 2 };
const payload = {
    kind: 'COMANDA',
    ticket: {
        orderNumber: '12',
        table: 'M4',
        waiter: 'Ana',
        time: '10:00',
        batchSequence: 1,
        notes: null,
        items: [{ quantity: 1, name: 'Pizza', modifiers: [], notes: null, originTableNumber: null }],
    },
};

function setup(over: { pending?: () => Promise<{ id: number; createdAt: string }[]>; print?: () => Promise<void> } = {}) {
    const api = {
        pending: vi.fn(over.pending ?? (async () => [])),
        claim: vi.fn(async () => ({ claimed: true as const, token: 'tok', payload })),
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
        config: vi.fn(async () => CFG),
        printBytes: vi.fn(async (build: (c: unknown) => Uint8Array) => {
            build({ codePage: 'CP850', codePageIndex: 2 });
            await (over.print ?? (async () => undefined))();
        }),
        printTest: vi.fn(),
    } as unknown as PrintService;
    const rt = fakeRealtime();
    return { api, store, service, rt, pending: api.pending as unknown as ReturnType<typeof vi.fn> };
}

const flush = () => act(async () => { await vi.advanceTimersByTimeAsync(0); });
const tick = (ms: number) => act(async () => { await vi.advanceTimersByTimeAsync(ms); });

function mount(s: ReturnType<typeof setup>, o: { enabled?: boolean; branchId?: number | null } = {}) {
    return renderHook(() =>
        useKitchenPrinter({ api: s.api, service: s.service, store: s.store, realtime: s.rt, branchId: o.branchId === undefined ? 3 : o.branchId, enabled: o.enabled ?? true }),
    );
}

describe('useKitchenPrinter', () => {
    beforeEach(() => {
        vi.useFakeTimers();
        app.listeners.length = 0;
    });
    afterEach(() => vi.useRealTimers());

    it('does not call pending without the COCINA role (enabled=false) and reports off', async () => {
        const s = setup();
        const h = mount(s, { enabled: false });
        await flush();
        s.rt.emit('KITCHEN_PRINT_JOB');
        await tick(60_000);
        expect(s.pending).not.toHaveBeenCalled();
        expect(h.result.current.status).toBe('off');
    });

    it('never calls the API with a null branch', async () => {
        const s = setup();
        const h = mount(s, { branchId: null });
        await flush();
        s.rt.emit('KITCHEN_PRINT_JOB');
        await tick(60_000);
        expect(s.pending).not.toHaveBeenCalled();
        expect(h.result.current.status).toBe('off');
    });

    it('runs a cycle on mount and every 30 s', async () => {
        const s = setup();
        mount(s);
        await flush();
        expect(s.pending).toHaveBeenCalledTimes(1);
        expect(s.pending).toHaveBeenCalledWith(3);
        await tick(30_000);
        expect(s.pending).toHaveBeenCalledTimes(2);
    });

    it('runs a cycle on each print trigger event and prints the job', async () => {
        const s = setup({ pending: async () => [{ id: 1, createdAt: '2026-11-21T10:00:00.000Z' }] });
        const h = mount(s);
        await flush();
        const before = s.pending.mock.calls.length;
        for (const type of ['KITCHEN_PRINT_JOB', 'ORDER_SENT_TO_KITCHEN', 'ORDER_UPDATE']) {
            s.rt.emit(type);
            await flush();
        }
        expect(s.pending.mock.calls.length).toBe(before + 3);
        expect((s.service.printBytes as ReturnType<typeof vi.fn>).mock.calls.length).toBeGreaterThan(0);
        expect(s.api.confirm).toHaveBeenCalledWith(1, 'tok');
        expect(h.result.current.status).toBe('ok');
    });

    it('runs the cycle on reconnect (CONNECTED) and on app resume', async () => {
        const s = setup();
        mount(s);
        await flush();
        const n = s.pending.mock.calls.length;
        s.rt.emit('CONNECTED');
        await flush();
        expect(s.pending.mock.calls.length).toBe(n + 1);
        const resume = app.listeners.find((l) => l.event === 'resume');
        expect(resume).toBeTruthy();
        resume!.cb();
        await flush();
        expect(s.pending.mock.calls.length).toBe(n + 2);
    });

    it('never runs two cycles at once and schedules exactly one follow-up for triggers mid-cycle', async () => {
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
        expect(calls).toBe(1); // still the first cycle only
        release();
        await flush();
        expect(calls).toBe(2); // exactly one follow-up
        await flush();
        expect(calls).toBe(2);
    });

    it('a printer failure sets status error with the message; the next good cycle clears it', async () => {
        let fail = true;
        const s = setup({
            pending: async () => [{ id: 1, createdAt: '2026-11-21T10:00:00.000Z' }],
            print: async () => {
                if (fail) throw new PrinterError('unavailable');
            },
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

    it('a printer that is not ready (not bonded, Bluetooth off) claims nothing and shows the error', async () => {
        let ready = false;
        const s = setup({ pending: async () => [{ id: 1, createdAt: '2026-11-21T10:00:00.000Z' }] });
        const service = { ...s.service, ready: vi.fn(async () => { if (!ready) throw new PrinterError('unavailable'); }) } as unknown as PrintService;
        const h = renderHook(() => useKitchenPrinter({ api: s.api, service, store: s.store, realtime: s.rt, branchId: 3, enabled: true }));
        await flush();
        expect(s.pending).not.toHaveBeenCalled();
        expect(s.api.claim).not.toHaveBeenCalled();
        expect(h.result.current.status).toBe('error');
        expect(h.result.current.lastError).toBe('Impresora apagada o fuera de alcance');
        ready = true;
        await tick(30_000);
        expect(s.api.claim).toHaveBeenCalled();
        expect(h.result.current.status).toBe('ok');
    });

    it('a hung printer (timeout) stops claiming during the back-off window', async () => {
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
        expect(s.api.claim).toHaveBeenCalledTimes(1);
        await tick(30_000);
        expect((s.api.claim as unknown as ReturnType<typeof vi.fn>).mock.calls.length).toBeGreaterThan(1);
    });

    it('a failed print gives the claim back to the server', async () => {
        const s = setup({ pending: async () => [{ id: 1, createdAt: '2026-11-21T10:00:00.000Z' }], print: async () => { throw new PrinterError('io'); } });
        const release = vi.fn(async () => true);
        const api = { ...s.api, releaseClaim: release } as unknown as KitchenPrintApi;
        renderHook(() => useKitchenPrinter({ api, service: s.service, store: s.store, realtime: s.rt, branchId: 3, enabled: true }));
        await flush();
        expect(release).toHaveBeenCalledWith(1, 'tok');
    });

    it('reprint uses reprintBatch with the batch id', async () => {
        const s = setup();
        const h = mount(s);
        await flush();
        await act(async () => {
            await h.result.current.reprint(42);
        });
        expect(s.api.reprintBatch).toHaveBeenCalledWith(42, 3);
        expect((s.service.printBytes as ReturnType<typeof vi.fn>).mock.calls.length).toBe(1);
    });

    it('stops everything on unmount', async () => {
        const s = setup();
        const h = mount(s);
        await flush();
        h.unmount();
        const n = s.pending.mock.calls.length;
        s.rt.emit('KITCHEN_PRINT_JOB');
        await tick(60_000);
        expect(s.pending.mock.calls.length).toBe(n);
        expect(app.listeners.every((l) => (l.remove as ReturnType<typeof vi.fn>).mock.calls.length === 1)).toBe(true);
    });

    it('keeps the error while the only pending job is still leased (claim claimed:false); clears when nothing is pending', async () => {
        let fail = true;
        let jobs = [{ id: 1, createdAt: '2026-11-21T10:00:00.000Z' }];
        const s = setup({
            pending: async () => jobs,
            print: async () => {
                if (fail) throw new PrinterError('unavailable');
            },
        });
        const h = mount(s);
        await flush();
        expect(h.result.current.status).toBe('error');
        (s.api.claim as ReturnType<typeof vi.fn>).mockResolvedValue({ claimed: false });
        await tick(30_000);
        expect(h.result.current.status).toBe('error');
        expect(h.result.current.lastError).toBe('Impresora apagada o fuera de alcance');
        jobs = [];
        await tick(30_000);
        expect(h.result.current.status).toBe('ok');
    });

    it('shows the server Spanish message for API failures in cycles and reprint, never raw axios text', async () => {
        const axiosLike = Object.assign(new Error('Request failed with status code 409'), {
            isAxiosError: true,
            response: { status: 409, data: { message: 'La tanda no tiene líneas para imprimir' } },
        });
        const s = setup({ pending: async () => Promise.reject(axiosLike) });
        (s.api.reprintBatch as ReturnType<typeof vi.fn>).mockRejectedValue(axiosLike);
        const h = mount(s);
        await flush();
        expect(h.result.current.status).toBe('error');
        expect(h.result.current.lastError).toContain('La tanda no tiene líneas para imprimir');
        let msg = '';
        await act(async () => {
            await h.result.current.reprint(7).catch((e: Error) => {
                msg = e.message;
            });
        });
        expect(msg).toContain('La tanda no tiene líneas para imprimir');
        expect(msg).not.toContain('status code');
    });

    it('a queued follow-up does not run after enabled turns false', async () => {
        let release!: () => void;
        let calls = 0;
        const s = setup({
            pending: () => {
                calls++;
                return calls === 1 ? new Promise((r) => { release = () => r([]); }) : Promise.resolve([]);
            },
        });
        const h = renderHook((p: { enabled: boolean }) =>
            useKitchenPrinter({ api: s.api, service: s.service, store: s.store, realtime: s.rt, branchId: 3, enabled: p.enabled }),
            { initialProps: { enabled: true } },
        );
        await flush();
        s.rt.emit('KITCHEN_PRINT_JOB'); // queues the follow-up
        h.rerender({ enabled: false });
        release();
        await flush();
        await tick(60_000);
        expect(calls).toBe(1);
    });
});
