export interface PrinterTransport {
  isSupported(): boolean;
  send(bytes: Uint8Array): Promise<void>;
}

export type PrinterErrorKind = 'unavailable' | 'permission' | 'unsupported' | 'timeout' | 'io' | 'not-configured';

export class PrinterError extends Error {
  kind: PrinterErrorKind;
  constructor(kind: PrinterErrorKind, message?: string) {
    super(message ?? printerErrorMessage(kind));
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
