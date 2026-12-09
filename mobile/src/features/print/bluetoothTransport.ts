import { PrinterError, type PrinterTransport } from '@web/printing/transport';
import { BluetoothPrinter, type BluetoothPrinterPlugin } from './printerConfig';

function toBase64(bytes: Uint8Array): string {
    let bin = '';
    for (let i = 0; i < bytes.length; i += 0x8000) bin += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
    return btoa(bin);
}

/** Maps a native rejection to a PrinterError by its `code`. */
function mapNative(e: unknown): PrinterError {
    if (e instanceof PrinterError) return e;
    const code = String((e as { code?: unknown })?.code ?? '').toLowerCase();
    if (code === 'unavailable') return new PrinterError('unavailable', { cause: e });
    if (code === 'permission') return new PrinterError('permission', { cause: e });
    return new PrinterError('io', { cause: e });
}

/**
 * Readiness check before the kitchen cycle claims a job: configured address, permission already granted,
 * Bluetooth on and the printer still bonded. Never asks for the permission and never connects.
 */
export function createBluetoothReady(
    getAddress: () => Promise<string | null>,
    plugin: BluetoothPrinterPlugin = BluetoothPrinter,
): () => Promise<void> {
    return async () => {
        const address = await getAddress();
        if (!address) throw new PrinterError('not-configured');
        let granted: boolean;
        try {
            granted = (await plugin.checkPermission()).granted;
        } catch (e) {
            throw mapNative(e);
        }
        if (!granted) throw new PrinterError('permission');
        let devices: { address: string }[];
        try {
            ({ devices } = await plugin.listBonded());
        } catch (e) {
            throw mapNative(e);
        }
        if (!devices.some((d) => d.address.toLowerCase() === address.toLowerCase())) throw new PrinterError('not-configured');
    };
}

/** Never asks for the permission: automatic printing must not open dialogs (only the Impresora screen requests it). */
export function createBluetoothTransport(
    getAddress: () => Promise<string | null>,
    plugin: BluetoothPrinterPlugin = BluetoothPrinter,
): PrinterTransport {
    return {
        isSupported: () => true,
        async send(bytes) {
            const address = await getAddress();
            if (!address) throw new PrinterError('not-configured');
            let granted: boolean;
            try {
                granted = (await plugin.checkPermission()).granted;
            } catch (e) {
                throw mapNative(e);
            }
            if (!granted) throw new PrinterError('permission');
            try {
                await plugin.send({ address, base64: toBase64(bytes) });
            } catch (e) {
                throw mapNative(e);
            }
        },
    };
}
