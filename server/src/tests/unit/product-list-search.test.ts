import prisma from '../../utils/prisma';
import { ProductService } from '../../services/product.service';
import { ProductController } from '../../controllers/product.controller';

function mockPrisma(total = 0) {
    const findMany = jest.spyOn(prisma.product, 'findMany').mockResolvedValue([] as never);
    const count = jest.spyOn(prisma.product, 'count').mockResolvedValue(total as never);
    return { findMany, count };
}

describe('ProductService.getAll (lista y búsqueda)', () => {
    it('sin filtros conserva el comportamiento histórico: default 100, orden por nombre', async () => {
        const { findMany, count } = mockPrisma(250);
        const result = await ProductService.getAll(1, {});
        const args = findMany.mock.calls[0][0] as { where: unknown; skip: number; take: number; orderBy: unknown };
        expect(args.where).toEqual({ companyId: 1 });
        expect(args.skip).toBe(0);
        expect(args.take).toBe(100);
        expect(args.orderBy).toEqual([{ name: 'asc' }, { id: 'asc' }]);
        expect(count).toHaveBeenCalledWith({ where: { companyId: 1 } });
        expect(result.pagination).toEqual({ page: 1, limit: 100, pageSize: 100, total: 250, totalPages: 3 });
    });

    it('mantiene el tope de 500 de los lookups existentes', async () => {
        const { findMany } = mockPrisma();
        await ProductService.getAll(1, { limit: 1000, active: true });
        expect((findMany.mock.calls[0][0] as { take: number }).take).toBe(500);
    });

    it('busca por nombre o SKU y combina con tipos, bodega e ids', async () => {
        const { findMany, count } = mockPrisma(3);
        const result = await ProductService.getAll(7, {
            search: '  queso ',
            types: ['INGREDIENT', 'BOTH'],
            warehouseId: 4,
            ids: [1, 2],
            active: true,
            page: 2,
            limit: 20,
        });
        const expectedWhere = {
            companyId: 7,
            type: { in: ['INGREDIENT', 'BOTH'] },
            OR: [{ name: { contains: 'queso' } }, { sku: { contains: 'queso' } }],
            stocks: { some: { warehouseId: 4, companyId: 7 } },
            id: { in: [1, 2] },
            active: true,
        };
        const args = findMany.mock.calls[0][0] as { where: unknown; skip: number; take: number };
        expect(args.where).toEqual(expectedWhere);
        expect(args.skip).toBe(20);
        expect(args.take).toBe(20);
        expect(count).toHaveBeenCalledWith({ where: expectedWhere });
        expect(result.pagination).toEqual({ page: 2, limit: 20, pageSize: 20, total: 3, totalPages: 1 });
    });

    it('ignora una búsqueda vacía', async () => {
        const { findMany } = mockPrisma();
        await ProductService.getAll(1, { search: '   ' });
        expect((findMany.mock.calls[0][0] as { where: unknown }).where).toEqual({ companyId: 1 });
    });
});

describe('ProductController.getAll (parámetros de query)', () => {
    function run(query: Record<string, unknown>) {
        const spy = jest.spyOn(ProductService, 'getAll').mockResolvedValue({
            data: [],
            pagination: { page: 1, limit: 100, pageSize: 100, total: 0, totalPages: 0 },
        } as never);
        const json = jest.fn();
        const req = { query, user: { companyId: 9, role: 'ADMIN' } } as never;
        const res = { json } as never;
        return { spy, json, done: ProductController.getAll(req, res, jest.fn()) };
    }

    it('acepta q, varios tipos, warehouseId, ids y pageSize', async () => {
        const { spy, json, done } = run({ q: ' pan ', type: 'INGREDIENT,BOTH,NOPE', warehouseId: '3', ids: '5,6,x,5', page: '2', pageSize: '20' });
        await done;
        expect(spy).toHaveBeenCalledWith(9, expect.objectContaining({
            search: 'pan',
            types: ['INGREDIENT', 'BOTH'],
            warehouseId: 3,
            ids: [5, 6],
            page: 2,
            limit: 20,
        }));
        expect(json).toHaveBeenCalledWith(expect.objectContaining({ success: true, data: [], pagination: expect.any(Object) }));
    });

    it('search tiene prioridad sobre q y un solo tipo usa el filtro type', async () => {
        const { spy, done } = run({ search: 'arroz', q: 'otro', type: 'PACKAGING' });
        await done;
        const filters = spy.mock.calls[0][1] as Record<string, unknown>;
        expect(filters.search).toBe('arroz');
        expect(filters.type).toBe('PACKAGING');
        expect(filters.types).toBeUndefined();
    });
});
