import { afterEach, describe, expect, it, jest } from '@jest/globals';
import ExcelJS from 'exceljs';

import prisma from '../../utils/prisma';
import {
    SupplierPriceIntelController, parsePriceIntelFilters, resolvePriceIntelPeriod,
} from '../../controllers/supplier-price-intel.controller';
import { SupplierController } from '../../controllers/supplier.controller';
import {
    SupplierPriceIntelService,
    buildPriceHistoryWorkbook,
    computePriceIntel,
    effectiveLine,
    excelLocalDate,
    withPreviousVariation,
    type PriceRow,
} from '../../services/supplier-price-intel.service';

afterEach(() => {
    jest.restoreAllMocks();
});

let seq = 0;
const row = (over: Partial<PriceRow>): PriceRow => ({
    itemId: ++seq,
    date: new Date('2026-10-01T12:00:00Z'),
    purchaseOrderId: seq,
    supplierId: 1,
    supplierName: 'Proveedor A',
    branchName: 'Central',
    productId: 10,
    productName: 'Harina',
    productSku: 'H-1',
    unit: 'g',
    quantity: 1000,
    unitCost: 0.02,
    subtotal: 20,
    ...over,
});

describe('computePriceIntel', () => {
    const focus = [
        row({ date: new Date('2026-09-01T12:00:00Z'), unitCost: 10, quantity: 10, subtotal: 100 }),
        row({ date: new Date('2026-10-01T12:00:00Z'), unitCost: 11, quantity: 10, subtotal: 110 }),
        row({ date: new Date('2026-11-01T12:00:00Z'), unitCost: 12, quantity: 20, subtotal: 240 }),
        row({ productId: 20, productName: 'Aceite', unitCost: 5, quantity: 10, subtotal: 50 }),
    ];
    const market = [
        ...focus,
        row({ supplierId: 2, supplierName: 'Proveedor B', date: new Date('2026-10-15T12:00:00Z'), unitCost: 10.5, quantity: 5, subtotal: 52.5 }),
        row({ supplierId: 3, supplierName: 'Proveedor C', date: new Date('2026-10-20T12:00:00Z'), unitCost: 11.5, quantity: 5, subtotal: 57.5 }),
    ];

    it('calcula precios, inflación, volatilidad, alternativa más barata y ahorro', () => {
        const result = computePriceIntel(focus, market, { threshold: 10, previousSpend: 400 });
        const harina = result.products.find((p) => p.productId === 10)!;
        expect(harina.lastPrice).toBe(12);
        expect(harina.firstPrice).toBe(10);
        expect(harina.minPrice).toBe(10);
        expect(harina.maxPrice).toBe(12);
        // (10×10 + 11×10 + 12×20) / 40 = 11.25
        expect(harina.avgPrice).toBe(11.25);
        expect(harina.varVsAvgPct).toBeCloseTo(6.67, 2);
        expect(harina.inflationPct).toBe(20);
        expect(harina.volatilityPct).toBeCloseTo(7.42, 2);
        expect(harina.bestAlternative).toEqual(expect.objectContaining({ supplierId: 2, price: 10.5 }));
        expect(harina.cheapestSupplier.supplierId).toBe(2);
        // (12 - 10.5) × 40
        expect(harina.potentialSavings).toBe(60);
        expect(harina.alerts).toEqual({ strongIncrease: true, pricierThanAlternative: true });

        const aceite = result.products.find((p) => p.productId === 20)!;
        expect(aceite.inflationPct).toBeNull();
        expect(aceite.volatilityPct).toBeNull();
        expect(aceite.bestAlternative).toBeNull();
        expect(aceite.potentialSavings).toBeNull();
        expect(aceite.alerts).toEqual({ strongIncrease: false, pricierThanAlternative: false });

        expect(result.kpis.totalSpend).toBe(500);
        expect(result.kpis.spendChangePct).toBe(25);
        expect(result.kpis.weightedInflationPct).toBe(20);
        expect(result.kpis.potentialSavings).toBe(60);
        expect(result.kpis.savingsPctOfSpend).toBe(12);
        expect(result.kpis.productsAboveThreshold).toBe(1);
        // Harina = 90 % del gasto → solo ella es clase A.
        expect(result.products[0].productId).toBe(10);
        expect(result.products[0].sharePct).toBe(90);
        expect(result.products.map((p) => p.paretoClass)).toEqual(['A', 'B']);
        expect(result.kpis.paretoProducts).toBe(1);
    });

    it('no reporta ahorro si el proveedor actual ya es el más barato', () => {
        const cheap = [row({ unitCost: 9, quantity: 10, subtotal: 90 })];
        const result = computePriceIntel(cheap, [...cheap, row({ supplierId: 2, supplierName: 'B', unitCost: 10 })]);
        expect(result.products[0].potentialSavings).toBe(0);
        expect(result.products[0].alerts.pricierThanAlternative).toBe(false);
        expect(result.kpis.previousSpend).toBeNull();
        expect(result.kpis.spendChangePct).toBeNull();
    });

    it('vista global: el ahorro solo cuenta lo comprado al proveedor más caro', () => {
        const rows = [
            row({ supplierId: 1, supplierName: 'A', date: new Date('2026-09-01T00:00:00Z'), unitCost: 10, quantity: 100, subtotal: 1000 }),
            row({ supplierId: 2, supplierName: 'B', date: new Date('2026-10-01T00:00:00Z'), unitCost: 12, quantity: 1, subtotal: 12 }),
        ];
        const result = computePriceIntel(rows, rows);
        expect(result.products[0].lastSupplierName).toBe('B');
        expect(result.products[0].bestAlternative?.supplierName).toBe('A');
        expect(result.products[0].potentialSavings).toBe(2);
    });

    it('vista global: cambiar a un proveedor más caro no es inflación ni alza fuerte', () => {
        const rows = [
            row({ supplierId: 1, supplierName: 'A', date: new Date('2026-09-01T12:00:00Z'), unitCost: 10, quantity: 10, subtotal: 100 }),
            row({ supplierId: 2, supplierName: 'B', date: new Date('2026-10-01T12:00:00Z'), unitCost: 12, quantity: 10, subtotal: 120 }),
        ];
        const p = computePriceIntel(rows, rows, { threshold: 10 }).products[0];
        expect(p.inflationPct).toBeNull();
        expect(p.varVsAvgPct).toBeNull();
        expect(p.alerts.strongIncrease).toBe(false);
        // El efecto mezcla se ve como "hay más barato".
        expect(p.alerts.pricierThanAlternative).toBe(true);
    });

    it('vista global: inflación por proveedor ponderada por gasto', () => {
        const rows = [
            row({ supplierId: 1, supplierName: 'A', date: new Date('2026-09-01T12:00:00Z'), unitCost: 10, quantity: 10, subtotal: 100 }),
            row({ supplierId: 1, supplierName: 'A', date: new Date('2026-10-01T12:00:00Z'), unitCost: 11, quantity: 10, subtotal: 110 }),
            row({ supplierId: 2, supplierName: 'B', date: new Date('2026-09-05T12:00:00Z'), unitCost: 20, quantity: 10, subtotal: 200 }),
            row({ supplierId: 2, supplierName: 'B', date: new Date('2026-10-05T12:00:00Z'), unitCost: 20, quantity: 10, subtotal: 200 }),
        ];
        const p = computePriceIntel(rows, rows).products[0];
        // A: +10 % con gasto 210; B: 0 % con gasto 400 -> 2100 / 610
        expect(p.inflationPct).toBeCloseTo(3.44, 2);
        // Última compra de B, igual a su promedio.
        expect(p.varVsAvgPct).toBe(0);
    });

    it('variación vs compra anterior por producto y proveedor', () => {
        const rows = withPreviousVariation([
            row({ date: new Date('2026-09-01T00:00:00Z'), unitCost: 10 }),
            row({ date: new Date('2026-10-01T00:00:00Z'), unitCost: 12 }),
            row({ date: new Date('2026-10-02T00:00:00Z'), unitCost: 50, supplierId: 2 }),
        ]);
        expect(rows.map((r) => r.variationPct)).toEqual([null, 20, null]);
    });
});

