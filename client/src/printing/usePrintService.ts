import { useCallback, useEffect, useState } from 'react';
import { createPrintQueue } from './printQueue';
import { PrinterError } from './transport';
import { testPage } from './escpos/templates';
import { createWebSerialTransport } from './webSerialTransport';
import { clearPrinterConfig, loadPrinterConfig, savePrinterConfig, type WebPrinterConfig } from './webPrinterConfig';

// Un solo transporte y una sola cola por pestaña: un trabajo a la vez.
const transport = createWebSerialTransport();
const queue = createPrintQueue(transport);

/** Envío directo a la cola de la pestaña (ciclo automático de cocina). */
export const printBytes = (bytes: Uint8Array): Promise<void> => queue.run(bytes);

/** Lanza PrinterError('not-configured') si este navegador no tiene un puerto emparejado (sin abrir diálogos). */
export async function ensurePrinterPaired(): Promise<void> {
  if (!(await transport.isPaired().catch(() => false))) throw new PrinterError('not-configured');
}

/** Web Serial disponible en este navegador (sin abrir diálogos). */
export const isWebSerialSupported = (): boolean => transport.isSupported();

export function usePrintService() {
  const [config, setConfig] = useState<WebPrinterConfig | null>(() => loadPrinterConfig());
  const [paired, setPaired] = useState(false);
  const supported = transport.isSupported();

  const refresh = useCallback(async () => setPaired(await transport.isPaired().catch(() => false)), []);
  useEffect(() => { void refresh(); }, [refresh]);

  const saveConfig = useCallback((c: WebPrinterConfig) => {
    savePrinterConfig(c);
    setConfig(c);
  }, []);

  /** Quita la impresora: borra la configuración (vuelve el método anterior) y olvida el puerto. */
  const removePrinter = useCallback(async () => {
    clearPrinterConfig();
    setConfig(null);
    await transport.forgetAll().catch(() => undefined);
    await refresh();
  }, [refresh]);

  /** Debe llamarse directamente desde un clic (requestPort exige gesto del usuario). */
  const pair = useCallback(async () => {
    await transport.pair();
    await refresh();
  }, [refresh]);

  const printTest = useCallback(async () => {
    const c = config;
    if (!c) return;
    await queue.run(testPage({ codePage: c.codePage, codePageIndex: c.codePageIndex }));
  }, [config]);

  return { supported, paired, config, saveConfig, removePrinter, pair, printTest };
}
