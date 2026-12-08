/**
 * Listados de producción con paginación en servidor (opt-in con page/limit).
 * Usa las funciones de api.ts (que ya reenvían params) y normaliza la respuesta para usePagedQuery.
 */
import api, { productionOrdersAPI, productionRecipesAPI } from './api';
import { normalizePaged, type PagedParams, type PagedResult } from '../hooks/usePagedQuery';
import type { ProductionOrder, ProductionOrderStatus, ProductionRecipe, RecipeCost } from '../types';

/** `counts` de GET /production-orders paginado: total por estado con los demás filtros aplicados. */
export type ProductionOrderCounts = Partial<Record<'all' | ProductionOrderStatus, number>>;

/** `counts` de GET /production-recipes paginado. */
export type ProductionRecipeCounts = Partial<Record<'all' | ProductionRecipe['status'], number>>;

/** Versión anterior de la receta con su costo (paginado y detalle). */
export interface ProductionRecipePreviousVersion {
    id: number;
    version: number;
    status: ProductionRecipe['status'];
    cost: RecipeCost | null;
    costError: string | null;
}

/** Receta vigente (no inactiva) que usa el producto de la receta como componente. */
export interface ProductionRecipeUsedIn {
    id: number;
    productId: number;
    name: string;
    version: number;
    status: ProductionRecipe['status'];
    product?: ProductionRecipe['product'];
}

/** Fila del listado paginado / detalle: la receta más los campos aditivos del servidor. */
export type ProductionRecipeRow = ProductionRecipe & {
    previousVersion?: ProductionRecipePreviousVersion | null;
    usedIn?: ProductionRecipeUsedIn[];
};

export interface RecipeCostAlerts {
    rising: number;
    nocost: number;
}

export function fetchProductionOrdersPage(params: PagedParams): Promise<PagedResult<ProductionOrder>> {
    return productionOrdersAPI.getAll(params).then((res) => normalizePaged<ProductionOrder>(res.data));
}

export function fetchProductionRecipesPage(params: PagedParams): Promise<PagedResult<ProductionRecipeRow>> {
    return productionRecipesAPI.getAll(params).then((res) => normalizePaged<ProductionRecipeRow>(res.data));
}

/** Conteo de recetas con costo al alza / sin costo calculable (todo el catálogo). */
export function fetchRecipeCostAlerts(): Promise<RecipeCostAlerts> {
    return api.get('/production-recipes/alerts').then((res) => {
        const d = (res.data?.data ?? {}) as Partial<RecipeCostAlerts>;
        return { rising: Number(d.rising) || 0, nocost: Number(d.nocost) || 0 };
    });
}

export interface WasteDetailRow {
    id: number;
    date: string;
    product: string;
    quantity: number;
    unit: string;
    cost: number;
    reason: string;
    warehouse: string;
    user: string;
    entryType?: 'WASTE' | 'REVERSAL';
}

/** GET /advanced/waste/report paginado: data = detalle de la página; summary/byReason (rango completo) en extra. */
export function fetchWasteReportPage(params: PagedParams): Promise<PagedResult<WasteDetailRow>> {
    return api.get('/advanced/waste/report', { params }).then((res) => normalizePaged<WasteDetailRow>(res.data));
}