describe('SupplierPriceIntelService', () => {
    it('OC parcial o con saldo cerrado: usa lo recibido (en unidad base) y no lo pedido', () => {
        const item = { quantity: 10, cost: 50, subtotal: 500, receivedQuantity: 4, conversionFactor: 1000, baseQuantity: 10000 };
        expect(effectiveLine(item, true)).toEqual({ baseQuantity: 4000, spend: 200 });
        expect(effectiveLine(item, false)).toEqual({ baseQuantity: 10000, spend: 500 });
        expect(effectiveLine({ ...item, receivedQuantity: 0 }, true)).toEqual({ baseQuantity: 0, spend: 0 });
    });

    it('getRows mide las líneas de OC parciales por lo recibido y excluye las no recibidas', async () => {
        const raw = (over: Record<string, unknown>, order: Record<string, unknown>) => ({
            id: 1, quantity: 10, cost: 50, subtotal: 500, receivedQuantity: 4, conversionFactor: 1000, baseQuantity: 10000, baseCost: 0.05,
            product: { id: 10, name: 'Harina', sku: 'H', unit: 'kg', baseUnit: { abbreviation: 'g' } },
            purchaseOrder: { id: 9, date: new Date('2026-10-01T12:00:00Z'), supplierId: 1, supplier: { name: 'A' }, branch: null, ...order },
            ...over,
        });
        const findMany = jest.spyOn(prisma.purchaseOrderItem, 'findMany').mockResolvedValue([
            raw({}, { status: 'PARTIALLY_RECEIVED', receivingClosedAt: null }),
            raw({ id: 2 }, { status: 'RECEIVED', receivingClosedAt: new Date() }),
            raw({ id: 3 }, { status: 'RECEIVED', receivingClosedAt: null }),
        ] as never);
        const rows = await SupplierPriceIntelService.getRows(1, {});
        expect(rows.map((r) => [r.quantity, r.subtotal])).toEqual([[4000, 200], [4000, 200], [10000, 500]]);
        // Las líneas con receivedQuantity = 0 de OC parciales/cerradas no se traen.
        const where = (findMany.mock.calls[0][0] as { where: Record<string, unknown> }).where;
        expect(where.OR).toEqual([
            { purchaseOrder: { status: 'RECEIVED', receivingClosedAt: null } },
            { receivedQuantity: { gt: 0 } },
        ]);
    });

    it('filtra por compañía, sucursal, proveedor y estados con precio; busca alternativas fuera del proveedor', async () => {
        const findMany = jest.spyOn(prisma.purchaseOrderItem, 'findMany').mockResolvedValue([] as never);
        const aggregate = jest.spyOn(prisma.purchaseOrderItem, 'aggregate').mockResolvedValue({ _sum: { subtotal: 300 } } as never);
        await SupplierPriceIntelService.getSummary(7, {
            supplierId: 3, branchId: 2, productId: 10,
            dateFrom: new Date('2026-10-01T00:00:00Z'), dateTo: new Date('2026-10-31T00:00:00Z'),
        });
        const where = (findMany.mock.calls[0][0] as { where: Record<string, unknown> }).where;
        expect(where).toEqual(expect.objectContaining({
            productId: 10,
            purchaseOrder: expect.objectContaining({
                companyId: 7, supplierId: 3, branchId: 2,
                status: { in: ['RECEIVED', 'PARTIALLY_RECEIVED'] },
            }),
        }));
        // Sin compras no se consulta el mercado; el período anterior se suma en BD
        // (OC completas) + recibido x costo de las parciales.
        expect(findMany).toHaveBeenCalledTimes(2);
        expect(aggregate).toHaveBeenCalledTimes(1);
        const previousWhere = (aggregate.mock.calls[0][0] as { where: { AND: Array<{ purchaseOrder: { date?: { lte: Date } } }> } }).where;
        expect(previousWhere.AND[0].purchaseOrder.date!.lte.getTime()).toBeLessThan(new Date('2026-10-01T00:00:00Z').getTime());
    });

    it('gasto del período anterior: completas por suma y parciales por lo recibido', async () => {
        jest.spyOn(prisma.purchaseOrderItem, 'aggregate').mockResolvedValue({ _sum: { subtotal: 300 } } as never);
        jest.spyOn(prisma.purchaseOrderItem, 'findMany').mockResolvedValue([{ receivedQuantity: 2, cost: 25 }] as never);
        const spend = await SupplierPriceIntelService.spendBetween(1, {}, new Date('2026-09-01'), new Date('2026-09-30'));
        expect(spend).toBe(350);
    });
});

