import { createPrintQueue } from '@web/printing/printQueue';
import { PrinterError, type PrinterTransport } from '@web/printing/transport';
import type { EscPosConfig } from '@web/printing/escpos';
import { testPage } from '@web/printing/escpos/templates';
import type { DevicePrinterConfig } from '../../core/session';

/** Native tries three connection strategies (6 s each) inside 22 s; the queue waits a bit longer. */
const BLUETOOTH_SEND_TIMEOUT_MS = 25_000;

export interface PrintService {
    config(): Promise<DevicePrinterConfig | null>;
    printBytes(build: (cfg: EscPosConfig) => Uint8Array): Promise<void>;
    printTest(): Promise<void>;
    /** Throws a PrinterError when the printer cannot be used now (no printer, no permission, not bonded, Bluetooth off). Never asks. */
    ready?(): Promise<void>;
}

export function createPrintService(deps: {
    store: { printerConfig(): Promise<DevicePrinterConfig | null> };
    transport: PrinterTransport;
    ready?: () => Promise<void>;
}): PrintService {
    const queue = createPrintQueue(deps.transport, { timeoutMs: BLUETOOTH_SEND_TIMEOUT_MS });
    const config = () => deps.store.printerConfig();
    async function printBytes(build: (cfg: EscPosConfig) => Uint8Array) {
        const cfg = await config();
        if (!cfg) throw new PrinterError('not-configured');
        await queue.run(build({ codePage: cfg.codePage, codePageIndex: cfg.codePageIndex }));
    }
    return { config, printBytes, printTest: () => printBytes(testPage), ...(deps.ready ? { ready: deps.ready } : {}) };
}
