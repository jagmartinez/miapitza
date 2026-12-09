import { PrinterError } from '@web/printing/transport';
import { textDocument } from '@web/printing/escpos/templates';
import { createPrintService } from './printService';
import { fakeTransport } from './fakeTransport';
import { createBluetoothReady, createBluetoothTransport } from './bluetoothTransport';
import { createSessionStore, memoryStore, type DevicePrinterConfig } from '../../core/session';
import { printOrShare, printOut, setPrintService } from './printOut';

const cfg: DevicePrinterConfig = { address: 'AA:BB', name: 'POS-80', role: 'COCINA', codePage: 'CP858', codePageIndex: 19 };

afterEach(() => setPrintService(null));

describe('printService', () => {
    it('without config fails with not-configured and sends nothing', async () => {
        const transport = fakeTransport();
        const svc = createPrintService({ store: createSessionStore(memoryStore()), transport });
        await expect(svc.printBytes(() => new Uint8Array([1]))).rejects.toMatchObject({ kind: 'not-configured' });
        expect(transport.sent).toHaveLength(0);
    });

    it('with config builds bytes with the configured code page index', async () => {
        const store = createSessionStore(memoryStore());
        await store.savePrinterConfig(cfg);
        const transport = fakeTransport();
        const svc = createPrintService({ store, transport });
        await svc.printBytes((c) => {
            expect(c).toEqual({ codePage: 'CP858', codePageIndex: 19 });
            return textDocument('hola', c);
        });
        expect(transport.sent).toHaveLength(1);
        const bytes = Array.from(transport.sent[0]);
        expect(bytes.slice(0, 5)).toEqual([0x1b, 0x40, 0x1b, 0x74, 19]); // ESC @, ESC t 19
        await svc.printTest();
        expect(transport.sent).toHaveLength(2);
    });

    it('config store round-trips and clears', async () => {
        const store = createSessionStore(memoryStore());
        expect(await store.printerConfig()).toBeNull();
        await store.savePrinterConfig(cfg);
        expect(await store.printerConfig()).toEqual(cfg);
        await store.clearPrinterConfig();
        expect(await store.printerConfig()).toBeNull();
    });

    it('clearDevice drops the printer config but keeps pending confirmations', async () => {
        const store = createSessionStore(memoryStore());
        await store.savePrinterConfig(cfg);
        await store.pendingPrintConfirms().add({ jobId: 5, token: 't' });
        await store.clearDevice();
        expect(await store.printerConfig()).toBeNull();
        expect(await store.pendingPrintConfirms().list()).toEqual([{ jobId: 5, token: 't' }]);
    });

    it('persists pending confirmations and branch id', async () => {
        const mem = memoryStore();
        const a = createSessionStore(mem);
        await Promise.all([a.pendingPrintConfirms().add({ jobId: 1, token: 'x' }), a.pendingPrintConfirms().add({ jobId: 2, token: 'y' })]);
        await a.pendingPrintConfirms().add({ jobId: 1, token: 'z' });
        await a.pendingPrintConfirms().remove(2);
        expect(await createSessionStore(mem).pendingPrintConfirms().list()).toEqual([{ jobId: 1, token: 'z' }]);
        expect(await a.branchId()).toBeNull();
        await a.saveBranchId(7);
        expect(await a.branchId()).toBe(7);
    });
});