describe('parsePriceIntelFilters', () => {
    const req = (over: Record<string, unknown>) => ({
        user: { companyId: 1, role: 'BODEGA', roles: ['BODEGA'], branchId: 4, timezone: 'America/Managua' },
        params: {}, query: {}, ...over,
    }) as never;

    it('toma el proveedor de la ruta (string o número) y fija la sucursal del usuario no admin', () => {
        expect(parsePriceIntelFilters(req({ params: { id: '5' }, query: { branchId: '9' } }))).toEqual(expect.objectContaining({
            supplierId: 5, branchId: 4, threshold: 10,
        }));
        expect(parsePriceIntelFilters(req({ params: { id: 6 } })).supplierId).toBe(6);
        expect(parsePriceIntelFilters(req({ query: { supplierId: '7', threshold: '15' } }))).toEqual(expect.objectContaining({
            supplierId: 7, threshold: 15,
        }));
    });

    it('sin fechas usa los últimos 90 días; rechaza rangos de más de 2 años', () => {
        const now = new Date('2026-11-29T18:00:00Z');
        const { dateFrom, dateTo } = resolvePriceIntelPeriod(undefined, '', 'America/Managua', now);
        // 2026-09-01 00:00 en Managua (UTC-6) -> 06:00Z; fin del día local 2026-11-29.
        expect(dateFrom.toISOString()).toBe('2026-09-01T06:00:00.000Z');
        expect(dateTo.toISOString()).toBe('2026-11-30T05:59:59.999Z');
        const onlyTo = resolvePriceIntelPeriod(undefined, '2026-10-31', 'UTC', now);
        expect(Math.round((onlyTo.dateTo.getTime() - onlyTo.dateFrom.getTime()) / 86400000)).toBe(90);
        expect(() => resolvePriceIntelPeriod('2023-01-01', '2026-01-01', 'UTC', now)).toThrow('2 años');
    });

    it('detalle de compras (rows) usa el scope de sucursal del usuario no admin', async () => {
        const getRows = jest.spyOn(SupplierPriceIntelService, 'getRows').mockResolvedValue([
            row({ date: new Date('2026-09-01T12:00:00Z'), unitCost: 10 }),
            row({ date: new Date('2026-10-01T12:00:00Z'), unitCost: 12 }),
        ]);
        jest.spyOn(prisma.supplier, 'findFirst').mockResolvedValue({ name: 'A' } as never);
        const res = { json: jest.fn() };
        const next = jest.fn();
        await SupplierPriceIntelController.rows(req({ params: { id: '5' }, query: { branchId: '9' } }), res as never, next);
        expect(getRows).toHaveBeenCalledWith(1, expect.objectContaining({ supplierId: 5, branchId: 4 }));
        const payload = (res.json.mock.calls[0][0] as { data: Array<{ variationPct: number | null }> }).data;
        expect(payload.map((r) => r.variationPct)).toEqual([20, null]);
        expect(next).not.toHaveBeenCalled();
    });

    it('el endpoint heredado /:id/price-history también limita a la sucursal del usuario', async () => {
        const findMany = jest.spyOn(prisma.purchaseOrderItem, 'findMany').mockResolvedValue([] as never);
        const res = { json: jest.fn() };
        await SupplierController.getPriceHistory(req({ params: { id: '5' }, query: { branchId: '9' } }), res as never, jest.fn());
        const where = (findMany.mock.calls[0][0] as { where: { purchaseOrder: Record<string, unknown> } }).where;
        expect(where.purchaseOrder).toEqual(expect.objectContaining({ supplierId: 5, companyId: 1, branchId: 4 }));
    });

    it('el controlador pasa el proveedor de la ruta al servicio y responde 404 si no es de la compañía', async () => {
        const getSummary = jest.spyOn(SupplierPriceIntelService, 'getSummary').mockResolvedValue({} as never);
        const findFirst = jest.spyOn(prisma.supplier, 'findFirst').mockResolvedValue({ name: 'A' } as never);
        const res = { json: jest.fn() };
        const next = jest.fn();
        await SupplierPriceIntelController.summary(req({ params: { id: '5' } }), res as never, next);
        expect(getSummary).toHaveBeenCalledWith(1, expect.objectContaining({ supplierId: 5, branchId: 4 }));
        expect(res.json).toHaveBeenCalled();

        findFirst.mockResolvedValue(null as never);
        await SupplierPriceIntelController.summary(req({ params: { id: '8' } }), res as never, next);
        expect(next).toHaveBeenCalledWith(expect.objectContaining({ statusCode: 404 }));
    });
});

