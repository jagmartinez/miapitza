import { createPrintQueue } from './printQueue';
import { PrinterError, printerErrorMessage } from './transport';
import { createWebSerialTransport } from './webSerialTransport';
import { loadPrinterConfig, type WebPrinterConfig } from './webPrinterConfig';
import { showPrintNotice } from './printNotice';

const transport = createWebSerialTransport();
const queue = createPrintQueue(transport);

/** Hay impresora de SALÓN configurada y el navegador soporta Web Serial. Nunca abre diálogos (el emparejamiento vive en /impresora). */
export function salonPrinterReady(): boolean {
  const c = loadPrinterConfig();
  return !!c && c.role === 'SALON' && transport.isSupported();
}

export async function printSalonTicket(build: (cfg: WebPrinterConfig) => Uint8Array): Promise<void> {
  const cfg = loadPrinterConfig();
  if (!cfg || cfg.role !== 'SALON') throw new PrinterError('not-configured');
  await queue.run(build(cfg));
}

/** Abre el documento HTML en una ventana de impresión (método anterior). Debe llamarse desde un clic. */
export function openHtmlWindow(html: string): boolean {
  const w = window.open('', '_blank');
  if (!w) return false;
  try {
    w.document.write(html);
    w.document.close();
    w.focus();
    window.setTimeout(() => { if (!w.closed) w.print(); }, 250);
    return true;
  } catch {
    if (!w.closed) w.close();
    return false;
  }
}

/**
 * Imprime en la impresora de salón. Un fallo nunca se propaga: queda un aviso con "Reintentar" y "Usar método anterior".
 * Devuelve true si imprimió.
 */
export async function printWithFallback(opts: {
  label: string;
  build: (cfg: WebPrinterConfig) => Uint8Array;
  legacy: () => void;
}): Promise<boolean> {
  const run = async (): Promise<boolean> => {
    try {
      await printSalonTicket(opts.build);
      showPrintNotice(null);
      return true;
    } catch (cause) {
      const reason = cause instanceof PrinterError ? printerErrorMessage(cause.kind) : 'Error al enviar a la impresora';
      showPrintNotice({ message: `No se pudo imprimir ${opts.label}: ${reason}.`, retry: run, legacy: opts.legacy });
      return false;
    }
  };
  return run();
}
