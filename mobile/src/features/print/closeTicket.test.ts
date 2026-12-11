import { closeTicket, TICKET_WIDTH, ticketText } from './closeTicket';
import { reportOf } from './reportFixture';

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
            totals: { ordersPaid: 14, invoices: 6, averageTicket: 142.86, voids: { count: 2, amount: 150 } },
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
            expect(text).toMatch(/Órdenes cobradas +14/);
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
            expect(text).toMatch(/ {2}0 x 200 +0.00/);
            expect(text).toMatch(/ {2}2 x 100 +200\.00/);
            expect(text).toMatch(/ {2}3 x US\$ 1 +US\$ 3\.00/);
            expect(text.indexOf('x 1000')).toBeLessThan(text.indexOf('x 0.25'));
            expect(text.indexOf('x 0.25')).toBeLessThan(text.indexOf('x US$ 100'));
        });

        it('prints no denomination rows without a breakdown', () => {
            const none = reportOf();
            none.counts = { bills: [], coins: [], usdBills: [] };
            expect(closeTicket(none, opts).split('\n').filter((l) => /^ +\d+ x /.test(l))).toHaveLength(0);
        });

        it('skips the sections on an old API but still says Órdenes cobradas', () => {
            const text = closeTicket(reportOf(), opts);
            for (const s of ['POR MESERO', 'POR PRODUCTO', 'Montos antes', 'Ticket promedio']) expect(text).not.toContain(s);
            expect(text).toMatch(/Órdenes cobradas +14/);
            expect(text).not.toContain('Cobros');
        });
    });
});
