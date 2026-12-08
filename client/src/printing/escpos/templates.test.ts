import { describe, expect, it } from 'vitest';
import type { PrintableInvoiceSnapshot } from '../../utils/invoicePrint';
import { aviso, comanda, invoiceTicket, kitchenPayload, testPage, textDocument } from './templates';
import type { EscPosConfig } from './index';
import { encode } from './index';
import type { KitchenNotice, KitchenTicket } from './types';

const cfg: EscPosConfig = { codePage: 'CP850', codePageIndex: 2 };
const cfg1252: EscPosConfig = { codePage: 'WPC1252', codePageIndex: 16 };
const UTC = { timeZone: 'UTC' };

const HIGH: Record<string, string> = {};
function decodeByte(b: number, page: 'CP850' | 'WPC1252'): string {
    if (b < 0x80) return String.fromCharCode(b);
    const key = `${page}${b}`;
    if (!(key in HIGH)) {
        for (let c = 0xa0; c < 0x2200; c++) {
            const ch = String.fromCharCode(c);
            const e = encode(ch, page);
            if (e.length === 1 && e[0] >= 0x80 && !(`${page}${e[0]}` in HIGH)) HIGH[`${page}${e[0]}`] = ch;
        }
    }
    return HIGH[key] ?? '?';
}

interface Row { text: string; double: boolean }
/** Quita secuencias ESC/GS y decodifica con la página; devuelve cada línea con su tamaño. */
function rows(bytes: Uint8Array, page: 'CP850' | 'WPC1252' = 'CP850'): Row[] {
    const out: Row[] = [];
    let cur = '';
    let dbl = false;
    let lineDouble = false;
    for (let i = 0; i < bytes.length; i++) {
        const b = bytes[i];
        if (b === 0x1b) {
            const c = bytes[i + 1];
            i += c === 0x40 ? 1 : 2;
        } else if (b === 0x1d) {
            const c = bytes[i + 1];
            if (c === 0x21) dbl = bytes[i + 2] === 0x11;
            i += c === 0x56 ? 3 : 2;
        } else if (b === 0x0a) {
            out.push({ text: cur, double: lineDouble });
            cur = '';
            lineDouble = false;
        } else {
            if (!cur) lineDouble = dbl;
            cur += decodeByte(b, page);
        }
    }
    return out;
}
const decode = (bytes: Uint8Array, page: 'CP850' | 'WPC1252' = 'CP850') => rows(bytes, page).map((r) => r.text).join('\n');
const allFit = (bytes: Uint8Array, page: 'CP850' | 'WPC1252' = 'CP850') => rows(bytes, page).every((r) => r.text.length <= (r.double ? 24 : 48));
const endsWithCut = (b: Uint8Array) => [...b.slice(-4)].join() === [0x1d, 0x56, 0x42, 0x00].join();

const ticket: KitchenTicket = {
    orderNumber: '000123',
    table: '5',
    waiter: 'Ana López',
    time: '2026-12-08T18:42:00Z',
    batchSequence: 1,
    items: [
        { quantity: 2, name: 'Pizza Margarita', modifiers: ['Sin cebolla', 'Extra queso'], notes: 'Bien cocida', originTableNumber: null },
        { quantity: 1, name: 'Ensalada de la casa con aderezo especial de la chef', modifiers: [], notes: null, originTableNumber: '3' },
    ],
    notes: 'Cliente alérgico',
};