describe('buildPriceHistoryWorkbook', () => {
    it('genera hojas de detalle y resumen con encabezados y valores numéricos', async () => {
        const rows = [
            row({ date: new Date('2026-09-01T12:00:00Z'), unitCost: 10, quantity: 10, subtotal: 100 }),
            row({ date: new Date('2026-10-01T12:00:00Z'), unitCost: 12, quantity: 10, subtotal: 120 }),
        ];
        const summary = computePriceIntel(rows, rows);
        const buffer = await buildPriceHistoryWorkbook(rows, summary, { title: 'x', includeSupplier: false });
        const wb = new ExcelJS.Workbook();
        await wb.xlsx.load(buffer as unknown as ArrayBuffer);
        expect(wb.worksheets.map((w) => w.name)).toEqual(['Detalle', 'Resumen por producto']);
        const detail = wb.getWorksheet('Detalle')!;
        expect(detail.getRow(1).values).toEqual(expect.arrayContaining([
            'Fecha', 'OC', 'Producto', 'Unidad', 'Cantidad', 'Precio unitario', 'Var. vs compra anterior',
        ]));
        // Fila más reciente primero, con +20 % vs la compra anterior.
        expect(detail.getRow(2).getCell(8).value).toBe(12);
        expect(detail.getRow(2).getCell(10).value).toBeCloseTo(0.2, 5);
        const resume = wb.getWorksheet('Resumen por producto')!;
        expect(resume.getRow(1).values).toEqual(expect.arrayContaining(['Último precio', 'Inflación del período', 'Ahorro potencial']));
        expect(resume.getRow(2).getCell(1).value).toBe('Harina');
    });

    it('la fecha del Excel es el día local del usuario, no el día UTC', async () => {
        // 19:30 del 2026-10-01 en Managua = 01:30Z del 2026-10-02.
        const late = new Date('2026-10-02T01:30:00Z');
        expect(excelLocalDate(late, 'America/Managua').toISOString()).toBe('2026-10-01T00:00:00.000Z');
        const rows = [row({ date: late })];
        const buffer = await buildPriceHistoryWorkbook(rows, computePriceIntel(rows, rows), {
            title: 'x', includeSupplier: false, timeZone: 'America/Managua',
        });
        const wb = new ExcelJS.Workbook();
        await wb.xlsx.load(buffer as unknown as ArrayBuffer);
        const cell = wb.getWorksheet('Detalle')!.getRow(2).getCell(1).value as Date;
        expect(cell.toISOString().slice(0, 10)).toBe('2026-10-01');
    });
});