describe('bluetoothTransport', () => {
    const plugin = () => ({
        listBonded: vi.fn(),
        checkPermission: vi.fn().mockResolvedValue({ granted: true }),
        requestPermission: vi.fn(),
        send: vi.fn().mockResolvedValue(undefined),
    });

    it('sends base64 after checking the permission', async () => {
        const p = plugin();
        await createBluetoothTransport(async () => 'AA:BB', p).send(new Uint8Array([1, 2, 3]));
        expect(p.send).toHaveBeenCalledWith({ address: 'AA:BB', base64: btoa('\x01\x02\x03') });
    });

    it('denied permission is permission error without requesting it nor sending', async () => {
        const p = plugin();
        p.checkPermission.mockResolvedValue({ granted: false });
        await expect(createBluetoothTransport(async () => 'AA:BB', p).send(new Uint8Array([1]))).rejects.toMatchObject({ kind: 'permission' });
        expect(p.requestPermission).not.toHaveBeenCalled();
        expect(p.send).not.toHaveBeenCalled();
    });

    it('maps native codes and missing address', async () => {
        const p = plugin();
        p.send.mockRejectedValueOnce({ code: 'unavailable' }).mockRejectedValueOnce({ code: 'io' }).mockRejectedValueOnce(new Error('x'));
        const t = createBluetoothTransport(async () => 'AA:BB', p);
        await expect(t.send(new Uint8Array([1]))).rejects.toMatchObject({ kind: 'unavailable' });
        await expect(t.send(new Uint8Array([1]))).rejects.toMatchObject({ kind: 'io' });
        await expect(t.send(new Uint8Array([1]))).rejects.toMatchObject({ kind: 'io' });
        await expect(createBluetoothTransport(async () => null, p).send(new Uint8Array([1]))).rejects.toMatchObject({ kind: 'not-configured' });
    });
});

describe('createBluetoothReady (kitchen cycle gate)', () => {
    const plugin = (devices: { name: string; address: string }[] = [{ name: 'POS-80', address: 'aa:bb' }]) => ({
        listBonded: vi.fn().mockResolvedValue({ devices }),
        checkPermission: vi.fn().mockResolvedValue({ granted: true }),
        requestPermission: vi.fn(),
        send: vi.fn(),
    });

    it('ready when the configured printer is bonded and the permission granted; never asks nor sends', async () => {
        const p = plugin();
        await expect(createBluetoothReady(async () => 'AA:BB', p)()).resolves.toBeUndefined();
        expect(p.requestPermission).not.toHaveBeenCalled();
        expect(p.send).not.toHaveBeenCalled();
    });

    it('no address -> not-configured; denied -> permission; not bonded -> not-configured; Bluetooth off -> unavailable', async () => {
        const p = plugin();
        await expect(createBluetoothReady(async () => null, p)()).rejects.toMatchObject({ kind: 'not-configured' });
        p.checkPermission.mockResolvedValueOnce({ granted: false });
        await expect(createBluetoothReady(async () => 'AA:BB', p)()).rejects.toMatchObject({ kind: 'permission' });
        await expect(createBluetoothReady(async () => 'CC:DD', p)()).rejects.toMatchObject({ kind: 'not-configured' });
        p.listBonded.mockRejectedValueOnce({ code: 'UNAVAILABLE' });
        await expect(createBluetoothReady(async () => 'AA:BB', p)()).rejects.toMatchObject({ kind: 'unavailable' });
        expect(p.requestPermission).not.toHaveBeenCalled();
    });

    it('printService exposes the readiness check only when given one', async () => {
        const store = createSessionStore(memoryStore());
        const ready = vi.fn(async () => undefined);
        expect(createPrintService({ store, transport: fakeTransport(), ready }).ready).toBe(ready);
        expect(createPrintService({ store, transport: fakeTransport() }).ready).toBeUndefined();
    });
});

describe('printOut with the print service', () => {
    const share = { shareText: vi.fn().mockResolvedValue(undefined) };
    beforeEach(() => share.shareText.mockClear());

    async function wire(config: DevicePrinterConfig | null) {
        const store = createSessionStore(memoryStore());
        if (config) await store.savePrinterConfig(config);
        const transport = fakeTransport();
        setPrintService(createPrintService({ store, transport }));
        return transport;
    }

    it('prints when a printer is configured', async () => {
        const t = await wire(cfg);
        await expect(printOrShare({ print: printOut.print, ...share }, 'ticket')).resolves.toBe('printed');
        expect(t.sent).toHaveLength(1);
        expect(share.shareText).not.toHaveBeenCalled();
    });

    it('shares when there is no printer configured', async () => {
        await wire(null);
        await expect(printOrShare({ print: printOut.print, ...share }, 'ticket')).resolves.toBe('shared');
        expect(share.shareText).toHaveBeenCalledWith('ticket');
    });

    it.each(['io', 'timeout', 'unavailable'] as const)('shares on a %s printer error', async (kind) => {
        const out = { print: vi.fn().mockRejectedValue(new PrinterError(kind)), ...share };
        await expect(printOrShare(out, 'ticket')).resolves.toBe('shared');
    });
});