describe('comanda', () => {
    it('contiene mesa, número, ítems, modificadores, notas y origen', () => {
        const b = comanda(ticket, cfg, UTC);
        const t = decode(b);
        expect(t).toContain('MESA 5');
        expect(t).toContain('#000123');
        expect(t).toContain('2 x PIZZA MARGARITA');
        expect(t).toContain('  + Sin cebolla');
        expect(t).toContain('  + Extra queso');
        expect(t).toContain('  * Bien cocida');
        expect(t).toContain('De mesa 3');
        expect(t).toContain('18:42');
        expect(t).toContain('08/12/2026 18:42');
        expect(t).not.toContain('ENVÍO');
        expect(t).not.toContain('REIMPRESIÓN');
        expect(endsWithCut(b)).toBe(true);
    });
    it('ítems en doble tamaño y nombre largo se parte a 24', () => {
        const r = rows(comanda(ticket, cfg, UTC));
        const first = r.find((x) => x.text.startsWith('2 x PIZZA'))!;
        expect(first.double).toBe(true);
        const long = r.filter((x) => x.double && /ENSALADA|CASA|ADEREZO|CHEF/.test(x.text));
        expect(long.length).toBeGreaterThan(1);
        expect(long.every((x) => x.text.length <= 24)).toBe(true);
        expect(allFit(comanda(ticket, cfg, UTC))).toBe(true);
    });
    it('ENVÍO n y REIMPRESIÓN', () => {
        expect(decode(comanda({ ...ticket, batchSequence: 2 }, cfg, UTC))).toContain('ENVÍO 2');
        expect(decode(comanda(ticket, cfg, { ...UTC, reprint: true }))).toContain('REIMPRESIÓN');
    });
    it('translitera texto dinámico', () => {
        const t = decode(comanda({ ...ticket, notes: 'sin 🔥 picante' }, cfg, UTC));
        expect(t).toContain('sin ? picante');
    });
});

const notice: KitchenNotice = {
    kind: 'ANULACION',
    orderNumber: '000123',
    table: '5',
    at: '2026-12-08T19:05:00Z',
    actor: 'Luis',
    reason: 'Cliente se arrepintió',
    lines: [{ name: 'Pizza Margarita', modifiers: ['Sin cebolla'], notes: 'Bien cocida', voidedQuantity: 1, remainingQuantity: 2 }],
};

describe('aviso', () => {
    it('ANULACION', () => {
        const b = aviso(notice, cfg, UTC);
        const t = decode(b);
        expect(t).toContain('*** ANULACIÓN ***');
        expect(t).toContain('Anulado: 1  Queda: 2');
        expect(t).toContain('  + Sin cebolla');
        expect(t).toContain('  * Bien cocida');
        expect(t).toContain('Cliente se arrepintió');
        expect(t).toContain('19:05');
        expect(t).toContain('Luis');
        expect(allFit(b)).toBe(true);
        expect(endsWithCut(b)).toBe(true);
        // invertido activo antes del título
        expect(b.join(',')).toContain([0x1d, 0x42, 1].join(','));
    });
    it('CAMBIO_MESA', () => {
        const b = aviso({ ...notice, kind: 'CAMBIO_MESA', fromTable: '3', toTable: '7', reason: null }, cfg, UTC);
        const t = decode(b);
        expect(t).toContain('Mesa 3 -> Mesa 7');
        expect(t).toContain('*** CAMBIO DE MESA ***');
        expect(allFit(b)).toBe(true);
    });
    it('CANCELACION', () => {
        const b = aviso({ ...notice, kind: 'CANCELACION' }, cfg, { ...UTC, reprint: true });
        const t = decode(b);
        expect(t).toContain('*** PEDIDO CANCELADO ***');
        expect(t).toContain('Cliente se arrepintió');
        expect(t).toContain('REIMPRESIÓN');
        expect(allFit(b)).toBe(true);
    });
    it('kitchenPayload despacha por tipo', () => {
        expect(decode(kitchenPayload({ kind: 'COMANDA', ticket }, cfg, UTC))).toContain('MESA 5');
        expect(decode(kitchenPayload({ kind: 'ANULACION', notice }, cfg, UTC))).toContain('ANULACIÓN');
    });
});

const snapshot: PrintableInvoiceSnapshot = {
    orderId: 77,
    customerName: 'María Pérez',
    customerRuc: 'J0310000000001',
    customerTaxIdType: 'RUC',
    customerFiscalAddress: 'Managua, Nicaragua, de los semáforos 2 cuadras al lago',
    items: [
        { name: 'Pizza Margarita', quantity: 2, price: 10, subtotal: 20 },
        { name: 'Ensalada de la casa con aderezo especial de la chef', quantity: 1, price: 5.5, subtotal: 5.5 },
    ],
    grossSubtotal: 25.5,
    discount: 2.5,
    subtotal: 23,
    tax: 3.45,
    tipAmount: 2.3,
    tipRatePercent: 10,
    total: 28.75,
    branchName: 'Sucursal Centro',
    branchAddress: 'Av. Principal 123',
    branchPhone: '2222-3333',
    companyName: 'Mia Pitza S.A.',
    companyRuc: 'J0310000000099',
    date: '2026-12-08T18:42:00Z',
    invoiceNumber: 'FAC-0001',
    taxRatePercent: 15,
    currencySymbol: 'C$',
};

