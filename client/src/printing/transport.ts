export interface SendOptions {
  /** La cola abandonó el trabajo: si el envío aún no empezó (p. ej. espera de bloqueo), no debe empezar. */
  signal?: AbortSignal;
  /** El transporte avisa cuando el envío empieza de verdad (bloqueo obtenido); la cola cuenta su tiempo desde ahí. */
  onStart?: () => void;
}

export interface PrinterTransport {
  isSupported(): boolean;
  send(bytes: Uint8Array, opts?: SendOptions): Promise<void>;
}

export type PrinterErrorKind = 'unavailable' | 'permission' | 'unsupported' | 'timeout' | 'io' | 'not-configured';

export class PrinterError extends Error {
  kind: PrinterErrorKind;
  constructor(kind: PrinterErrorKind, messageOrOpts?: string | { cause?: unknown }) {
    const message = typeof messageOrOpts === 'string' ? messageOrOpts : undefined;
    super(message ?? printerErrorMessage(kind));
    if (messageOrOpts && typeof messageOrOpts === 'object' && 'cause' in messageOrOpts) {
      (this as { cause?: unknown }).cause = messageOrOpts.cause;
    }
    this.name = 'PrinterError';
    this.kind = kind;
  }
}

const MESSAGES: Record<PrinterErrorKind, string> = {
  unavailable: 'Impresora apagada o fuera de alcance',
  permission: 'Sin permiso de Bluetooth',
  unsupported: 'Navegador no compatible (usa Chrome)',
  'not-configured': 'Vuelve a emparejar la impresora',
  timeout: 'La impresora no respondió a tiempo',
  io: 'Error al enviar a la impresora',
};

export function printerErrorMessage(kind: PrinterErrorKind): string {
  return MESSAGES[kind];
}
