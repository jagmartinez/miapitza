import { describe, expect, it } from 'vitest';
import type { PrintableInvoiceSnapshot } from '../../utils/invoicePrint';
import { aviso, comanda, invoiceTicket, kitchenPayload, orderTicket, qtyRow, testPage, textDocument, type OrderTicketData } from './templates';
import type { EscPosConfig } from './index';
import { encode } from './index';
import { formatAmount } from './text';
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

interface Row { text: string; double: boolean; tall: boolean }
/** Quita secuencias ESC/GS y decodifica con la página; devuelve cada línea con su tamaño. */
function rows(bytes: Uint8Array, page: 'CP850' | 'WPC1252' = 'CP850'): Row[] {
    const out: Row[] = [];
    let cur = '';
    let dbl = false;
    let lineDouble = false;
    let tall = false;
    let lineTall = false;
    for (let i = 0; i < bytes.length; i++) {
        const b = bytes[i];
        if (b === 0x1b) {
            const c = bytes[i + 1];
            i += c === 0x40 ? 1 : 2;
        } else if (b === 0x1d) {
            const c = bytes[i + 1];
            if (c === 0x21) {
                dbl = bytes[i + 2] === 0x11;
                tall = bytes[i + 2] === 0x01;
            }
            i += c === 0x56 ? 3 : 2;
        } else if (b === 0x0a) {
            out.push({ text: cur, double: lineDouble, tall: lineTall });
            cur = '';
            lineDouble = false;
            lineTall = false;
        } else {
            if (!cur) {
                lineDouble = dbl;
                lineTall = tall;
            }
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
        expect(t).toMatch(/^PIZZA MARGARITA \.+ 2$/m);
        expect(t).toContain('    + Sin cebolla');
        expect(t).toContain('    + Extra queso');
        expect(t).toContain('    Nota: Bien cocida');
        expect(t).toContain('De mesa 3');
        expect(t).toContain('18:42');
        expect(t).toContain('08/12/2026 18:42');
        expect(t).not.toContain('ENVÍO');
        expect(t).not.toContain('REIMPRESIÓN');
        expect(endsWithCut(b)).toBe(true);
    });
    it('ítems en doble tamaño y nombre largo se parte a 24', () => {
        const r = rows(comanda(ticket, cfg, UTC));
        const first = r.find((x) => x.text.startsWith('PIZZA MARGARITA'))!;
        expect(first.text).toHaveLength(24);
        expect(first.text.endsWith(' 2')).toBe(true);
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
        expect(t).toContain('    + Sin cebolla');
        expect(t).toContain('    Nota: Bien cocida');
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
    it('sin IVA (desactivado o 0%) no imprime IVA ni subtotales; con descuento conserva Subtotal bruto', () => {
        const noTax = { ...snapshot, tax: 0, taxRatePercent: 0, discount: 0 };
        const t = decode(invoiceTicket(noTax, 'factura', cfg, UTC));
        for (const s of ['IVA', 'Subtotal bruto', 'Subtotal neto']) expect(t).not.toContain(s);
        expect(t).toContain('TOTAL');
        const withDiscount = decode(invoiceTicket({ ...noTax, discount: 2.5 }, 'factura', cfg, UTC));
        expect(withDiscount).toContain('Subtotal bruto');
        expect(withDiscount).toContain('Descuento');
        expect(withDiscount).not.toContain('IVA');
    });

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

describe('orderTicket (Imprimir comanda, sin dinero)', () => {
    const order: OrderTicketData = {
        branchName: 'Sucursal Centro',
        table: 'Mesa 5',
        orderNumber: 77,
        date: '2026-12-08T18:42:00Z',
        waiter: 'Ana López',
        guests: 3,
        items: [
            { quantity: 2, name: 'Pizza Margarita', modifiers: ['Sin cebolla'], notes: 'Bien cocida' },
            { quantity: 1, name: 'Ensalada de la casa con aderezo especial de la chef y crutones', modifiers: [], notes: null },
        ],
    };

    it('lleva encabezado, líneas, modificadores y notas, y ningún importe', () => {
        const b = orderTicket(order, cfg, UTC);
        const t = decode(b);
        for (const s of ['Sucursal Centro', 'COMANDA', 'Mesa 5', 'Orden #77', '08/12/2026 18:42', 'Mesero: Ana López', 'Personas: 3', '    + Sin cebolla', '    Nota: Bien cocida', 'Ensalada de la casa']) expect(t).toContain(s);
        expect(t).toMatch(/^Pizza Margarita \.+ 2$/m);
        expect(rows(b).find((x) => x.text.startsWith('Pizza Margarita'))!.text).toHaveLength(48);
        for (const s of ['C$', 'Total', 'TOTAL', 'IVA', 'Subtotal', 'PRE-CUENTA', 'FACTURA', 'NOTA:']) expect(t).not.toContain(s);
        expect(t).not.toMatch(/\d+\.\d{2}/);
        expect(allFit(b)).toBe(true);
        expect(endsWithCut(b)).toBe(true);
    });

    it('el comentario sale destacado después del encabezado y antes de las líneas', () => {
        const b = orderTicket({ ...order, comment: '  no agregar mariscos,\n cliente alérgico ' }, cfg, UTC);
        const r = rows(b);
        const note = r.findIndex((x) => x.text.startsWith('NOTA:'));
        expect(note).toBeGreaterThan(r.findIndex((x) => x.text.startsWith('Personas')));
        expect(note).toBeLessThan(r.findIndex((x) => x.text.startsWith('Pizza Margarita')));
        expect(r[note].tall).toBe(true);
        expect(r[note].double).toBe(false);
        const item = r.find((x) => x.text.startsWith('Pizza Margarita'))!;
        expect(item.tall).toBe(true);
        expect(r.find((x) => x.text.startsWith('    + Sin cebolla'))!.tall).toBe(false);
        expect(r[note - 1].text).toBe('='.repeat(48));
        expect(decode(b).replace(/\n/g, ' ')).toContain('NOTA: no agregar mariscos, cliente alérgico');
        expect(allFit(b)).toBe(true);
    });

    it('un comentario vacío o en blanco no imprime NOTA', () => {
        for (const comment of ['', '   \n ', null, undefined]) expect(decode(orderTicket({ ...order, comment }, cfg, UTC))).not.toContain('NOTA');
    });

    it('agrupa por silla (Mesa primero) solo cuando alguna línea tiene silla', () => {
        const seated: OrderTicketData = {
            ...order,
            items: [
                { quantity: 1, name: 'Agua', modifiers: [], notes: null, seat: 2 },
                { quantity: 1, name: 'Pan', modifiers: [], notes: null, seat: null },
                { quantity: 1, name: 'Sopa', modifiers: [], notes: null, seat: 1 },
                { quantity: 1, name: 'Café', modifiers: [], notes: null, seat: 1, originTableNumber: '3' },
            ],
        };
        const r = rows(orderTicket(seated, cfg, UTC)).map((x) => x.text);
        const at = (s: string) => r.findIndex((l) => l.includes(s));
        expect(at('-- Mesa --')).toBeGreaterThan(-1);
        expect(at('-- Mesa --')).toBeLessThan(at('-- Silla 1 --'));
        expect(at('-- Silla 1 --')).toBeLessThan(at('-- 3 · Silla 1 --'));
        expect(at('-- 3 · Silla 1 --')).toBeLessThan(at('-- Silla 2 --'));
        expect(at('Pan')).toBeLessThan(at('-- Silla 1 --'));
        expect(at('Agua')).toBeGreaterThan(at('-- Silla 2 --'));
        expect(decode(orderTicket({ ...order }, cfg, UTC))).not.toContain('Silla');
    });

    it('marca las líneas guardadas que aún no van a cocina', () => {
        const t = decode(orderTicket({ ...order, items: [{ quantity: 1, name: 'Cola', modifiers: [], notes: null, unsent: true }, { quantity: 1, name: 'Pan', modifiers: [], notes: null }] }, cfg, UTC));
        expect(t).toMatch(/^Cola \(sin enviar\) \.+ 1$/m);
        expect(t).not.toContain('Pan (sin enviar)');
    });

    it('sin sucursal, mesero ni orden no falla; texto fuera de la página se translitera', () => {
        const t = decode(orderTicket({ ...order, branchName: null, waiter: null, guests: null, orderNumber: null, items: [{ quantity: 1, name: 'Pizza 🍕 “especial”', modifiers: [], notes: null }] }, cfg, UTC));
        expect(t).not.toContain('Mesero');
        expect(t).not.toContain('Personas');
        expect(t).not.toContain('Orden #');
        expect(t).toMatch(/^Pizza \? "especial" \.+ 1$/m);
    });
});

describe('importes en papel: separador de miles y alineados a la derecha', () => {
    it('formatAmount no depende del idioma del equipo', () => {
        expect(formatAmount(1234567.5)).toBe('1,234,567.50');
        expect(formatAmount(0)).toBe('0.00');
        expect(formatAmount(-1234.5)).toBe('-1,234.50');
        expect(formatAmount(999.999)).toBe('1,000.00');
        expect(formatAmount(-0.001)).toBe('0.00');
        expect(formatAmount('3731.75')).toBe('3,731.75');
        expect(formatAmount(Number.NaN)).toBe('0.00');
    });

    const big = {
        ...snapshot,
        items: [
            { name: 'Pizza Margarita familiar con extra queso y orilla rellena de la casa', quantity: 10, price: 1234.5, subtotal: 12345 },
            { name: 'Agua', quantity: 1, price: 2, subtotal: 2 },
        ],
        grossSubtotal: 1234567.5,
        discount: 1234.5,
        subtotal: 1233333,
        tax: 184999.95,
        tipAmount: 123333.3,
        total: 1541666.25,
        payments: [{ methodName: 'Tarjeta de crédito internacional con un nombre larguísimo', methodType: 'CARD', amount: 1541666.25 }],
    } as PrintableInvoiceSnapshot;

    for (const columns of [32, 48] as const) {
        it(`a ${columns} columnas cada importe termina en el borde y nada se pasa`, () => {
            const r = rows(invoiceTicket(big, 'factura', { ...cfg, columns }, UTC));
            for (const row of r) expect(row.text.length).toBeLessThanOrEqual(row.double ? columns / 2 : columns);
            const at = (start: string) => r.find((x) => x.text.trimStart().startsWith(start))!;
            const amounts: [string, string][] = [
                ['Subtotal bruto', 'C$ 1,234,567.50'],
                ['Descuento', '-C$ 1,234.50'],
                ['Subtotal neto', 'C$ 1,233,333.00'],
                ['IVA', 'C$ 184,999.95'],
                ['Propina', 'C$ 123,333.30'],
                ['Tarjeta', 'C$ 1,541,666.25'],
            ];
            for (const [label, amount] of amounts) {
                const line = at(label);
                expect(line.text.length).toBe(columns);
                expect(line.text.endsWith(amount)).toBe(true);
            }
            // TOTAL double size; at 32 columns (16 double) the amount goes on its own line, still flush right and whole.
            const at2 = r.findIndex((x) => x.double && x.text.startsWith('TOTAL'));
            const total = columns === 48 ? r[at2] : r[at2 + 1];
            expect(total.double).toBe(true);
            expect(total.text.length).toBe(columns / 2);
            expect(total.text.endsWith('C$ 1,541,666.25')).toBe(true);
            // Item rows: unit price with separators on the left, line amount flush right.
            const item = r.find((x) => x.text.startsWith('  10 x'))!;
            expect(item.text).toContain('C$ 1,234.50');
            expect(item.text.length).toBe(columns);
            expect(item.text.endsWith('C$ 12,345.00')).toBe(true);
            // The long name wraps above its amounts.
            expect(r.some((x) => x.text.startsWith('Pizza Margarita familiar'))).toBe(true);
        });
    }

    it('sin columnas configuradas sigue a 48', () => {
        const r = rows(invoiceTicket(big, 'cuenta', cfg, UTC));
        expect(r.find((x) => x.text.startsWith('Subtotal bruto'))!.text.length).toBe(48);
    });
});

describe('qtyRow (cantidad a la derecha con guía de puntos)', () => {
    it('nombre a la izquierda, puntos y cantidad al borde derecho', () => {
        expect(qtyRow('Basilea', 3, 20)).toEqual(['Basilea .......... 3']);
        expect(qtyRow('Basilea', 12, 20)).toEqual(['Basilea ......... 12']);
    });
    it('un nombre largo se parte; la cantidad va en la primera línea y nada se sale del ancho', () => {
        const r = qtyRow('Ensalada de la casa con aderezo especial', 2, 24);
        expect(r.length).toBeGreaterThan(1);
        expect(r[0].endsWith(' 2')).toBe(true);
        expect(r[0]).toMatch(/ \.+ 2$/);
        expect(r.every((l) => l.length <= 24)).toBe(true);
        expect(r.slice(1).every((l) => !l.includes('..'))).toBe(true);
    });
});
