import { registerPlugin } from '@capacitor/core';
import type { DevicePrinterConfig } from '../../core/session';

export type { DevicePrinterConfig };

/** Native Bluetooth (RFCOMM/SPP) bridge; implemented in Java (BluetoothPrinter plugin). */
export interface BluetoothPrinterPlugin {
    listBonded(): Promise<{ devices: { name: string; address: string }[] }>;
    checkPermission(): Promise<{ granted: boolean }>;
    requestPermission(): Promise<{ granted: boolean }>;
    send(o: { address: string; base64: string }): Promise<void>;
}

export const BluetoothPrinter = registerPlugin<BluetoothPrinterPlugin>('BluetoothPrinter');
