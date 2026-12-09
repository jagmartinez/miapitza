import { DEFAULT_CODEPAGE_INDEX, type CodePage } from './escpos';

export type PrinterRole = 'SALON' | 'COCINA';

export interface WebPrinterConfig {
  role: PrinterRole;
  codePage: CodePage;
  codePageIndex: number;
  branchId: number | null;
}

export const PRINTER_CONFIG_KEY = 'printer.config.v1';
export const CODE_PAGES: CodePage[] = ['CP850', 'CP858', 'WPC1252'];

export function defaultPrinterConfig(branchId: number | null = null): WebPrinterConfig {
  return { role: 'SALON', codePage: 'CP850', codePageIndex: DEFAULT_CODEPAGE_INDEX.CP850, branchId };
}

export function loadPrinterConfig(storage?: Pick<Storage, 'getItem'>): WebPrinterConfig | null {
  try {
    storage ??= localStorage;
    const raw = storage.getItem(PRINTER_CONFIG_KEY);
    if (!raw) return null;
    const c = JSON.parse(raw) as Partial<WebPrinterConfig>;
    if ((c.role !== 'SALON' && c.role !== 'COCINA') || !c.codePage || !CODE_PAGES.includes(c.codePage)) return null;
    return {
      role: c.role,
      codePage: c.codePage,
      codePageIndex: typeof c.codePageIndex === 'number' ? c.codePageIndex : DEFAULT_CODEPAGE_INDEX[c.codePage],
      branchId: typeof c.branchId === 'number' ? c.branchId : null,
    };
  } catch {
    return null;
  }
}

export function savePrinterConfig(c: WebPrinterConfig, storage: Pick<Storage, 'setItem'> = localStorage): void {
  storage.setItem(PRINTER_CONFIG_KEY, JSON.stringify(c));
}

/** Quita la impresora de este navegador: cuentas, facturas y comandas vuelven al método anterior. */
export function clearPrinterConfig(storage: Pick<Storage, 'removeItem'> = localStorage): void {
  storage.removeItem(PRINTER_CONFIG_KEY);
}
