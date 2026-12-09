import { createPrintQueue } from '@web/printing/printQueue';
import { PrinterError, type PrinterTransport } from '@web/printing/transport';
import type { EscPosConfig } from '@web/printing/escpos';
import { testPage } from '@web/printing/escpos/templates';
import type { DevicePrinterConfig } from '../../core/session';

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
    const queue = createPrintQueue(deps.transport);
    const config = () => deps.store.printerConfig();
    async function printBytes(build: (cfg: EscPosConfig) => Uint8Array) {
        const cfg = await config();
        if (!cfg) throw new PrinterError('not-configured');
        await queue.run(build({ codePage: cfg.codePage, codePageIndex: cfg.codePageIndex }));
    }
    return { config, printBytes, printTest: () => printBytes(testPage), ...(deps.ready ? { ready: deps.ready } : {}) };
}
