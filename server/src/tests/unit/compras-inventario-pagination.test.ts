import { afterEach, describe, expect, it, jest } from '@jest/globals';

import prisma from '../../utils/prisma';
import { PurchaseOrderService } from '../../services/purchase-order.service';
import { PurchaseOrderController } from '../../controllers/purchase-order.controller';
import { SupplierService } from '../../services/supplier.service';
import { SupplierController } from '../../controllers/supplier.controller';
import { InventoryMovementService } from '../../services/inventory-movement.service';
import { InventoryMovementController } from '../../controllers/inventory-movement.controller';
import { KardexService } from '../../services/kardex.service';
import { KardexController } from '../../controllers/kardex.controller';
import { ProductService } from '../../services/product.service';
import { ProductController } from '../../controllers/product.controller';
import { StockAlertService } from '../../services/stock-alert.service';

afterEach(() => {
    jest.restoreAllMocks();
});

const user = { companyId: 3, role: 'SUPERADMIN', roles: ['SUPERADMIN'], timezone: 'UTC', userId: 1 };

function call(handler: (req: never, res: never, next: never) => Promise<unknown>, query: Record<string, unknown>, params: Record<string, string> = {}) {
    const json = jest.fn();
    const next = jest.fn();
    const req = { query, params, user } as never;
    const res = { json, status: jest.fn(() => ({ json })) } as never;
    return { json, next, done: handler(req, res, next as never) };
}

describe('GET /purchase-orders', () => {
    it('sin page/limit responde la forma histórica sin pagination', async () => {
        const getAll = jest.spyOn(PurchaseOrderService, 'getAll').mockResolvedValue([{ id: 1 }] as never);
        const getPaged = jest.spyOn(PurchaseOrderService, 'getPaged');
        const { json, done } = call(PurchaseOrderController.getAll, { status: 'DRAFT' });
        await done;
        expect(getAll).toHaveBeenCalled();
        expect(getPaged).not.toHaveBeenCalled();
        expect(json).toHaveBeenCalledWith({ success: true, data: [{ id: 1 }] });
    });

    it('con page pagina en el servidor y devuelve counts por estado', async () => {
        const findMany = jest.spyOn(prisma.purchaseOrder, 'findMany').mockResolvedValue([{ id: 9 }] as never);
        const count = jest.spyOn(prisma.purchaseOrder, 'count').mockResolvedValue(41 as never);
        jest.spyOn(prisma.purchaseOrder, 'groupBy').mockResolvedValue([
            { status: 'DRAFT', _count: { _all: 2 } },
            { status: 'RECEIVED', _count: { _all: 5 } },
        ] as never);
        const { json, done } = call(PurchaseOrderController.getAll, {
            page: '2', limit: '20', status: 'all', q: ' #12 ', payment: 'overdue', startDate: '2026-11-01', endDate: '2026-11-30',
        });
        await done;
        const args = findMany.mock.calls[0][0] as { where: { AND: unknown[] }; skip: number; take: number; orderBy: unknown };
        expect(args.skip).toBe(20);
        expect(args.take).toBe(20);
        expect(args.orderBy).toEqual([{ date: 'desc' }, { id: 'desc' }]);
        expect(args.where.AND).toEqual(expect.arrayContaining([
            { companyId: 3 },
            { OR: [{ supplier: { name: { contains: '#12' } } }, { invoiceNumber: { contains: '#12' } }, { id: 12 }] },
            expect.objectContaining({ invoiceType: 'CREDIT', paymentStatus: { not: 'PAID' }, paymentDueDate: { lt: expect.any(Date) } }),
            // status "all": las parcialmente recibidas siguen visibles fuera del rango.
            { OR: [{ date: { gte: expect.any(Date), lte: expect.any(Date) } }, { status: 'PARTIALLY_RECEIVED' }] },
        ]));
        expect(count).toHaveBeenCalled();
        expect(json).toHaveBeenCalledWith({
            counts: { all: 7, DRAFT: 2, ISSUED: 0, PARTIALLY_RECEIVED: 0, RECEIVED: 5, CANCELLED: 0 },
            success: true,
            data: [{ id: 9 }],
            pagination: { page: 2, limit: 20, pageSize: 20, total: 41, totalPages: 3 },
        });
    });

    it('filtrar por otro estado no conserva las parciales fuera de rango y los counts ignoran el estado', async () => {
        const findMany = jest.spyOn(prisma.purchaseOrder, 'findMany').mockResolvedValue([] as never);
        jest.spyOn(prisma.purchaseOrder, 'count').mockResolvedValue(0 as never);
        const groupBy = jest.spyOn(prisma.purchaseOrder, 'groupBy').mockResolvedValue([] as never);
        await PurchaseOrderService.getPaged(3, { status: 'RECEIVED', startDate: new Date('2026-11-01T00:00:00Z') }, { skip: 0, take: 25 });
        const where = (findMany.mock.calls[0][0] as { where: { AND: unknown[] } }).where;
        expect(where.AND).toEqual([{ companyId: 3 }, { date: { gte: new Date('2026-11-01T00:00:00Z') } }, { status: 'RECEIVED' }]);
        const countWhere = (groupBy.mock.calls[0][0] as unknown as { where: { AND: unknown[] } }).where;
        expect(countWhere.AND).toEqual([
            { companyId: 3 },
            { OR: [{ date: { gte: new Date('2026-11-01T00:00:00Z') } }, { status: 'PARTIALLY_RECEIVED' }] },
        ]);
    });
});