describe('invoiceTicket', () => {
    it('factura con rótulos del HTML', () => {
        const b = invoiceTicket(snapshot, 'factura', cfg, UTC);
        const t = decode(b);
        for (const s of ['Mia Pitza S.A.', 'RUC: J0310000000099', 'Sucursal Centro', 'Av. Principal 123', 'Tel: 2222-3333', 'FACTURA FAC-0001', 'Orden #77', '08/12/2026 18:42', 'Cliente: María Pérez', 'RUC: J0310000000001', 'Dirección fiscal:', 'Descripción', 'Pizza Margarita', 'Subtotal bruto', 'C$ 25.50', 'Descuento', '-C$ 2.50', 'Subtotal neto', 'IVA (15%)', 'C$ 3.45', 'Propina (10%)', 'C$ 2.30', 'TOTAL', 'C$ 28.75', '¡Gracias por su compra!']) expect(t).toContain(s);
        expect(t).not.toContain('PREFACTURA');
        expect(allFit(b)).toBe(true);
        expect(endsWithCut(b)).toBe(true);
    });
    it('cuenta es PREFACTURA sin número de factura', () => {
        const b = invoiceTicket(snapshot, 'cuenta', cfg, UTC);
        const t = decode(b);
        expect(t).toContain('PREFACTURA');
        expect(t).toContain('Referencia FAC-0001');
        expect(t).not.toContain('FACTURA FAC-0001');
        expect(t).toContain('Documento previo al pago.');
        expect(t).not.toContain('Gracias por su compra');
        expect(allFit(b)).toBe(true);
    });
    it('omite descuento y propina en cero; cliente general', () => {
        const t = decode(invoiceTicket({ ...snapshot, discount: 0, tipAmount: 0, customerName: undefined, customerRuc: undefined, customerTaxIdType: undefined }, 'factura', cfg, UTC));
        expect(t).not.toContain('Descuento');
        expect(t).not.toContain('Propina');
        expect(t).toContain('Cliente: Cliente general');
        expect(t).toContain('Identificación: N/A');
    });
});

describe('textDocument y testPage', () => {
    it('textDocument: init, texto y corte', () => {
        const b = textDocument('Cierre\nTotal: 5 ñ', cfg);
        expect([...b.slice(0, 5)]).toEqual([0x1b, 0x40, 0x1b, 0x74, 2]);
        expect(decode(b)).toContain('Total: 5 ñ');
        expect(endsWithCut(b)).toBe(true);
    });
    it('textDocument conserva espacios de texto ya formateado y parte lo > 48', () => {
        const aligned = 'Efectivo' + ' '.repeat(30) + 'C$ 100.00';
        const indented = '  - item';
        const b = textDocument(`${aligned}
${indented}
${'palabra '.repeat(10)}`, cfg);
        const r = rows(b).map((x) => x.text);
        expect(r[0]).toBe(aligned);
        expect(r[1]).toBe(indented);
        expect(r.slice(2).every((x) => x.length <= 48)).toBe(true);
    });
    it('testPage escribe los caracteres con la página activa', () => {
        const b = testPage(cfg);
        expect(decode(b)).toContain('á é í ó ú ñ ¿ ¡ ?');
        expect(decode(b)).toContain('CP850');
        expect([...encode('á é í ó ú ñ ¿ ¡ €', 'CP850')].every((x) => b.includes(x))).toBe(true);
        const w = testPage(cfg1252);
        expect(decode(w, 'WPC1252')).toContain('á é í ó ú ñ ¿ ¡ €');
        expect(decode(w, 'WPC1252')).toContain('WPC1252');
        expect(allFit(b)).toBe(true);
        expect(endsWithCut(b)).toBe(true);
    });
});
