import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';

const source = readFileSync(new URL('./PaymentModal.tsx', import.meta.url), 'utf8');

describe('PaymentModal contract', () => {
    it('offers single, mixed and diner-split payment flows with themed selects', () => {
        expect(source).toContain("type PaymentMode = 'single' | 'mixed' | 'split'");
        expect(source).toContain('Pago único');
        expect(source).toContain('Pago mixto');
        expect(source).toContain('Dividir cuenta');
        expect(source).toContain('<AppSelect<number>');
        expect(source).not.toContain('<select');
    });

    it('keeps each mixed or split leg idempotent and retries only pending legs', () => {
        expect(source).toContain('mixedKeysRef.current[leg.id] ||= newIdempotencyKey()');
        expect(source).toContain('splitKeysRef.current[leg.id] ||= newIdempotencyKey()');
        expect(source).toContain("filter((leg) => !succeeded.includes(leg.id))");
    });

    it('requires exact cent allocation and only renders change for cash legs', () => {
        expect(source).toContain('summarizePaymentAllocation(balance');
        expect(source).toContain('calculateAutomaticPaymentRemainder(');
        expect(source).toContain("'Diferencia automática'");
        expect(source).toContain('&& mixedAllocation.exact');
        expect(source).toContain('!previewAllocation.exact');
        expect(source).toContain("{cash && <div className=\"leg-change\"");
    });

    it('includes usable cash in mixed payment and simplifies item division around exact payer totals', () => {
        expect(source).toContain('canUsePaymentMethodInMixed(type, hasUsableCashShift)');
        // Una sola tabla de comensales para las tres estrategias (sin lista de tramos aparte).
        expect(source).not.toContain("splitStrategy !== 'by-items' && <div className=\"payment-leg-list\"");
        expect(source).toContain('¿Quién paga cada plato?');
        expect(source).toContain('className="split-payer-totals"');
        expect(source).toContain('Totales exactos por comensal');
        expect(source).toContain("itemPreviewReady ? displayMoney(amount) : 'Pendiente'");
        expect(source).toContain('lastItemPreviewSignatureRef');
        expect(source).toContain('personName: normalizePayerName(leg.payerName)');
        expect(source).toContain('hasUniqueNormalizedPayerNames');
        expect(source).toContain('Cada comensal necesita un nombre único.');
    });

    it('formats initial money fields and keeps split controls in the panel header', () => {
        expect(source).toContain('formatMoneyInput(amount.toFixed(2))');
        expect(source).toContain('payment-heading-tools');
        expect(source).toContain('Agregar método');
        expect(source).toContain('Recalcular importes');
        expect(source).toContain('compact />');
    });

    it('keeps a stable workspace across modes and omits redundant footer labels', () => {
        const styles = readFileSync(new URL('./PaymentModal.css', import.meta.url), 'utf8');
        expect(source).toContain('payment-workspace');
        expect(source).toContain('payment-context');
        expect(source).toContain('modeHelp');
        expect(styles).toContain('width: min(1180px, 100%)');
        expect(styles).toContain('grid-template-columns: 310px minmax(0, 1fr)');
        expect(styles).toContain('.payment-dialog .app-select__control');
        // Los selects del cobro siguen la altura estándar del kit (40px) en lugar del ritmo propio de 46px.
        expect(styles).toContain('min-height: var(--ui-control-md)');
        expect(styles).not.toContain('min-height: 46px');
        expect(source).toContain("scrollAreaRef.current?.closest('.ui-fsm__body')?.scrollTo({ top: 0 })");
        expect(source).not.toContain('payment-footer-mode');
        // El cascarón es del kit: FullScreenModal con acciones en el pie y selector de modo con SegmentedControl.
        expect(source).toContain('<FullScreenModal');
        expect(source).toContain('<SegmentedControl<PaymentMode>');
        expect(source).not.toContain('createPortal');
    });

    it('captures invoice details for single/mixed payments and per diner in split', () => {
        expect(source).toContain('<InvoiceDetailsPanel');
        expect(source).toContain('idPrefix="single"');
        expect(source).toContain('idPrefix="mixed"');
        expect(source).toContain('...(invoiceOptions ? { invoiceOptions } : {})');
        expect(source).toContain('singleKeyRef.current, undefined, orderInvoiceOptions');
        // Por comensal: estado aparte de SplitLeg y bloqueado una vez iniciado el cobro.
        expect(source).toContain('splitInvoiceDetails[leg.id] ?? EMPTY_INVOICE_DETAILS');
        expect(source).toContain("summaryLocked={splitStrategy !== 'by-items'}");
    });

    it('groups unit assignment by product and summarizes assigned vs balance', () => {
        expect(source).toContain('className="split-matrix"');
        expect(source).toContain('changeItemUnits(item.id, payerIndex, 1)');
        expect(source).toContain('className={`split-summary');
        expect(source).toContain('Asignado a comensales');
    });

    it('saves the split plan before charging legs and prints every diner invoice in one window', () => {
        const savePlanAt = source.indexOf('await splitBillAPI.savePlan(orderId');
        const legLoopAt = source.indexOf('splitKeysRef.current[leg.id] ||= newIdempotencyKey()');
        expect(savePlanAt).toBeGreaterThan(-1);
        expect(savePlanAt).toBeLessThan(legLoopAt);
        expect(source).toContain('if (!splitAttempted && !singleInvoiceSplit) {');
        expect(source).toContain('buildSplitPlanPayers({');
        expect(source).toContain('payerName: normalizePayerName(leg.payerName)');
        expect(source).toContain('renderInvoicesHtml(invoices)');
        expect(source).toContain('fiscalInvoices: result?.fiscalInvoices');
        expect(source).toContain('fiscalInvoice: completionHeadlineInvoice(result)');
    });

    it('resumes a half-charged stored plan and never opens two invoice windows on a double click', () => {
        expect(source).toContain('splitBillAPI.getPlan(orderId)');
        expect(source).toContain('pendingCentsByPayer(plan.payers, payments)');
        expect(source).toContain('setSplitSucceeded(settled)');
        // Pagos previos ajenos a un plan: se divide el saldo con una sola factura (sin savePlan).
        expect(source).toContain('setSingleInvoiceSplit(true)');
        expect(source).toContain('singleInvoiceSplit ? orderInvoiceOptions : undefined');
        expect(source).toContain('if (submittingRef.current) return;');
        expect(source).toContain('void runExclusive(');
    });

    it('keeps payment financial-only and contains no delivery or warehouse coupling', () => {
        expect(source).not.toContain('settleReadyTableOnPayment');
        expect(source).not.toContain('settlementWarehouse');
        expect(source).not.toContain('warehousesAPI');
        expect(source).not.toContain('warehouseId');
        expect(source).not.toContain('entregará la orden');
        expect(source).toContain('busy || queuedPayment');
        expect(source).toContain('Boolean(methodsError)');
    });
});
