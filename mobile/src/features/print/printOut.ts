/**
 * Output adapter of the app: what leaves the tablet as paper or as a file.
 *
 *  - `print(text)`: ESC/POS to the paired Bluetooth thermal printer through the print service (see `setPrintService`).
 *    Without a print service it throws `PrinterUnavailable`; without a configured printer, `PrinterError('not-configured')`.
 *  - `shareText(text)`: Android share sheet with the plain text (WhatsApp, mail, a print service...).
 *  - `sharePdf(blob, name)`: writes the file in the app cache and shares it.
 *
 * Callers use `printOrShare`, which falls back to the share sheet when there is no printer.
 * The Capacitor plugins are imported lazily, so they stay out of the initial bundle.
 */
import { PrinterError } from '@web/printing/transport';
import { invoiceTicket, orderTicket, textDocument, type OrderTicketData } from '@web/printing/escpos/templates';
import type { PrintableInvoiceSnapshot } from '@web/utils/invoicePrint';
import type { PrintService } from './printService';

let printService: PrintService | null = null;
/** Wires the Bluetooth print service (called once from createServices). */
export function setPrintService(service: PrintService | null): void {
    printService = service;
}

export class PrinterUnavailable extends Error {
    constructor(message = 'No hay impresora conectada.') {
        super(message);
        this.name = 'PrinterUnavailable';
    }
}

export type InvoiceKind = 'cuenta' | 'factura';

export interface PrintOut {
    print(text: string): Promise<void>;
    /** Whether this tablet has a Bluetooth printer configured (false when unknown). */
    configured(): Promise<boolean>;
    /**
     * Prints the cuenta (pre-invoice) or the factura of an order. `load` is only called once a printer is configured, so a tablet
     * without printer does no work and fails with `PrinterError('not-configured')`.
     */
    printInvoice(load: () => Promise<PrintableInvoiceSnapshot>, kind: InvoiceKind): Promise<void>;
    /** "Imprimir pedido": the non-fiscal ticket of the order as the tablet shows it. Issues nothing on the server. */
    printOrder(order: OrderTicketData): Promise<void>;
    shareText(text: string): Promise<void>;
    sharePdf(blob: Blob, name: string): Promise<void>;
}

/** The user closed the share sheet without choosing anything: not an error. */
const isCancelled = (error: unknown) => /cancel/i.test(error instanceof Error ? error.message : String(error));

function toBase64(blob: Blob): Promise<string> {
    return new Promise((resolve, reject) => {
        const reader = new FileReader();
        reader.onerror = () => reject(reader.error ?? new Error('No se pudo leer el archivo.'));
        reader.onload = () => resolve(String(reader.result).split(',')[1] ?? '');
        reader.readAsDataURL(blob);
    });
}

const DAY_MS = 24 * 60 * 60 * 1000;

/** Fiscal PDFs carry customer data: do not leave them in the cache. Best effort; removes the .pdf files older than a day. */
async function clearOldPdfs(fs: unknown, directory: unknown, keep: string) {
    const api = fs as { readdir(o: { path: string; directory: unknown }): Promise<{ files: { name: string; mtime?: number }[] }>; deleteFile(o: { path: string; directory: unknown }): Promise<void> };
    try {
        const { files } = await api.readdir({ path: '', directory });
        const old = files.filter((f) => f.name !== keep && /\.pdf$/i.test(f.name) && typeof f.mtime === 'number' && Date.now() - f.mtime > DAY_MS);
        await Promise.all(old.map((f) => api.deleteFile({ path: f.name, directory }).catch(() => undefined)));
    } catch {
        // the cache is the OS's to clear anyway
    }
}

/** A file name the file system accepts. */
const safeName = (name: string) => name.replace(/[^\w.\-]+/g, '_') || 'documento.pdf';

export const printOut: PrintOut = {
    async print(text) {
        if (!printService) throw new PrinterUnavailable();
        await printService.printBytes((cfg) => textDocument(text, cfg));
    },
    async configured() {
        try {
            return !!printService && !!(await printService.config());
        } catch {
            return false;
        }
    },
    async printInvoice(load, kind) {
        if (!printService) throw new PrinterUnavailable();
        if (!(await printService.config())) throw new PrinterError('not-configured');
        const snapshot = await load();
        await printService.printBytes((cfg) => invoiceTicket(snapshot, kind, cfg));
    },
    async printOrder(order) {
        if (!printService) throw new PrinterUnavailable();
        if (!(await printService.config())) throw new PrinterError('not-configured');
        await printService.printBytes((cfg) => orderTicket(order, cfg));
    },
    async shareText(text) {
        const { Share } = await import('@capacitor/share');
        try {
            await Share.share({ title: 'Cierre de caja', text, dialogTitle: 'Enviar' });
        } catch (error) {
            if (!isCancelled(error)) throw error;
        }
    },
    async sharePdf(blob, name) {
        const [{ Filesystem, Directory }, { Share }] = await Promise.all([import('@capacitor/filesystem'), import('@capacitor/share')]);
        const file = safeName(name);
        await clearOldPdfs(Filesystem, Directory.Cache, file);
        const { uri } = await Filesystem.writeFile({ path: file, data: await toBase64(blob), directory: Directory.Cache });
        try {
            await Share.share({ title: file, url: uri, dialogTitle: 'Enviar' });
        } catch (error) {
            if (!isCancelled(error)) throw error;
        }
    },
};

/** Print; with no printer or any printer failure, offer the share sheet instead. Any other failure is the caller's to show. */
export async function printOrShare(out: Pick<PrintOut, 'print' | 'shareText'>, text: string): Promise<'printed' | 'shared'> {
    try {
        await out.print(text);
        return 'printed';
    } catch (error) {
        if (!(error instanceof PrinterUnavailable) && !(error instanceof PrinterError)) throw error;
        await out.shareText(text);
        return 'shared';
    }
}
