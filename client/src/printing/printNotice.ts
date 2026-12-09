/** Aviso de fallo de impresión: el cobro ya está hecho; la pantalla ofrece reintentar o usar la ventana HTML. */
export interface PrintNotice {
  message: string;
  retry: () => Promise<unknown>;
  legacy: () => void;
}

type Listener = (n: PrintNotice | null) => void;
let current: PrintNotice | null = null;
const listeners = new Set<Listener>();

export function showPrintNotice(n: PrintNotice | null): void {
  current = n;
  listeners.forEach((l) => l(current));
}

export function getPrintNotice(): PrintNotice | null {
  return current;
}

export function subscribePrintNotice(l: Listener): () => void {
  listeners.add(l);
  return () => { listeners.delete(l); };
}