describe('GET /suppliers', () => {
    it('sin page conserva la forma histórica', async () => {
        jest.spyOn(SupplierService, 'getAll').mockResolvedValue([{ id: 1 }] as never);
        const { json, done } = call(SupplierController.getAll, { active: 'true' });
        await done;
        expect(json).toHaveBeenCalledWith({ success: true, data: [{ id: 1 }] });
    });

    it('con limit busca por nombre/contacto/tipo y filtra por supplyType', async () => {
        const findMany = jest.spyOn(prisma.supplier, 'findMany').mockResolvedValue([] as never);
        jest.spyOn(prisma.supplier, 'count').mockResolvedValue(0 as never);
        const { json, done } = call(SupplierController.getAll, { limit: '10', q: 'lac', supplyType: 'Lácteos' });
        await done;
        const args = findMany.mock.calls[0][0] as { where: unknown; orderBy: unknown; take: number };
        expect(args.where).toEqual({
            companyId: 3,
            supplyType: 'Lácteos',
            OR: [{ name: { contains: 'lac' } }, { contact: { contains: 'lac' } }, { supplyType: { contains: 'lac' } }],
        });
        expect(args.orderBy).toEqual([{ name: 'asc' }, { id: 'asc' }]);
        expect(json).toHaveBeenCalledWith(expect.objectContaining({ pagination: { page: 1, limit: 10, pageSize: 10, total: 0, totalPages: 0 } }));
    });
});

describe('GET /inventory-movements', () => {
    it('sin page conserva data como arreglo sin pagination', async () => {
        jest.spyOn(InventoryMovementService, 'getAll').mockResolvedValue([] as never);
        const countAll = jest.spyOn(InventoryMovementService, 'countAll');
        const { json, done } = call(InventoryMovementController.getAll, { type: 'TRANSFER' });
        await done;
        expect(countAll).not.toHaveBeenCalled();
        expect(json).toHaveBeenCalledWith({ success: true, data: [] });
    });

    it('con page agrega pagination con el total y respeta el tope de 500', async () => {
        const findMany = jest.spyOn(prisma.inventoryMovement, 'findMany').mockResolvedValue([] as never);
        jest.spyOn(prisma.inventoryMovement, 'count').mockResolvedValue(1200 as never);
        const { json, done } = call(InventoryMovementController.getAll, { page: '2', limit: '1000', type: 'TRANSFER' });
        await done;
        const args = findMany.mock.calls[0][0] as { skip: number; take: number };
        expect(args).toEqual(expect.objectContaining({ skip: 500, take: 500 }));
        expect(json).toHaveBeenCalledWith({
            success: true, data: [], pagination: { page: 2, limit: 500, pageSize: 500, total: 1200, totalPages: 3 },
        });
    });
});

