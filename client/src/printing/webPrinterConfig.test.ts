import { describe, expect, it } from 'vitest';
import { PRINTER_CONFIG_KEY, clearPrinterConfig, defaultPrinterConfig, loadPrinterConfig, savePrinterConfig } from './webPrinterConfig';

function memStorage() {
  const m = new Map<string, string>();
  return {
    getItem: (k: string) => m.get(k) ?? null,
    setItem: (k: string, v: string) => void m.set(k, v),
    removeItem: (k: string) => void m.delete(k),
  };
}

describe('webPrinterConfig', () => {
  it('clearPrinterConfig deja el navegador sin impresora (método anterior)', () => {
    const storage = memStorage();
    savePrinterConfig(defaultPrinterConfig(3), storage);
    expect(loadPrinterConfig(storage)).not.toBeNull();
    clearPrinterConfig(storage);
    expect(storage.getItem(PRINTER_CONFIG_KEY)).toBeNull();
    expect(loadPrinterConfig(storage)).toBeNull();
  });
});
