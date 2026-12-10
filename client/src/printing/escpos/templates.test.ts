import { describe, expect, it } from 'vitest';
import type { PrintableInvoiceSnapshot } from '../../utils/invoicePrint';
import { aviso, comanda, invoiceTicket, kitchenPayload, ORDER_TICKET_FOOTER, orderTicket, testPage, textDocument, type OrderTicketData } from './templates';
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
    it('imprime la silla de cada línea como el HTML de producción ("Silla N" / "M3 · Silla N")', () => {
        const t = decode(comanda({
            ...ticket,
            items: [
                { ...ticket.items[0], seat: 2 },
                { ...ticket.items[1], seat: 1, originTableNumber: 'M3' },
            ],
        }, cfg, UTC));
        expect(t).toContain('  Silla 2');
        expect(t).toContain('  M3 · Silla 1');
        // Con silla, el origen va en la etiqueta y no se repite como "De mesa".
        expect(t).not.toContain('De mesa');
    });
    it('sin silla (o snapshot anterior sin el campo) no imprime silla y conserva "De mesa"', () => {
        const t = decode(comanda({ ...ticket, items: [{ ...ticket.items[0], seat: null }, ticket.items[1]] }, cfg, UTC));
        expect(t).not.toContain('Silla');
        expect(t).toContain('De mesa 3');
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
    it('ANULACION con silla la imprime en la línea; sin silla no', () => {
        const withSeat = decode(aviso({ ...notice, lines: [{ ...notice.lines[0], seat: 3 }] }, cfg, UTC));
        expect(withSeat).toContain('  Silla 3');
        const foreign = decode(aviso({ ...notice, lines: [{ ...notice.lines[0], seat: 1, originTableNumber: 'M2' }] }, cfg, UTC));
        expect(foreign).toContain('  M2 · Silla 1');
        expect(decode(aviso(notice, cfg, UTC))).not.toContain('Silla');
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
    it('displayMode SUMMARY imprime una sola línea por el subtotal bruto (como el HTML)', () => {
        const t = decode(invoiceTicket({ ...snapshot, displayMode: 'SUMMARY' }, 'factura', cfg, UTC));
        expect(t).toContain('Consumo de restaurante');
        expect(t).toContain('1 x C$ 25.50');
        expect(t).not.toContain('Pizza Margarita');
        expect(t).not.toContain('Ensalada');
        expect(t).not.toContain('Artículos');
        const custom = decode(invoiceTicket({ ...snapshot, displayMode: 'SUMMARY', summaryLabel: 'Servicio de alimentos' }, 'factura', cfg, UTC));
        expect(custom).toContain('Servicio de alimentos');
        expect(custom).not.toContain('Consumo de restaurante');
    });
    it('DETAILED lista cada línea y el total de artículos', () => {
        const t = decode(invoiceTicket(snapshot, 'factura', cfg, UTC));
        expect(t).toContain('Pizza Margarita');
        expect(t).toMatch(/Artículos +3/);
    });
    it('factura por comensal lleva "Comensal i de N" y el nombre', () => {
        const t = decode(invoiceTicket({ ...snapshot, splitIndex: 2, splitCount: 3, payerName: 'Ana' }, 'factura', cfg, UTC));
        expect(t).toContain('Comensal 2 de 3 - Ana');
        const plain = decode(invoiceTicket({ ...snapshot, splitIndex: 1, splitCount: 4, payerName: 'Comensal 1' }, 'factura', cfg, UTC));
        expect(plain).toContain('Comensal 1 de 4');
        expect(plain).not.toContain('Comensal 1 de 4 -');
        expect(decode(invoiceTicket(snapshot, 'factura', cfg, UTC))).not.toContain('Comensal');
    });
    it('sección "Método de pago" con cada pago; ausente sin pagos', () => {
        const b = invoiceTicket({
            ...snapshot,
            payments: [
                { methodName: 'Efectivo', methodType: 'CASH', amount: 20 },
                { methodName: '  ', methodType: 'CARD', amount: 8.75 },
            ],
        }, 'factura', cfg, UTC);
        const t = decode(b);
        expect(t).toContain('Método de pago');
        expect(t).toMatch(/Efectivo +C\$ 20\.00/);
        expect(t).toMatch(/CARD +C\$ 8\.75/);
        expect(allFit(b)).toBe(true);
        expect(decode(invoiceTicket(snapshot, 'factura', cfg, UTC))).not.toContain('Método de pago');
    });
    it('PREFACTURA lleva el aviso "NO ES FACTURA FISCAL" como el HTML', () => {
        expect(decode(invoiceTicket(snapshot, 'cuenta', cfg, UTC))).toContain('NO ES FACTURA FISCAL');
        expect(decode(invoiceTicket(snapshot, 'factura', cfg, UTC))).not.toContain('NO ES FACTURA FISCAL');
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

describe('orderTicket (Imprimir pedido, no fiscal)', () => {
    const order: OrderTicketData = {
        branchName: 'Sucursal Centro',
        table: 'Mesa 5',
        orderNumber: 77,
        date: '2026-12-08T18:42:00Z',
        waiter: 'Ana López',
        guests: 3,
        currencySymbol: 'C$',
        items: [
            { quantity: 2, name: 'Pizza Margarita', modifiers: ['Sin cebolla'], notes: 'Bien cocida', subtotal: 20 },
            { quantity: 1, name: 'Ensalada de la casa con aderezo especial de la chef y crutones', modifiers: [], notes: null, subtotal: 5.5 },
        ],
        subtotal: 25.5,
        tax: 3.83,
        total: 29.33,
    };

    it('lleva encabezado, líneas, totales y el pie de no factura', () => {
        const b = orderTicket(order, cfg, UTC);
        const t = decode(b);
        for (const s of ['Sucursal Centro', 'PEDIDO', 'Mesa 5', 'Orden #77', '08/12/2026 18:42', 'Mesero: Ana López', 'Personas: 3', '2 x Pizza Margarita', 'C$ 20.00', '  + Sin cebolla', '  * Bien cocida', 'Subtotal', 'C$ 25.50', 'IVA', 'C$ 3.83', 'TOTAL', 'C$ 29.33', ORDER_TICKET_FOOTER]) expect(t).toContain(s);
        expect(t).not.toContain('Descuento');
        expect(t).not.toContain('Propina');
        expect(t).not.toContain('Silla');
        expect(t).not.toContain('FACTURA ');
        expect(allFit(b)).toBe(true);
        expect(endsWithCut(b)).toBe(true);
    });

    it('un nombre largo se parte sin pisar el importe', () => {
        const r = rows(orderTicket(order, cfg, UTC)).map((x) => x.text);
        const first = r.find((l) => l.startsWith('1 x Ensalada'))!;
        expect(first.endsWith('C$ 5.50')).toBe(true);
        expect(first.length).toBe(48);
        expect(r[r.indexOf(first) + 1].startsWith('    ')).toBe(true);
    });

    it('agrupa por silla (Mesa primero) solo cuando alguna línea tiene silla', () => {
        const seated: OrderTicketData = {
            ...order,
            items: [
                { quantity: 1, name: 'Agua', modifiers: [], notes: null, subtotal: 1, seat: 2 },
                { quantity: 1, name: 'Pan', modifiers: [], notes: null, subtotal: 2, seat: null },
                { quantity: 1, name: 'Sopa', modifiers: [], notes: null, subtotal: 3, seat: 1 },
                { quantity: 1, name: 'Café', modifiers: [], notes: null, subtotal: 4, seat: 1, originTableNumber: '3' },
            ],
        };
        const r = rows(orderTicket(seated, cfg, UTC)).map((x) => x.text);
        const at = (s: string) => r.findIndex((l) => l.includes(s));
        expect(at('-- Mesa --')).toBeGreaterThan(-1);
        expect(at('-- Mesa --')).toBeLessThan(at('-- Silla 1 --'));
        expect(at('-- Silla 1 --')).toBeLessThan(at('-- 3 · Silla 1 --'));
        expect(at('-- 3 · Silla 1 --')).toBeLessThan(at('-- Silla 2 --'));
        expect(at('Pan')).toBeLessThan(at('-- Silla 1 --'));
        expect(at('Sopa')).toBeLessThan(at('Café'));
        expect(at('Agua')).toBeGreaterThan(at('-- Silla 2 --'));
    });

    it('descuento y propina cuando existen; sin sucursal ni mesero no falla', () => {
        const t = decode(orderTicket({ ...order, branchName: null, waiter: null, guests: null, orderNumber: null, discount: 2.5, discountLabel: 'Cupón VERANO', tip: 2.3 }, cfg, UTC));
        expect(t).toContain('Descuento (Cupón VERANO)');
        expect(t).toContain('-C$ 2.50');
        expect(t).toContain('Propina');
        expect(t).not.toContain('Mesero');
        expect(t).not.toContain('Personas');
        expect(t).not.toContain('Orden #');
    });

    it('marca las líneas guardadas que aún no van a cocina', () => {
        const t = decode(orderTicket({ ...order, items: [{ quantity: 1, name: 'Cola', modifiers: [], notes: null, subtotal: 1, unsent: true }, { quantity: 1, name: 'Pan', modifiers: [], notes: null, subtotal: 1 }] }, cfg, UTC));
        expect(t).toContain('1 x Cola (sin enviar)');
        expect(t).not.toContain('Pan (sin enviar)');
    });

    it('texto fuera de la página de códigos se translitera', () => {
        const t = decode(orderTicket({ ...order, items: [{ quantity: 1, name: 'Pizza 🍕 “especial”', modifiers: [], notes: null, subtotal: 1 }] }, cfg, UTC));
        expect(t).toContain('1 x Pizza ? "especial"');
    });
});
