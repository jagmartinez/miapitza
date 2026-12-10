import { getApiErrorMessage } from '@web/utils/apiError';
import { isAmbiguousMutationFailure } from '@web/utils/idempotency';
import { PrinterError, printerErrorMessage } from '@web/printing/transport';
import type { PrintableInvoiceSnapshot } from '@web/utils/invoicePrint';
import type { PrintOut } from './printOut';

/** What the confirmation before the first "Imprimir cuenta" of an order says (tables sheet and order screen). */
export const BILL_CONFIRM_TEXT = 'Se emitirá la prefactura y la mesa ya no podrá agregar productos, propina ni datos fiscales. ¿Continuar?';

/**
 * "Imprimir cuenta": issues the pre-invoice (as the web does) and prints the cuenta. A print failure leaves the
 * pre-invoice issued. Shared by the tables sheet and the order screen.
 */
export async function issueAndPrintBill(
    api: { preinvoice?: (orderId: number) => Promise<PrintableInvoiceSnapshot | unknown> },
    printer: Partial<Pick<PrintOut, 'printInvoice'>>,
    orderId: number,
): Promise<void> {
    if (!api.preinvoice || !printer.printInvoice) return;
    const snapshot = await api.preinvoice(orderId);
    if (!snapshot || typeof snapshot !== 'object' || !('invoiceNumber' in snapshot) || !snapshot.invoiceNumber) throw new Error('El documento no devolvió una referencia imprimible.');
    await printer.printInvoice(async () => snapshot as PrintableInvoiceSnapshot, 'cuenta');
}

/** Why a print failed, in Spanish: printer problems by kind, a lost connection, or the server's reason. `what` is "la cuenta", "el pedido"… */
export function printFailureMessage(cause: unknown, what: string): string {
    if (cause instanceof PrinterError) return `No se pudo imprimir ${what}: ${printerErrorMessage(cause.kind)}.`;
    if (isAmbiguousMutationFailure(cause)) return `No se pudo imprimir ${what}. Revisa la conexión e inténtalo de nuevo.`;
    return `No se pudo imprimir ${what}. ${getApiErrorMessage(cause)}`;
}
