import fs from 'node:fs';
import path from 'node:path';
import { afterEach, describe, expect, it, jest } from '@jest/globals';
import prisma from '../../utils/prisma';
import { SETTINGS_REGISTRY } from '../../constants/settings-registry';
import { OrderService } from '../../services/order.service';

const read = (rel: string) => fs.readFileSync(path.resolve(__dirname, rel), 'utf8').replace(/\r\n/g, '\n');

describe('Silla por línea (OrderItem.seat)', () => {
    it('assertSeat acepta vacío como mesa y sillas de 1 a 50', () => {
        expect(OrderService.assertSeat(undefined)).toBeNull();
        expect(OrderService.assertSeat(null)).toBeNull();
        expect(OrderService.assertSeat(3)).toBe(3);
        expect(OrderService.assertSeat(50)).toBe(50);
    });

    it('assertSeat rechaza valores fuera de rango o no enteros', () => {
        for (const bad of [0, 51, 2.5, 'x', -1]) {
            expect(() => OrderService.assertSeat(bad)).toThrow('La silla debe ser un número entre 1 y 50');
        }
    });

    it('guarda la silla en las tres altas de líneas y ships su migración', () => {
        const service = read('../../services/order.service.ts');
        expect(service.match(/seat: this\.assertSeat\(/g)?.length).toBe(3);
        const migration = read('../../../prisma/migrations/20261207000000_order_item_seat/migration.sql');
        expect(migration).toContain('ADD COLUMN `seat` INTEGER NULL');
        expect(read('../../../prisma/schema.prisma')).toMatch(/model OrderItem \{[\s\S]*?\n {2}seat +Int\?/);
    });

    it('la anulación parcial conserva la silla de la línea', () => {
        const service = read('../../services/order.service.ts');
        expect(service).toContain('seat: item.seat,\n                        voidedFromItemId: item.id');
    });

    it('el traslado parcial copia la silla y la lee', () => {
        const service = read('../../services/table-account.service.ts');
        expect(service).toContain('originTableId: item.originTableId ?? sourceTableId,\n                            seat: item.seat,');
        expect(service).toMatch(/notes: true,\s*\n\s*seat: true,/);
    });
});

describe('OrderService.setItemsSeat', () => {
    type Opts = { status?: string; financialStatus?: string; invoiceNumber?: string | null; splitInvoices?: unknown[]; payments?: unknown[]; items?: Array<{ id: number; quantity: number; seat?: number | null }>; plan?: boolean };
    function seatTx(opts: Opts = {}) {
        return {
            $queryRaw: jest.fn(async () => []),
            order: {
                findFirst: jest.fn(async () => ({
                    id: 41, status: opts.status ?? 'IN_PREPARATION', financialStatus: opts.financialStatus ?? 'UNPAID',
                    payments: opts.payments ?? [],
                    invoiceNumber: opts.invoiceNumber ?? null,
                    splitInvoices: opts.splitInvoices ?? [],
                })),
            },
            orderItem: {
                findMany: jest.fn(async (args: { where: { id: { in: number[] } } }) => (opts.items ?? [{ id: 10, quantity: 2 }, { id: 11, quantity: 1 }])
                    .filter((line) => args.where.id.in.includes(line.id))),
                updateMany: jest.fn(async (_args: unknown) => ({ count: 2 })),
            },
            orderSplitPlan: { deleteMany: jest.fn(async (_args: unknown) => ({ count: opts.plan ? 1 : 0 })) },
        };
    }
    function useSeatTx(tx: ReturnType<typeof seatTx>) {
        jest.spyOn(prisma, '$transaction').mockImplementation(
            (async (callback: (db: typeof tx) => unknown) => callback(tx)) as never
        );
    }
    afterEach(() => { jest.restoreAllMocks(); });

    it('cambia la silla de las líneas y borra un plan de división sin pagos', async () => {
        const tx = seatTx({ plan: true });
        useSeatTx(tx);
        const result = await OrderService.setItemsSeat(41, 1, [10, 11], 2);
        expect(tx.orderItem.updateMany).toHaveBeenCalledWith({ where: { id: { in: [10, 11] }, orderId: 41 }, data: { seat: 2 } });
        expect(tx.orderSplitPlan.deleteMany).toHaveBeenCalledWith({ where: { orderId: 41 } });
        expect(result).toEqual([{ id: 10, seat: 2 }, { id: 11, seat: 2 }]);
    });

    it('si las líneas ya están en esa silla no actualiza ni borra el plan guardado', async () => {
        const tx = seatTx({ plan: true, items: [{ id: 10, quantity: 2, seat: 2 }] });
        useSeatTx(tx);
        await OrderService.setItemsSeat(41, 1, [10], 2);
        expect(tx.orderItem.updateMany).not.toHaveBeenCalled();
        expect(tx.orderSplitPlan.deleteMany).not.toHaveBeenCalled();
    });

    it('null devuelve las líneas a la mesa', async () => {
        const tx = seatTx({ items: [{ id: 10, quantity: 1, seat: 3 }] });
        useSeatTx(tx);
        await OrderService.setItemsSeat(41, 1, [10], null);
        expect(tx.orderItem.updateMany).toHaveBeenCalledWith(expect.objectContaining({ data: { seat: null } }));
    });

    it('rechaza con 409 si la orden ya tiene pagos', async () => {
        useSeatTx(seatTx({ payments: [{ id: 1 }] }));
        await expect(OrderService.setItemsSeat(41, 1, [10], 2)).rejects.toMatchObject({
            statusCode: 409, message: 'La orden ya tiene pagos: la silla no se puede cambiar',
        });
    });

    it('rechaza con 409 una orden ya facturada (factura única o por comensal)', async () => {
        for (const opts of [{ invoiceNumber: 'F-000123' }, { splitInvoices: [{ id: 7 }] }]) {
            useSeatTx(seatTx(opts));
            await expect(OrderService.setItemsSeat(41, 1, [10], 2)).rejects.toMatchObject({
                statusCode: 409, message: 'La orden ya está facturada: la silla no se puede cambiar',
            });
            jest.restoreAllMocks();
        }
    });

    it('rechaza con 409 una orden cerrada', async () => {
        useSeatTx(seatTx({ financialStatus: 'PAID' }));
        await expect(OrderService.setItemsSeat(41, 1, [10], 2)).rejects.toMatchObject({
            statusCode: 409, message: 'No se puede cambiar la silla de una orden cerrada',
        });
    });

    it('rechaza con 400 líneas de otra orden o anuladas', async () => {
        useSeatTx(seatTx({ items: [{ id: 10, quantity: 0 }] }));
        await expect(OrderService.setItemsSeat(41, 1, [10, 99], 2)).rejects.toMatchObject({
            statusCode: 400, message: 'Producto no válido para esta orden',
        });
    });

    it('rechaza con 404 una orden inexistente y 400 una silla inválida', async () => {
        const tx = seatTx();
        tx.order.findFirst = jest.fn(async () => null) as never;
        useSeatTx(tx);
        await expect(OrderService.setItemsSeat(41, 1, [10], 2)).rejects.toMatchObject({ statusCode: 404 });
        await expect(OrderService.setItemsSeat(41, 1, [10], 0)).rejects.toMatchObject({ statusCode: 400 });
    });

    it('expone la ruta y el ajuste por sucursal', () => {
        expect(read('../../routes/order.routes.ts')).toContain("router.patch('/:id/items/seat'");
        const def = SETTINGS_REGISTRY.find((d) => d.key === 'tables.seatAccounts');
        expect(def).toMatchObject({ type: 'boolean', default: 'false', group: 'ventas', section: 'propinas', label: 'Cuentas por silla', branchable: true });
    });
});

describe('Comanda con silla', () => {
    it('los datos de la comanda llevan la silla de cada línea', () => {
        const service = read('../../services/ticket-printing.service.ts');
        expect(service).toContain('seat: item.seat ?? null,');
        expect(service).toContain('originTableNumber: item.originTableId && item.originTableId !== order.tableId');
    });
});
