import { describe, expect, it } from 'vitest';

import cameraSource from './hr/CameraCapture.tsx?raw';
import geolocationSource from './hr/GeolocationCapture.tsx?raw';
import printerSource from './TicketPrintModal.tsx?raw';
import tablesSource from '../pages/Tables.tsx?raw';
import kitchenSource from '../pages/Kitchen.tsx?raw';
import cashShiftSource from '../pages/CashShift.tsx?raw';
import paymentModalSource from './PaymentModal.tsx?raw';

describe('Browser hardware fail-closed contracts', () => {
  it('releases camera tracks and never fabricates a capture after denial/failure', () => {
    expect(cameraSource).toContain("getTracks().forEach((track) => track.stop())");
    expect(cameraSource).toContain('onCaptureRef.current(null)');
    // Denial/insecure/missing camera guidance lives in attendanceRules.cameraErrorMessage
    // (covered by biometricGuidance.test.ts); the component must route failures through it.
    expect(cameraSource).toContain('setError(cameraErrorMessage(name))');
    expect(cameraSource).toContain("phase: 'READY'");
    expect(cameraSource).toContain('El giro se validará al confirmar.');
    expect(cameraSource).not.toMatch(/localStorage|sessionStorage|indexedDB/);
  });

  it('uses fresh bounded GPS evidence and clears it on every hardware error', () => {
    expect(geolocationSource).toContain('timeout: 15000');
    expect(geolocationSource).toContain('maximumAge: 0');
    expect(geolocationSource).toContain('onCapture(null)');
    expect(geolocationSource).not.toMatch(/watchPosition|localStorage|sessionStorage/);
  });

  it('blocks printing without a loaded ticket and handles popup/load failure paths', () => {
    expect(printerSource).toContain("if (!ticketData || loadError)");
    expect(printerSource).toContain("if (!printWindow)");
    expect(printerSource).toContain("addEventListener('load', printWhenReady");
    expect(printerSource).toContain('disabled={loading || !ticketData || !!loadError}');
  });

  it('never fails silently when a secondary print popup is blocked', () => {
    expect(tablesSource).toContain("window.open('', '_blank')");
    expect(tablesSource).toContain('if (!useBluetooth && !invoiceWindow)');
    expect(tablesSource).toMatch(/showError\('No se pudo abrir la factura/);
    for (const source of [kitchenSource, cashShiftSource]) {
      expect(source).toContain("if (!printWindow)");
      expect(source).toMatch(/showError\('No se pudo abrir/);
    }
  });

  it('salón: con impresora SALÓN imprime ESC/POS y sin ella conserva la ventana HTML', () => {
    for (const source of [tablesSource, paymentModalSource, cashShiftSource]) {
      expect(source).toContain('salonPrinterReady()');
      expect(source).toContain('printWithFallback');
      expect(source).not.toContain('requestPort');
      expect(source).not.toContain('.pair(');
    }
    // Sin impresora, el flujo anterior sigue intacto (ventana reservada en el gesto, mismo mensaje de error).
    expect(tablesSource).toContain("const invoiceWindow = useBluetooth ? null : window.open('', '_blank')");
    expect(tablesSource).toContain('if (!useBluetooth && !invoiceWindow)');
    expect(tablesSource).toContain("invoiceTicket(invoice, isFiscalReprint ? 'factura' : 'cuenta'");
    expect(tablesSource).toContain('renderPreInvoiceHtml(invoice)');
    expect(paymentModalSource).toContain("invoiceTicket(invoice, 'factura'");
    // Cuenta dividida: las facturas de comensal salen en un solo trabajo y su método anterior es la única ventana.
    expect(paymentModalSource).toContain('renderInvoiceHtml(pending[0])');
    expect(paymentModalSource).toContain('renderInvoicesHtml(pending)');
    expect(paymentModalSource).toContain('const invoiceWindow = reserveInvoiceWindow(orderId)');
    expect(cashShiftSource).toContain('cashReportTicket(');
    expect(cashShiftSource).toContain('buildCashShiftReportHtml(');
  });

  it('salón: la factura del cobro se imprime una sola vez por factura y un fallo no bloquea el cobro', () => {
    expect(tablesSource).toContain('void printWithFallback(');
    expect(tablesSource).not.toContain('await printWithFallback(');
    expect(paymentModalSource).toContain('autoPrintedInvoices');
    expect(paymentModalSource).toContain('autoPrintedInvoices.has(');
    expect(paymentModalSource).toContain('autoPrintedInvoices.add(');
  });
});
