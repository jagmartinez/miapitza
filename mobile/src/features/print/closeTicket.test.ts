import { closeTicket, TICKET_WIDTH, ticketText } from './closeTicket';
import { OPENING_COUNT, reportOf } from './reportFixture';

const opts = { printedAt: new Date(2026, 10, 21, 9, 5), printedBy: 'Carla Cajera' };

describe('closeTicket', () => {
    it('every ticket line is at most 48 chars', () => {
        const long = 'Z'.repeat(120);
        const report = reportOf({
            header: { companyName: `Compañía ${long}`, ruc: long, branchName: long, branchAddress: long, branchPhone: long },
            shift: { cashRegister: long, user: `Ñandú ${long}`, notes: `${long} ${'palabra '.repeat(30)}` },
            amounts: { startAmount: 123456789.5, expectedEndAmount: 987654321.25, actualEndAmount: 987654326.25 },
        });
        for (const text of [closeTicket(report, opts), closeTicket(reportOf(), opts), closeTicket(reportOf(), { ...opts, printedBy: long })]) {
            for (const line of text.split('\n')) expect(line.length).toBeLessThanOrEqual(TICKET_WIDTH);
        }
        expect(TICKET_WIDTH).toBe(48);
    });

    it('ticket shows SOBRANTE or FALTANTE with amount and both currencies', () => {
        const over = closeTicket(reportOf(), opts);
        expect(over).toMatch(/SOBRANTE C\$ 5\.00/);
        expect(over).toContain('US$');
        expect(over).toMatch(/US\$ 43\.00/); // 2 x 20 + 3 x 1 counted dollars
        expect(over).toMatch(/36\.50/);
        const short = closeTicket(reportOf({ amounts: { actualEndAmount: 2415.5, difference: -5 } }), opts);
        expect(short).toMatch(/FALTANTE C\$ 5\.00/);
        expect(short).not.toContain('SOBRANTE');
        const even = closeTicket(reportOf({ amounts: { actualEndAmount: 2420.5, difference: 0 } }), opts);
        expect(even).toContain('CUADRADO');
    });

    it('ticket header has company RUC and branch', () => {
        const lines = closeTicket(reportOf(), opts).split('\n');
        expect(lines.slice(0, 6).join('\n')).toContain('Mia Pitza S.A.');
        expect(lines.slice(0, 6).join('\n')).toContain('RUC: J0310000000001');
        expect(lines.slice(0, 6).join('\n')).toContain('Sucursal Centro');
    });

    it('follows the spec section order with hyphen separators, signature lines and the footer', () => {
        const text = closeTicket(reportOf(), opts);
        const at = (s: string) => text.indexOf(s);
        const order = ['CIERRE DE CAJA', 'VENTAS', 'EFECTIVO C$', 'DEBE HABER', 'ARQUEO', 'CONTADO', 'DIFERENCIA', 'Nota:', '____', 'Supervisor', 'Impreso'];
        order.forEach((s) => expect(at(s)).toBeGreaterThan(-1));
        for (let i = 1; i < order.length; i++) expect(at(order[i])).toBeGreaterThan(at(order[i - 1]));
        expect(text).toContain('-'.repeat(48));
        expect(text).toContain('_'.repeat(20));
        expect(text.trimEnd().split('\n').pop()).toBe('Impreso 21/11/2026 09:05 · Carla Cajera');
    });

    it('prints Descuentos, Propinas and the note from the report', () => {
        const text = closeTicket(reportOf(), opts);
        expect(text).toMatch(/Descuentos +C\$ 12\.25/);
        expect(text).toMatch(/Propinas +C\$ 8\.50/);
        expect(text).toContain('Nota: Sobro un billete de 5 en la caja.');
        expect(text).toMatch(/TOTAL VENTAS +C\$ 2,000\.00/);
    });

    it('keeps decomposed accents and never prints NaN', () => {
        expect(ticketText('José ñ')).toBe('José ñ');
        const text = closeTicket(reportOf({ amounts: { startAmount: NaN, totalSalesCash: NaN } }), opts);
        expect(text).not.toMatch(/NaN|undefined/);
    });

    it('keeps only printable ASCII plus the Spanish letters (policy)', () => {
        expect(ticketText('Ñandú “Café” – ✓ Zürich 😀\tok')).toBe('Ñandú "Café" - ? Zurich ? ok');
        const text = closeTicket(reportOf({ shift: { user: 'Ana 🍕 Müller' } }), opts);
        expect(text).not.toMatch(/[^\x20-\x7E\nñÑáéíóúÁÉÍÓÚ·]/);
    });

    describe('sales summary and full denomination count', () => {
        const LONG = 'Pizza Especial De La Casa Con Extra Queso Y Muchos Ingredientes Importados';
        const rich = () => ({
            ...reportOf(),
            totals: { ordersPaid: 9, invoices: 6, averageTicket: 142.86, voids: { count: 2, amount: 150 } },
            byWaiter: [
                { userId: 1, name: 'Maria Fernanda Del Socorro Gutierrez Altamirano Lopez', cash: 900000.5, card: 600, transfer: 200, total: 900800.5 },
                { userId: 2, name: 'Juan', cash: 100, card: 0, transfer: 0, total: 100 },
            ],
            cashOther: 99.5,
            byCategory: [{ name: 'Pizzas', quantity: 30, amount: 123456.78 }],
            byProduct: [{ name: LONG, quantity: 999, amount: 123456.78 }, { name: 'Gaseosa', quantity: 5, amount: 100 }],
        });

        it('prints the sections in order after VENTAS', () => {
            const text = closeTicket(rich(), opts);
            const order = ['VENTAS', '\nTOTALES', 'POR MESERO', 'POR CATEGORIA', 'POR PRODUCTO', 'Montos antes de descuento e IVA', 'EFECTIVO C$'];
            const at = (s: string) => text.indexOf(s.replace('CATEGORIA', 'CATEGORÍA'));
            order.forEach((s) => expect(at(s)).toBeGreaterThan(-1));
            for (let i = 1; i < order.length; i++) expect(at(order[i])).toBeGreaterThan(at(order[i - 1]));
            expect(text.match(/Órdenes cobradas/g)).toHaveLength(1);
            expect(text).toMatch(/Órdenes cobradas +9\b/);
            expect(text).toMatch(/Facturas +6/);
            expect(text).toMatch(/Ticket promedio +C\$ 142\.86/);
            expect(text).toMatch(/Anulaciones +2 \(C\$ 150\.00\)/);
            expect(text).toMatch(/Otros movimientos de efectivo +C\$ 99\.50/);
            expect(text).not.toContain('Cobros');
            expect(text.split('\n').every((l) => l.length <= TICKET_WIDTH)).toBe(true);
        });

        it('skips Otros movimientos when cashOther is 0', () => {
            expect(closeTicket({ ...rich(), cashOther: 0 }, opts)).not.toContain('Otros movimientos');
        });

        it('prints every denomination, zeros included, bills then coins then US$', () => {
            const text = closeTicket(reportOf(), opts);
            const rows = text.split('\n').filter((l) => /^ +\d+ x /.test(l));
            expect(rows).toHaveLength(18);
            expect(text).toMatch(/ {2}0 x C\$ 200 +C\$ 0\.00/);
            expect(text).toMatch(/ {2}2 x C\$ 100 +C\$ 200\.00/);
            expect(text).toMatch(/ {2}3 x US\$ 1 +US\$ 3\.00/);
            const a = text.indexOf('x C$ 1000 ');
            const b = text.indexOf('x C$ 0.25 ');
            const c = text.indexOf('x US$ 100 ');
            expect(a).toBeGreaterThan(-1);
            expect(b).toBeGreaterThan(a);
            expect(c).toBeGreaterThan(b);
        });

        it('prints no denomination rows without a breakdown', () => {
            const none = reportOf();
            none.counts = { bills: [], coins: [], usdBills: [] };
            expect(closeTicket(none, opts).split('\n').filter((l) => /^ +\d+ x /.test(l))).toHaveLength(0);
        });

        it('skips the sections on an old API but still says Órdenes cobradas', () => {
            const text = closeTicket(reportOf(), opts);
            for (const s of ['POR MESERO', 'POR PRODUCTO', 'Montos antes', 'Ticket promedio']) expect(text).not.toContain(s);
            expect(text.match(/Órdenes cobradas/g)).toHaveLength(1);
            expect(text).toMatch(/Órdenes cobradas +14/);
            expect(text).not.toContain('Cobros');
        });
    });

    it('prints no bare headers when the arrays are empty', () => {
        const text = closeTicket({ ...reportOf(), byWaiter: [], byCategory: [], byProduct: [], cashOther: 0 }, opts);
        for (const s of ['POR MESERO', 'POR CATEGORÍA', 'POR PRODUCTO', 'Montos antes']) expect(text).not.toContain(s);
    });

    it('never cuts long labels: the full text survives across the wrapped lines', () => {
        const name = 'Pizza Especial De La Casa Con Extra Queso Y Muchos Ingredientes Importados';
        const report = {
            ...reportOf(),
            byWaiter: [{ userId: 1, name: 'Maria Fernanda Del Socorro Gutierrez Altamirano Lopez', cash: 1, card: 0, transfer: 0, total: 900800.5 }],
            cashOther: 34,
            byCategory: [{ name, quantity: 999, amount: 123456.78 }],
            byProduct: [{ name, quantity: 999, amount: 123456.78 }],
        };
        const text = closeTicket(report, opts);
        const flat = text.replace(/\s+/g, ' ');
        expect(flat).toContain('Maria Fernanda Del Socorro Gutierrez Altamirano Lopez');
        expect(flat).toContain('Otros movimientos de efectivo C$ 34.00');
        expect(flat.split(name).length - 1).toBe(2);
        expect(text.split('\n').every((l) => l.length <= TICKET_WIDTH)).toBe(true);
    });
});

describe('closeTicket opening count', () => {
    it('prints Fondo inicial billetaje with count x value and total, within 48 chars', () => {
        const text = closeTicket(reportOf({ openingCount: OPENING_COUNT }), opts);
        expect(text).toContain('FONDO INICIAL');
        expect(text).toMatch(/1 x Billete C\$ 500\s+C\$ 500\.00/);
        expect(text).toMatch(/3 x Billete C\$ 100\s+C\$ 300\.00/);
        expect(text).toMatch(/1 x Moneda C\$ 0\.50\s+C\$ 0\.50/);
        expect(text).toMatch(/Total fondo\s+C\$ 810\.50/);
        for (const line of text.split('\n')) expect(line.length).toBeLessThanOrEqual(TICKET_WIDTH);
    });
    it('prints nothing of it when there is no opening count', () => {
        expect(closeTicket(reportOf(), opts)).not.toContain('FONDO INICIAL');
        expect(closeTicket(reportOf({ openingCount: null }), opts)).not.toContain('Total fondo');
    });
});
