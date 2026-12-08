import api from '../../services/api';

export interface SupplierRef {
    supplierId: number;
    supplierName: string;
    price: number;
    date: string;
}

export interface ProductPriceIntel {
    productId: number;
    productName: string;
    productSku: string | null;
    unit: string;
    purchases: number;
    quantity: number;
    spend: number;
    sharePct: number;
    cumulativeSharePct: number;
    paretoClass: 'A' | 'B';
    lastPrice: number;
    lastDate: string;
    lastSupplierId: number;
    lastSupplierName: string;
    firstPrice: number;
    avgPrice: number;
    minPrice: number;
    maxPrice: number;
    varVsAvgPct: number | null;
    inflationPct: number | null;
    volatilityPct: number | null;
    cheapestSupplier: SupplierRef;
    bestAlternative: SupplierRef | null;
    potentialSavings: number | null;
    alerts: { strongIncrease: boolean; pricierThanAlternative: boolean };
}

export interface PriceIntelKpis {
    totalSpend: number;
    previousSpend: number | null;
    spendChangePct: number | null;
    paretoProducts: number;
    productsCount: number;
    weightedInflationPct: number | null;
    productsWithTrend: number;
    potentialSavings: number;
    savingsPctOfSpend: number | null;
    productsWithSavings: number;
    productsAboveThreshold: number;
    threshold: number;
}

export interface PriceIntelSummary {
    period: { dateFrom: string | null; dateTo: string | null };
    kpis: PriceIntelKpis;
    products: ProductPriceIntel[];
}

export interface PriceIntelQuery {
    dateFrom?: string;
    dateTo?: string;
    threshold?: number;
}

/** Compra recibida (lo recibido en OC parciales), en unidad base. */
export interface PriceHistoryRow {
    itemId: number;
    productName: string;
    productSku?: string | null;
    unitCost: number;
    unit: string;
    quantity: number;
    subtotal: number;
    date: string;
    purchaseOrderId: number;
    branchName?: string | null;
    /** Variación vs la compra anterior del mismo producto y proveedor. */
    variationPct: number | null;
}

const base = (supplierId?: number) => (supplierId ? `/suppliers/${supplierId}/price-history` : '/suppliers/price-intel');

/** Indicadores calculados en el servidor (no trae el historial completo). */
export async function fetchPriceIntelSummary(supplierId: number | undefined, query: PriceIntelQuery): Promise<PriceIntelSummary> {
    const res = await api.get(`${base(supplierId)}/summary`, { params: query, skipOfflineCache: true });
    return res.data.data as PriceIntelSummary;
}

/** Detalle con el mismo scope de sucursal y filtros que el resumen. */
export async function fetchPriceHistoryRows(supplierId: number, query: PriceIntelQuery): Promise<PriceHistoryRow[]> {
    const res = await api.get(`/suppliers/${supplierId}/price-history/rows`, {
        params: { dateFrom: query.dateFrom, dateTo: query.dateTo },
        skipOfflineCache: true,
    });
    return (res.data.data ?? []) as PriceHistoryRow[];
}

const filenameFrom = (disposition: unknown, fallback: string) => {
    const match = typeof disposition === 'string' ? /filename="?([^";]+)"?/i.exec(disposition) : null;
    return match?.[1] ?? fallback;
};

/** Descarga el Excel (hoja de detalle + resumen por producto). */
export async function downloadPriceHistoryExcel(supplierId: number | undefined, query: PriceIntelQuery): Promise<void> {
    const res = await api.get(`${base(supplierId)}/export`, {
        params: query,
        responseType: 'blob',
        skipOfflineCache: true,
    });
    const blob = res.data instanceof Blob
        ? res.data
        : new Blob([res.data], { type: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet' });
    const url = window.URL.createObjectURL(blob);
    const link = document.createElement('a');
    link.href = url;
    link.download = filenameFrom(res.headers?.['content-disposition'], 'Historial_precios.xlsx');
    document.body.appendChild(link);
    link.click();
    link.remove();
    window.URL.revokeObjectURL(url);
}
