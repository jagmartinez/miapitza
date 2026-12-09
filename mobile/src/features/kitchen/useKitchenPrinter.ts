import { useCallback, useEffect, useRef, useState } from 'react';
import { App } from '@capacitor/app';
import { kitchenPayload } from '@web/printing/escpos/templates';
import { createClaimBackoff, reprintKitchenBatch, runKitchenPrintCycle, type KitchenPrintApi, type PendingConfirmStore } from '@web/printing/kitchenCycle';
import { PrinterError } from '@web/printing/transport';
import { getApiErrorMessage } from '@web/utils/apiError';
import type { PrintService } from '../print/printService';
import type { KitchenRealtime } from './useKitchenQueue';

export interface UseKitchenPrinterOptions {
    api: KitchenPrintApi;
    service: Pick<PrintService, 'config' | 'printBytes'> & Partial<Pick<PrintService, 'ready'>>;
    store: PendingConfirmStore;
    realtime: KitchenRealtime;
    /** Null = unknown branch: the printer stays off and the API is never called. */
    branchId: number | null;
    /** True when this tablet has a printer configured with the COCINA role. */
    enabled: boolean;
    intervalMs?: number;
}

export type KitchenPrinterStatus = 'off' | 'ok' | 'error';

export interface KitchenPrinter {
    status: KitchenPrinterStatus;
    lastError?: string;
    /** Counts tickets printed by automatic cycles; changes tell the board to refresh "Sin imprimir". */
    printedCount: number;
    reprint(batchId: number): Promise<void>;
}

const CYCLE_MS = 30_000;
const TRIGGERS = ['KITCHEN_PRINT_JOB', 'ORDER_SENT_TO_KITCHEN', 'ORDER_UPDATE', 'CONNECTED'] as const;

function errorText(cause: unknown): string {
    if (cause instanceof PrinterError) return cause.message;
    return getApiErrorMessage(cause, 'No se pudo imprimir');
}

export function useKitchenPrinter(o: UseKitchenPrinterOptions): KitchenPrinter {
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

    const deps = useCallback(async (id: number) => {
        const { api, service, store } = optsRef.current;
        const cfg = await service.config();
        if (!cfg) return null;
        return {
            api,
            store,
            branchId: id,
            ready: service.ready ? () => service.ready!() : undefined,
            print: (bytes: Uint8Array) => service.printBytes(() => bytes),
            render: (p: Parameters<typeof kitchenPayload>[0], opts?: { reprint?: boolean }) =>
                kitchenPayload(p, { codePage: cfg.codePage, codePageIndex: cfg.codePageIndex }, opts),
        };
    }, []);

    const runOnce = useCallback(
        async (id: number) => {
            try {
                const d = await deps(id);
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
                // A job skipped because its claim is still leased (our own failed attempt) proves nothing:
                // only a print, or nothing pending, clears a standing error.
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
            again.current = true; // one follow-up run after the current cycle, never a parallel one
            return;
        }
        running.current = true;
        void (async () => {
            try {
                for (;;) {
                    // Latest options each pass: a queued follow-up must not outlive a disable or a branch change.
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
        let removed = false;
        let handle: { remove: () => Promise<void> } | null = null;
        void App.addListener('resume', trigger)
            .then((h) => {
                if (removed) void h.remove();
                else handle = h;
            })
            .catch(() => undefined); // plugin not synced: the 30 s cycle still runs
        return () => {
            alive.current = false;
            removed = true;
            clearInterval(poll);
            offs.forEach((off) => off());
            if (handle) void handle.remove();
        };
    }, [active, realtime, intervalMs, trigger]);

    const reprint = useCallback(
        async (batchId: number) => {
            const id = optsRef.current.branchId;
            if (id === null) throw new PrinterError('not-configured');
            const d = await deps(id);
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
