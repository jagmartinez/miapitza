import { PrinterError, printerErrorMessage } from './transport';
import { isWebSerialSupported, printBytes } from './usePrintService';
import { loadPrinterConfig, type WebPrinterConfig } from './webPrinterConfig';
import { showPrintNotice } from './printNotice';

/** Hay impresora de SALÓN configurada y el navegador soporta Web Serial. Nunca abre diálogos (el emparejamiento vive en /impresora). */
export function salonPrinterReady(): boolean {
  const c = loadPrinterConfig();
  return !!c && c.role === 'SALON' && isWebSerialSupported();
}

export async function printSalonTicket(build: (cfg: WebPrinterConfig) => Uint8Array): Promise<void> {
  const cfg = loadPrinterConfig();
  if (!cfg || cfg.role !== 'SALON') throw new PrinterError('not-configured');
  await printBytes(build(cfg));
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
  /** HTML del documento para el método anterior. */
  legacyHtml: () => string;
}): Promise<boolean> {
  const legacy = () => {
    if (openHtmlWindow(opts.legacyHtml())) {
      showPrintNotice(null);
      return;
    }
    showPrintNotice({
      message: 'El navegador bloqueó la ventana de impresión. Permite ventanas emergentes e inténtalo de nuevo.',
      retry: run,
      legacy,
    });
  };
  const run = async (): Promise<boolean> => {
    try {
      await printSalonTicket(opts.build);
      showPrintNotice(null);
      return true;
    } catch (cause) {
      const reason = cause instanceof PrinterError ? printerErrorMessage(cause.kind) : 'Error al enviar a la impresora';
      showPrintNotice({ message: `No se pudo imprimir ${opts.label}: ${reason}.`, retry: run, legacy });
      return false;
    }
  };
  return run();
}