describe('GET /reports/kardex paginado', () => {
    const movement = (id: number, quantity: number, balanceQty: number, warehouseId = 2) => ({
        id, companyId: 3, productId: 7, warehouseId, userId: 1, type: 'IN', direction: 'IN', quantity,
        unitCost: 1, totalCost: quantity, balanceQty, balanceCost: balanceQty,
        createdAt: new Date(`2026-11-0${id}T12:00:00.000Z`), reference: null, reason: null,
        originalUnit: null, originalQuantity: null, reversalOfId: null, reversalGroupId: null,
    });

    it('la página trae el saldo previo correcto y los totales cubren todo el periodo', async () => {
        jest.spyOn(prisma.product, 'findFirst').mockResolvedValue({
            id: 7, name: 'Harina', sku: 'H', unit: 'kg', currentAverageCost: 1, baseUnit: { abbreviation: 'kg' },
        } as never);
        const findMany = jest.spyOn(prisma.inventoryMovement, 'findMany')
            .mockResolvedValueOnce([movement(1, 5, 5), movement(2, 3, 8), movement(3, 2, 10)] as never)
            .mockResolvedValueOnce([
                { id: 2, warehouse: { id: 2, name: 'Central', branch: null }, user: { name: 'Ana' } },
            ] as never);
        const { json, done } = call(KardexController.getKardex, { productId: '7', page: '2', limit: '1' });
        await done;
        expect((findMany.mock.calls[0][0] as { include?: unknown }).include).toBeUndefined();
        const body = json.mock.calls[0][0] as Record<string, unknown> & { data: Array<Record<string, unknown>> };
        expect(body.success).toBe(true);
        expect(body.data).toHaveLength(1);
        expect(body.data[0]).toEqual(expect.objectContaining({ id: 2, balance: 8, warehouse: 'Central', user: 'Ana' }));
        expect(body.pageOpeningBalance).toEqual({ quantity: 5, cost: 5 });
        expect(body.totals).toEqual({ totalIn: 10, totalOut: 0, netChange: 10 });
        expect(body.closingBalance).toEqual({ quantity: 10, cost: 10 });
        expect(body.pagination).toEqual({ page: 2, limit: 1, pageSize: 1, total: 3, totalPages: 3 });
        expect(body.movements).toBeUndefined();
    });

    it('sin page responde el objeto histórico', async () => {
        jest.spyOn(KardexService, 'generateKardex').mockResolvedValue({ movements: [] } as never);
        const { json, done } = call(KardexController.getKardex, { productId: '7' });
        await done;
        expect(json).toHaveBeenCalledWith({ movements: [] });
    });
});

describe('GET /products/low-stock', () => {
    it('sin page conserva el arreglo completo', async () => {
        jest.spyOn(ProductService, 'getLowStock').mockResolvedValue([{ id: 1 }] as never);
        const paged = jest.spyOn(ProductService, 'getLowStockPaged');
        const { json, done } = call(ProductController.getLowStock, {});
        await done;
        expect(paged).not.toHaveBeenCalled();
        expect(json).toHaveBeenCalledWith({ success: true, data: [{ id: 1 }] });
    });

    it('con page pagina en la base de datos y conserva el orden de ids', async () => {
        jest.spyOn(prisma, '$queryRaw')
            .mockResolvedValueOnce([{ id: 4 }, { id: 2 }] as never)
            .mockResolvedValueOnce([{ total: BigInt(12) }] as never);
        jest.spyOn(prisma.product, 'findMany').mockResolvedValue([{ id: 2 }, { id: 4 }] as never);
        const { json, done } = call(ProductController.getLowStock, { page: '1', limit: '2' });
        await done;
        expect(json).toHaveBeenCalledWith({
            success: true, data: [{ id: 4 }, { id: 2 }], pagination: { page: 1, limit: 2, pageSize: 2, total: 12, totalPages: 6 },
        });
    });
});

describe('StockAlertService.getLowStockProductsPaged', () => {
    it('pagina y cuenta en SQL y conserva el orden de ids', async () => {
        jest.spyOn(prisma, '$queryRaw')
            .mockResolvedValueOnce([{ id: 4 }, { id: 2 }] as never)
            .mockResolvedValueOnce([{ total: BigInt(7) }] as never);
        const findMany = jest.spyOn(prisma.product, 'findMany').mockResolvedValue([
            { id: 2, name: 'B', sku: null, unit: 'kg', minStock: 5, baseUnit: null, stocks: [] },
            { id: 4, name: 'A', sku: 'A1', unit: 'kg', minStock: 5, baseUnit: null, stocks: [{ quantity: -1, warehouse: { id: 1, name: 'W', branch: null } }] },
        ] as never);
        const res = await StockAlertService.getLowStockProductsPaged(3, { skip: 0, take: 2 });
        expect(res.total).toBe(7);
        expect(res.items.map((i) => i.productId)).toEqual([4, 2]);
        expect(findMany).toHaveBeenCalledTimes(1);
        expect(res.items[0].currentStock).toBe(-1);
    });
});
