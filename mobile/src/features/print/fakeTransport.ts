import { PrinterError, type PrinterErrorKind, type PrinterTransport } from '@web/printing/transport';

export interface FakeTransport extends PrinterTransport {
    sent: Uint8Array[];
    /** Makes the next `times` sends fail with this kind (default: forever). */
    failWith(kind: PrinterErrorKind | null, times?: number): void;
}

export function fakeTransport(): FakeTransport {
    let kind: PrinterErrorKind | null = null;
    let left = Infinity;
    const sent: Uint8Array[] = [];
    return {
        sent,
        isSupported: () => true,
        failWith(k, times = Infinity) {
            kind = k;
            left = times;
        },
        async send(bytes) {
            if (kind && left > 0) {
                left--;
                throw new PrinterError(kind);
            }
            sent.push(bytes);
        },
    };
}
