import { describe, expect, it } from 'vitest';
import { renderInvoiceHtml, renderInvoicesHtml } from './invoicePrint';

const snapshot = {
    orderId: 17,
    customerName: '<Cliente>',
    customerRuc: 'J001',
    items: [{ orderItemId: 91, name: 'Pizza <script>', quantity: 1, price: 100, subtotal: 100 }],
    grossSubtotal: 100,
    discount: 0,
    subtotal: 100,
    tax: 15,
    tipAmount: 0,
    tipRatePercent: 0,
    total: 115,
    branchName: 'Centro',
    companyName: 'Empresa',
    companyRuc: 'RUC-1',
    date: '2026-07-29T12:00:00.000Z',
    invoiceNumber: 'FAC-2-000017',
    taxRatePercent: 15,
    currencySymbol: 'C$',
};

describe('fiscal invoice print document', () => {
    it('renders the persisted snapshot and escapes fiscal/customer text', () => {
        const html = renderInvoiceHtml(snapshot);

        expect(html).toContain('FACTURA FAC-2-000017');
        expect(html).toContain('C$ 115.00');
        expect(html).toContain('Pizza &lt;script&gt;');
        expect(html).not.toContain('Pizza <script>');
        expect(html).toContain('&lt;Cliente&gt;');
    });

    it('fails closed when issuance did not return an integral printable snapshot', () => {
        expect(() => renderInvoiceHtml({ ...snapshot, invoiceNumber: '' }))
            .toThrow(/documento imprimible íntegro/i);
        expect(() => renderInvoiceHtml({ ...snapshot, items: [] }))
            .toThrow(/documento imprimible íntegro/i);
        expect(() => renderInvoiceHtml({ ...snapshot, total: Number.NaN }))
            .toThrow(/documento imprimible íntegro/i);
        expect(() => renderInvoiceHtml({
            ...snapshot,
            items: [{ ...snapshot.items[0], quantity: 0 }],
        })).toThrow(/documento imprimible íntegro/i);
    });
});

describe('fiscal invoice print: display mode, payments and split invoices', () => {
    const payments = [
        { methodName: 'Efectivo', methodType: 'CASH', amount: 65 },
        { methodName: 'Tarjeta', methodType: 'CARD', amount: 50 },
    ];

    it('collapses printed lines to a single "Consumo de restaurante" line in SUMMARY mode', () => {
        const html = renderInvoiceHtml({
            ...snapshot,
            displayMode: 'SUMMARY',
            items: [
                { name: 'Pizza grande', quantity: 1, price: 60, subtotal: 60 },
                { name: 'Refresco', quantity: 2, price: 20, subtotal: 40 },
            ],
        });

        expect(html).toContain('Consumo de restaurante');
        expect(html).toContain('1 x C$ 100.00');
        expect(html).not.toContain('Pizza grande');
        expect(html).not.toContain('Refresco');
        expect(html).toContain('C$ 115.00');
    });

    it('keeps the real detail when displayMode is absent or DETAILED', () => {
        expect(renderInvoiceHtml(snapshot)).not.toContain('Consumo de restaurante');
        expect(renderInvoiceHtml({ ...snapshot, displayMode: 'DETAILED' })).toContain('Pizza &lt;script&gt;');
    });

    it('prints each active payment with its amount', () => {
        const html = renderInvoiceHtml({ ...snapshot, payments });

        expect(html).toContain('Método de pago');
        expect(html).toMatch(/Efectivo<\/span><span>C\$ 65\.00/);
        expect(html).toMatch(/Tarjeta<\/span><span>C\$ 50\.00/);
        expect(renderInvoiceHtml(snapshot)).not.toContain('Método de pago');
    });

    it('prints the diner heading on split invoices', () => {
        const html = renderInvoiceHtml({ ...snapshot, splitInvoiceId: 4, payerName: 'Ana <b>', splitIndex: 2, splitCount: 3 });

        expect(html).toContain('Comensal 2 de 3 — Ana &lt;b&gt;');
        // El nombre por defecto no se repite junto a la posición.
        const plain = renderInvoiceHtml({ ...snapshot, splitInvoiceId: 4, payerName: 'Comensal 2', splitIndex: 2, splitCount: 3 });
        expect(plain).toContain('Comensal 2 de 3');
        expect(plain).not.toContain('Comensal 2 de 3 —');
    });

    it('renders N invoices in one document, each on its own page', () => {
        const html = renderInvoicesHtml([
            { ...snapshot, invoiceNumber: 'FAC-2-000018', payerName: 'Ana', splitIndex: 1, splitCount: 2 },
            { ...snapshot, invoiceNumber: 'FAC-2-000019', payerName: 'Luis', splitIndex: 2, splitCount: 2 },
        ]);

        expect(html.match(/<!doctype html>/g)).toHaveLength(1);
        expect(html.match(/<main class="ticket">/g)).toHaveLength(2);
        expect(html).toContain('FACTURA FAC-2-000018');
        expect(html).toContain('FACTURA FAC-2-000019');
        expect(html).toContain('break-before: page');
        expect(() => renderInvoicesHtml([])).toThrow(/documento imprimible íntegro/i);
        expect(() => renderInvoicesHtml([snapshot, { ...snapshot, total: Number.NaN }]))
            .toThrow(/documento imprimible íntegro/i);
    });

    it('fails closed on malformed optional fields', () => {
        expect(() => renderInvoiceHtml({ ...snapshot, displayMode: 'OTHER' })).toThrow(/íntegro/i);
        expect(() => renderInvoiceHtml({ ...snapshot, payments: [{ methodName: 'Efectivo', amount: Number.NaN }] })).toThrow(/íntegro/i);
        expect(() => renderInvoiceHtml({ ...snapshot, splitCount: 0 })).toThrow(/íntegro/i);
    });
});
