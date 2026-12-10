import { invoiceTicket, orderTicket } from '@web/printing/escpos/templates';
import { PrinterError } from '@web/printing/transport';
import { printOrShare, printOut, PrinterUnavailable, setPrintService } from './printOut';

const share = vi.fn();
const writeFile = vi.fn();
const readdir = vi.fn();
const deleteFile = vi.fn();
vi.mock('@capacitor/share', () => ({ Share: { share: (...a: unknown[]) => share(...a) } }));
vi.mock('@capacitor/filesystem', () => ({ Filesystem: { writeFile: (...a: unknown[]) => writeFile(...a), readdir: (...a: unknown[]) => readdir(...a), deleteFile: (...a: unknown[]) => deleteFile(...a) }, Directory: { Cache: 'CACHE' } }));

beforeEach(() => {
    share.mockReset().mockResolvedValue({});
    readdir.mockReset().mockResolvedValue({ files: [] });
    deleteFile.mockReset().mockResolvedValue(undefined);
    writeFile.mockReset().mockResolvedValue({ uri: 'file:///cache/x.pdf' });
});

describe('printOut', () => {
    it('print falls back to share when no printer', async () => {
        const out = { print: vi.fn().mockRejectedValue(new PrinterUnavailable()), shareText: vi.fn().mockResolvedValue(undefined) };
        await expect(printOrShare(out, 'ticket')).resolves.toBe('shared');
        expect(out.shareText).toHaveBeenCalledWith('ticket');
        // The shipped print is the documented stub: it has no printer.
        await expect(printOut.print('x')).rejects.toBeInstanceOf(PrinterUnavailable);
    });

    it('a real print error is not swallowed into a share', async () => {
        const out = { print: vi.fn().mockRejectedValue(new Error('Bluetooth caído')), shareText: vi.fn() };
        await expect(printOrShare(out, 'ticket')).rejects.toThrow('Bluetooth caído');
        expect(out.shareText).not.toHaveBeenCalled();
    });

    it('shareText opens the share sheet and ignores a cancelled sheet', async () => {
        await printOut.shareText('hola');
        expect(share).toHaveBeenCalledWith(expect.objectContaining({ text: 'hola' }));
        share.mockRejectedValueOnce(new Error('Share canceled'));
        await expect(printOut.shareText('hola')).resolves.toBeUndefined();
        share.mockRejectedValueOnce(new Error('boom'));
        await expect(printOut.shareText('hola')).rejects.toThrow('boom');
    });

    it('sharePdf writes the blob in the cache directory and shares the file', async () => {
        await printOut.sharePdf(new Blob(['%PDF-1.4'], { type: 'application/pdf' }), 'factura 12/3.pdf');
        expect(writeFile).toHaveBeenCalledWith({ path: 'factura_12_3.pdf', data: btoa('%PDF-1.4'), directory: 'CACHE' });
        expect(share).toHaveBeenCalledWith(expect.objectContaining({ url: 'file:///cache/x.pdf' }));
    });

    it('sharePdf removes cached PDFs older than a day, keeps recent ones and survives a cleanup failure', async () => {
        const now = Date.now();
        readdir.mockResolvedValue({ files: [{ name: 'factura-old.pdf', mtime: now - 3 * 86_400_000 }, { name: 'factura-new.pdf', mtime: now - 1000 }, { name: 'foto.jpg', mtime: now - 9 * 86_400_000 }] });
        await printOut.sharePdf(new Blob(['%PDF']), 'factura-1.pdf');
        expect(deleteFile).toHaveBeenCalledTimes(1);
        expect(deleteFile).toHaveBeenCalledWith({ path: 'factura-old.pdf', directory: 'CACHE' });
        readdir.mockRejectedValue(new Error('nope'));
        await printOut.sharePdf(new Blob(['%PDF']), 'factura-2.pdf');
        expect(share).toHaveBeenCalledTimes(2);
    });
});

describe('printOut.printInvoice', () => {
    const cfg = { codePage: 'CP850', codePageIndex: 2 };
    const snap = { orderId: 7, items: [{ name: 'Pizza', quantity: 1, price: 10, subtotal: 10 }], grossSubtotal: 10, discount: 0, subtotal: 10, tax: 0, tipAmount: 0, total: 10, branchName: 'Centro', companyName: 'Mia', companyRuc: '1', date: '2026-12-08T18:42:00Z', invoiceNumber: 'PRE-1', currencySymbol: 'C$' } as never;
    afterEach(() => setPrintService(null));

    it('prints the cuenta with invoiceTicket and the configured code page', async () => {
        const printBytes = vi.fn().mockResolvedValue(undefined);
        setPrintService({ config: async () => cfg, printBytes, printTest: vi.fn() } as never);
        await printOut.printInvoice(async () => snap, 'cuenta');
        const build = printBytes.mock.calls[0][0] as (c: unknown) => Uint8Array;
        expect(Array.from(build(cfg))).toEqual(Array.from(invoiceTicket(snap, 'cuenta', cfg as never)));
    });

    it('without configuration it fails not-configured before loading anything', async () => {
        const load = vi.fn();
        setPrintService({ config: async () => null, printBytes: vi.fn(), printTest: vi.fn() } as never);
        await expect(printOut.printInvoice(load, 'factura')).rejects.toMatchObject({ kind: 'not-configured' });
        await expect(printOut.printInvoice(load, 'factura')).rejects.toBeInstanceOf(PrinterError);
        expect(load).not.toHaveBeenCalled();
        await expect(printOut.configured()).resolves.toBe(false);
    });
});

describe('printOut.printOrder', () => {
    const cfg = { codePage: 'CP850', codePageIndex: 2 };
    const order = { table: 'Mesa 5', date: '2026-12-08T18:42:00Z', currencySymbol: 'C$', items: [{ quantity: 1, name: 'Pizza', modifiers: [], notes: null, subtotal: 10 }], subtotal: 10, tax: 1.5, total: 11.5 };
    afterEach(() => setPrintService(null));

    it('prints the order ticket with the configured code page', async () => {
        const printBytes = vi.fn().mockResolvedValue(undefined);
        setPrintService({ config: async () => cfg, printBytes, printTest: vi.fn() } as never);
        await printOut.printOrder(order);
        const build = printBytes.mock.calls[0][0] as (c: unknown) => Uint8Array;
        expect(Array.from(build(cfg))).toEqual(Array.from(orderTicket(order, cfg as never)));
    });

    it('fails not-configured without a printer and unavailable without a print service', async () => {
        const printBytes = vi.fn();
        setPrintService({ config: async () => null, printBytes, printTest: vi.fn() } as never);
        await expect(printOut.printOrder(order)).rejects.toMatchObject({ kind: 'not-configured' });
        expect(printBytes).not.toHaveBeenCalled();
        setPrintService(null);
        await expect(printOut.printOrder(order)).rejects.toBeInstanceOf(PrinterUnavailable);
    });
});
