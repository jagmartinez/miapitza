// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const printBytes = vi.fn<(b: Uint8Array) => Promise<void>>();
vi.mock('./usePrintService', () => ({ printBytes: (b: Uint8Array) => printBytes(b), isWebSerialSupported: () => (globalThis as { __serial?: boolean }).__serial === true }));

import { getPrintNotice, showPrintNotice } from './printNotice';
import { PrinterError } from './transport';
import { PRINTER_CONFIG_KEY } from './webPrinterConfig';
import { openHtmlWindow, printWithFallback, salonPrinterReady } from './salonPrint';

const setConfig = (role: 'SALON' | 'COCINA' | null) => {
  if (role) localStorage.setItem(PRINTER_CONFIG_KEY, JSON.stringify({ role, codePage: 'CP850', codePageIndex: 2, branchId: null }));
  else localStorage.removeItem(PRINTER_CONFIG_KEY);
};

beforeEach(() => {
  printBytes.mockReset();
  showPrintNotice(null);
  setConfig(null);
  (globalThis as { __serial?: boolean }).__serial = true;
});
afterEach(() => vi.restoreAllMocks());

describe('salonPrinterReady', () => {
  it('false sin configuración, con rol COCINA o sin Web Serial', () => {
    expect(salonPrinterReady()).toBe(false);
    setConfig('COCINA');
    expect(salonPrinterReady()).toBe(false);
    setConfig('SALON');
    (globalThis as { __serial?: boolean }).__serial = false;
    expect(salonPrinterReady()).toBe(false);
  });
  it('true con SALÓN y Web Serial', () => {
    setConfig('SALON');
    expect(salonPrinterReady()).toBe(true);
  });
});

describe('printWithFallback', () => {
  const opts = (legacyHtml = vi.fn(() => '<html>x</html>')) => ({ label: 'la factura', build: () => new Uint8Array([1]), legacyHtml });

  it('éxito: imprime y no deja aviso', async () => {
    setConfig('SALON');
    printBytes.mockResolvedValue();
    expect(await printWithFallback(opts())).toBe(true);
    expect(printBytes).toHaveBeenCalledTimes(1);
    expect(getPrintNotice()).toBeNull();
  });

  it('fallo: aviso en español con Reintentar y el método anterior no se abre solo', async () => {
    setConfig('SALON');
    printBytes.mockRejectedValue(new PrinterError('unavailable'));
    const open = vi.spyOn(window, 'open');
    const o = opts();
    expect(await printWithFallback(o)).toBe(false);
    expect(getPrintNotice()?.message).toBe('No se pudo imprimir la factura: Impresora apagada o fuera de alcance.');
    expect(open).not.toHaveBeenCalled();
    expect(o.legacyHtml).not.toHaveBeenCalled();

    printBytes.mockResolvedValue();
    await getPrintNotice()!.retry();
    expect(printBytes).toHaveBeenCalledTimes(2);
    expect(getPrintNotice()).toBeNull();
  });

  it('sin configuración SALÓN falla con aviso (no abre diálogos)', async () => {
    expect(await printWithFallback(opts())).toBe(false);
    expect(printBytes).not.toHaveBeenCalled();
    expect(getPrintNotice()?.message).toContain('Vuelve a emparejar la impresora');
  });

  it('método anterior: abre la ventana HTML y limpia el aviso', async () => {
    setConfig('SALON');
    printBytes.mockRejectedValue(new PrinterError('io'));
    await printWithFallback(opts());
    const w = { document: { write: vi.fn(), close: vi.fn() }, focus: vi.fn(), print: vi.fn(), closed: false, close: vi.fn() };
    vi.spyOn(window, 'open').mockReturnValue(w as unknown as Window);
    getPrintNotice()!.legacy();
    expect(w.document.write).toHaveBeenCalledWith('<html>x</html>');
    expect(getPrintNotice()).toBeNull();
  });

  it('método anterior con ventana bloqueada: avisa en español', async () => {
    setConfig('SALON');
    printBytes.mockRejectedValue(new PrinterError('io'));
    await printWithFallback(opts());
    vi.spyOn(window, 'open').mockReturnValue(null);
    getPrintNotice()!.legacy();
    expect(getPrintNotice()?.message).toMatch(/^El navegador bloqueó la ventana de impresión/);
  });
});

describe('openHtmlWindow', () => {
  it('false si el navegador bloquea la ventana', () => {
    vi.spyOn(window, 'open').mockReturnValue(null);
    expect(openHtmlWindow('<p>x</p>')).toBe(false);
  });
});
