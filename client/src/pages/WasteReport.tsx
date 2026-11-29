import React, { useState, useEffect, useCallback, useMemo, useRef } from 'react';
import { usePagedQuery } from '../hooks/usePagedQuery';
import { fetchWasteReportPage, type WasteDetailRow } from '../services/productionPaged';
import ProductAsyncSelect from '../components/ProductAsyncSelect';
import { notifyError } from '../services/notify';
import api, { branchesAPI, categoriesAPI, unitsAPI } from '../services/api';
import { useAuth } from '../hooks/useAuth';
import { useCurrency } from '../hooks/useCurrency';
import { getUserRoleNames } from '../utils/authz';
import { FileSpreadsheet, Plus, Save } from 'lucide-react';
import { useAppToast } from '../context/ToastContext';
import { formatLocalDateInput } from '../utils/dateInput';
import { newIdempotencyKey } from '../utils/idempotency';
import { getApiErrorMessage } from '../utils/apiError';
import {
    AppSelect, Badge, Button, DataTable, DateInput, EmptyState, Field, FormGrid, FullScreenModal, Input, PageContent, PageHeader,
    StatCard, TableToolbar, Textarea, formatNumber, formatPercent, type Column, type Tone,
} from '@/ui';
import { ParetoBars, TrendChart } from '@/ui/charts';
import { toPareto } from './dashboardCharts';
import s from './Production.module.css';

/** Fila de detalle (el servidor agrega categoría e id de producto al contrato base). */
type WasteRow = WasteDetailRow & { category?: string | null; productId?: number };

interface WasteSummary { totalEntries: number; reversedEntries?: number; totalCost: number }
interface ReasonTotal { reason: string; count: number; cost: number }
interface ProductTotal { productId: number; product: string; category: string | null; unit: string; count: number; quantity: number; cost: number }
interface UserTotal { userId: number; user: string; count: number; cost: number }
export interface WasteAnalytics {
    outboundCost: number;
    wastePct: number | null;
    previous: { totalCost: number; outboundCost: number; wastePct: number | null } | null;
    changePct: number | null;
    topReason: (ReasonTotal & { sharePct: number | null }) | null;
    reasons: ReasonTotal[];
    trend: Array<{ date: string; cost: number; entries: number }>;
}

interface Warehouse { id: number; name: string; branchId?: number | null }
interface Named { id: number; name: string }
interface AllowedUnit { unitId: number; abbreviation: string; name: string; isBase: boolean; isDefault: boolean }

const PAGE_SIZE = 20;
const EMPTY_FORM = { warehouseId: '', productId: '', quantity: '', unit: '', reason: '', notes: '' };

function wasteProductLabel(p: { name: string; unit: string; baseUnit?: { abbreviation?: string } | null }): string {
    return `${p.name} (${p.baseUnit?.abbreviation || p.unit})`;
}

const fmtDay = (d: string) => {
    const parts = d.split('-');
    return parts.length === 3 ? `${parts[2]}/${parts[1]}` : d;
};

/** Merma sobre consumo de insumos comprados: hasta 2 % sana, hasta 4 % vigilar, más es alerta. */
export const wastePctTone = (pct: number | null | undefined): Tone => (pct == null ? 'neutral' : pct <= 2 ? 'success' : pct <= 4 ? 'warning' : 'danger');

/** Texto de comparación contra el período anterior. */
export function changeText(changePct: number | null | undefined, previousCost: number | null | undefined, fmt: (n: number) => string): string {
    if (previousCost == null) return 'Sin período anterior comparable.';
    if (changePct == null) return previousCost === 0 ? 'Sin merma en el período anterior.' : 'Sin comparación disponible.';
    if (Math.abs(changePct) < 0.05) return `Igual que el período anterior (${fmt(previousCost)}).`;
    return `${changePct > 0 ? '+' : '-'}${formatPercent(Math.abs(changePct))} frente al período anterior (${fmt(previousCost)}).`;
}

async function downloadBlob(url: string, params: Record<string, unknown>, fallbackName: string) {
    const response = await api.get(url, { params, responseType: 'blob' });
    const blob = new Blob([response.data]);
    const disposition = String(response.headers?.['content-disposition'] ?? '');
    const match = disposition.match(/filename="?([^";]+)"?/);
    const link = document.createElement('a');
    link.href = window.URL.createObjectURL(blob);
    link.setAttribute('download', match?.[1] || fallbackName);
    document.body.appendChild(link);
    link.click();
    setTimeout(() => { link.remove(); window.URL.revokeObjectURL(link.href); }, 150);
}

const WasteReport: React.FC = () => {
    const { error: showError, success } = useAppToast();
    const { user } = useAuth();
    const { formatMoney, symbol } = useCurrency();
    const roles = getUserRoleNames(user);
    const isAdmin = roles.includes('SUPERADMIN') || roles.includes('ADMIN');

    const [warehouses, setWarehouses] = useState<Warehouse[]>([]);
    const [branches, setBranches] = useState<Named[]>([]);
    const [categories, setCategories] = useState<Named[]>([]);
    const [wasteReasons, setWasteReasons] = useState<string[]>([]);
    const [saving, setSaving] = useState(false);
    const [exporting, setExporting] = useState(false);
    const [recordOpen, setRecordOpen] = useState(false);
    const wasteAttemptRef = useRef<{ fingerprint: string; key: string } | null>(null);
    const [productUnits, setProductUnits] = useState<AllowedUnit[]>([]);
    const [formData, setFormData] = useState(EMPTY_FORM);

    const [filters, setFilters] = useState({
        startDate: formatLocalDateInput(new Date(Date.now() - 30 * 24 * 60 * 60 * 1000)),
        endDate: formatLocalDateInput(),
        branchId: '',
        warehouseId: '',
        categoryId: '',
        reason: '',
        productId: '',
    });
    const setFilter = (patch: Partial<typeof filters>) => setFilters((f) => ({ ...f, ...patch }));

    const loadInitialData = useCallback(async () => {
        try {
            const [warehousesRes, reasonsRes, categoriesRes] = await Promise.all([
                api.get('/warehouses'),
                api.get('/advanced/waste/reasons'),
                categoriesAPI.getAll().catch(() => ({ data: { data: [] } })),
            ]);
            setWarehouses(warehousesRes.data.data || []);
            setWasteReasons(reasonsRes.data.data || []);
            setCategories(((categoriesRes.data?.data ?? categoriesRes.data ?? []) as Named[]).map((c) => ({ id: c.id, name: c.name })));
        } catch (error) {
            notifyError(error, 'No se pudieron cargar bodegas o motivos de merma');
        }
        if (isAdmin) {
            branchesAPI.getAll()
                .then((res) => setBranches(((res.data?.data ?? res.data ?? []) as Named[]).map((b) => ({ id: b.id, name: b.name }))))
                .catch(() => setBranches([]));
        }
    }, [isAdmin]);

    useEffect(() => { void loadInitialData(); }, [loadInitialData]);

    // Detalle paginado en servidor. Resumen, desgloses y analítica cubren TODO el período filtrado.
    const report = usePagedQuery<WasteRow>(fetchWasteReportPage, { filters, defaultPageSize: PAGE_SIZE });
    const summary = report.extra?.summary as WasteSummary | undefined;
    const analytics = report.extra?.analytics as WasteAnalytics | undefined;
    const byProduct = (report.extra?.byProduct as ProductTotal[] | undefined) ?? [];
    const byUser = (report.extra?.byUser as UserTotal[] | undefined) ?? [];
    const reasons = analytics?.reasons ?? [];

    const visibleWarehouses = useMemo(
        () => (filters.branchId ? warehouses.filter((w) => w.branchId == null || String(w.branchId) === filters.branchId) : warehouses),
        [warehouses, filters.branchId],
    );

    const handleRecordWaste = async (e?: React.FormEvent) => {
        e?.preventDefault();
        if (!formData.warehouseId || !formData.productId || !formData.quantity || !formData.reason) {
            showError('Completa bodega, producto, cantidad y motivo.');
            return;
        }
        setSaving(true);
        const payload = {
            warehouseId: parseInt(formData.warehouseId),
            productId: parseInt(formData.productId),
            quantity: parseFloat(formData.quantity),
            reason: formData.reason,
            notes: formData.notes,
            ...(formData.unit ? { unit: formData.unit } : {})
        };
        const fingerprint = JSON.stringify(payload);
        if (wasteAttemptRef.current?.fingerprint !== fingerprint) {
            wasteAttemptRef.current = { fingerprint, key: newIdempotencyKey() };
        }
        try {
            await api.post('/advanced/waste', payload, { headers: { 'X-Idempotency-Key': wasteAttemptRef.current.key } });
            success('Merma registrada exitosamente');
            wasteAttemptRef.current = null;
            setFormData(EMPTY_FORM);
            setRecordOpen(false);
            report.reload();
        } catch (error: unknown) {
            showError('Error al registrar merma: ' + getApiErrorMessage(error));
        } finally {
            setSaving(false);
        }
    };

    const handleExport = async () => {
        setExporting(true);
        try {
            const params = Object.fromEntries(Object.entries(filters).filter(([, v]) => v !== ''));
            await downloadBlob('/advanced/waste/report/export', params, 'mermas.xlsx');
        } catch (error) {
            notifyError(error, 'No se pudo exportar el reporte de mermas');
        } finally {
            setExporting(false);
        }
    };

    // Unidades permitidas del producto para registrar en cualquiera (por defecto la base).
    useEffect(() => {
        if (!formData.productId) {
            // Sin producto: limpiar solo si hace falta (evita renders en cascada).
            setProductUnits((u) => (u.length ? [] : u));
            setFormData((fd) => (fd.unit === '' ? fd : { ...fd, unit: '' }));
            return;
        }
        let cancelled = false;
        void (async () => {
            try {
                const res = await unitsAPI.getProductUnits(parseInt(formData.productId));
                if (cancelled) return;
                const units: AllowedUnit[] = res.data.data || [];
                setProductUnits(units);
                const base = units.find((u) => u.isBase) ?? units[0];
                setFormData((fd) => ({ ...fd, unit: base ? base.abbreviation : '' }));
            } catch (error: unknown) {
                if (!cancelled) {
                    setProductUnits([]);
                    setFormData((fd) => ({ ...fd, unit: '' }));
                    showError('No se pudieron cargar las unidades del producto: ' + getApiErrorMessage(error));
                }
            }
        })();
        return () => { cancelled = true; };
    }, [formData.productId, showError]);

    const detailColumns: Column<WasteRow>[] = [
        { key: 'date', header: 'Fecha', type: 'date' },
        {
            key: 'product',
            header: 'Producto',
            render: (r) => (
                <span className={s.cellStack}>
                    <span className={s.cellTitle}>{r.product}</span>
                    {r.category ? <span className={s.cellSub}>{r.category}</span> : null}
                </span>
            ),
        },
        { key: 'quantity', header: 'Cantidad', type: 'qty', render: (r) => `${formatNumber(r.quantity)} ${r.unit}` },
        { key: 'cost', header: `Costo (${symbol})`, type: 'money', total: true, accessor: (r) => r.cost },
        {
            key: 'reason',
            header: 'Motivo',
            render: (r) => (r.entryType === 'REVERSAL' ? <><Badge tone="neutral">Reverso</Badge> {r.reason}</> : r.reason),
        },
        { key: 'warehouse', header: 'Bodega', hideBelow: 'lg' },
        { key: 'user', header: 'Responsable', hideBelow: 'md' },
    ];

    const userColumns: Column<UserTotal>[] = [
        { key: 'user', header: 'Responsable', render: (u) => <span className={s.cellTitle}>{u.user}</span> },
        { key: 'count', header: 'Registros', type: 'number', decimals: 0 },
        { key: 'cost', header: `Costo (${symbol})`, type: 'money' },
        {
            key: 'share',
            header: 'Participación',
            type: 'percent',
            render: (u) => (summary && summary.totalCost > 0 ? formatPercent((u.cost / summary.totalCost) * 100) : '-'),
        },
    ];

    const totalCost = summary?.totalCost ?? 0;
    const hasData = (summary?.totalEntries ?? 0) > 0;
    const top = analytics?.topReason ?? null;

    return (
        <PageContent>
            <PageHeader
                title="Mermas y desperdicio"
                description="Cuánto se pierde, por qué, en qué productos y quién lo registra."
                actions={(
                    <>
                        <Button icon={FileSpreadsheet} onClick={() => void handleExport()} loading={exporting}>Exportar Excel</Button>
                        <Button variant="primary" icon={Plus} onClick={() => setRecordOpen(true)}>Registrar merma</Button>
                    </>
                )}
            />

            <TableToolbar>
                <DateInput aria-label="Desde" title="Desde" value={filters.startDate} max={filters.endDate} onChange={(e) => setFilter({ startDate: e.target.value })} />
                <DateInput aria-label="Hasta" title="Hasta" value={filters.endDate} min={filters.startDate} onChange={(e) => setFilter({ endDate: e.target.value })} />
                {isAdmin && branches.length > 0 && (
                    <AppSelect
                        aria-label="Sucursal"
                        options={branches.map((b) => ({ value: String(b.id), label: b.name }))}
                        value={filters.branchId || null}
                        onChange={(v) => setFilter({ branchId: v || '', warehouseId: '' })}
                        placeholder="Todas las sucursales"
                        isClearable
                    />
                )}
                <AppSelect
                    aria-label="Bodega"
                    options={visibleWarehouses.map((w) => ({ value: String(w.id), label: w.name }))}
                    value={filters.warehouseId || null}
                    onChange={(v) => setFilter({ warehouseId: v || '' })}
                    placeholder="Todas las bodegas"
                    isClearable
                />
                <AppSelect
                    aria-label="Categoría"
                    options={categories.map((c) => ({ value: String(c.id), label: c.name }))}
                    value={filters.categoryId || null}
                    onChange={(v) => setFilter({ categoryId: v || '' })}
                    placeholder="Todas las categorías"
                    isClearable
                />
                <AppSelect
                    aria-label="Motivo"
                    options={wasteReasons.map((r) => ({ value: r, label: r }))}
                    value={filters.reason || null}
                    onChange={(v) => setFilter({ reason: v || '' })}
                    placeholder="Todos los motivos"
                    isClearable
                />
                <ProductAsyncSelect
                    aria-label="Producto"
                    active={null}
                    value={filters.productId ? Number(filters.productId) : null}
                    onChange={(id) => setFilter({ productId: id ? String(id) : '' })}
                    placeholder="Todos los productos"
                    isClearable
                />
            </TableToolbar>

            {summary && (
                <div className={s.stats}>
                    <StatCard
                        label="Costo de merma"
                        value={formatMoney(totalCost)}
                        context={`${formatNumber(summary.totalEntries, 0)} registros${summary.reversedEntries ? `, ${formatNumber(summary.reversedEntries, 0)} reversados` : ''}. ${changeText(analytics?.changePct, analytics?.previous?.totalCost, formatMoney)}`}
                        tone={analytics?.changePct == null ? 'neutral' : analytics.changePct > 0 ? 'danger' : 'success'}
                    />
                    <StatCard
                        label="Merma sobre consumo"
                        value={analytics?.wastePct != null ? formatPercent(analytics.wastePct) : 'N/D'}
                        context={analytics?.wastePct != null
                            ? `Sobre ${formatMoney(analytics.outboundCost)} de consumo de insumos comprados (ventas y producción; sin la merma, intermedios ni traslados; por sucursal, solo sus bodegas).${analytics.previous?.wastePct != null ? ` Período anterior: ${formatPercent(analytics.previous.wastePct)}.` : ''} Referencia: hasta 2 %.`
                            : 'Sin salidas de inventario valorizadas en el período.'}
                        tone={wastePctTone(analytics?.wastePct)}
                    />
                    <StatCard
                        label="Motivo principal"
                        value={top ? (top.sharePct != null ? formatPercent(top.sharePct) : formatMoney(top.cost)) : 'N/D'}
                        context={top
                            ? `«${top.reason}»: ${formatMoney(top.cost)} en ${formatNumber(top.count, 0)} registros${top.sharePct != null ? ' (porcentaje del costo total de merma)' : ''}.`
                            : 'Sin mermas en el período.'}
                        tone={top && (top.sharePct ?? 0) >= 50 ? 'warning' : 'neutral'}
                        action={top && !filters.reason ? { label: 'Filtrar por este motivo', onClick: () => setFilter({ reason: top.reason }) } : undefined}
                    />
                </div>
            )}

            {hasData && analytics && (
                <>
                    <div className={s.chartGrid}>
                        <section className={`${s.panel} ${s.panelWide}`} aria-label="Tendencia diaria de merma">
                            <header className={s.panelHead}><h3>Tendencia diaria</h3><span>Costo de merma por día</span></header>
                            {analytics.trend.length === 0 ? (
                                <EmptyState title="Sin mermas en el período" />
                            ) : (
                                <TrendChart
                                    buckets={analytics.trend.map((d) => fmtDay(d.date))}
                                    current={analytics.trend.map((d) => d.cost)}
                                    previousLabel="Sin comparación"
                                    format={(v) => formatMoney(v)}
                                    ariaLabel="Costo de merma por día"
                                />
                            )}
                        </section>
                        <section className={s.panel} aria-label="Merma por motivo">
                            <header className={s.panelHead}><h3>Por motivo</h3><span>Costo y % acumulado</span></header>
                            <ParetoBars
                                ariaLabel="Costo de merma por motivo"
                                items={toPareto(reasons.map((r) => ({ name: r.reason, value: r.cost })), 8)}
                                format={(v) => formatMoney(v)}
                            />
                        </section>
                    </div>

                    <div className={s.chartGrid}>
                        <section className={s.panel} aria-label="Merma por producto">
                            <header className={s.panelHead}><h3>Por producto (Pareto)</h3><span>Los productos que concentran la pérdida</span></header>
                            <ParetoBars
                                ariaLabel="Costo de merma por producto"
                                items={toPareto(byProduct.map((p) => ({ name: p.product, value: p.cost })), 10)}
                                format={(v) => formatMoney(v)}
                            />
                        </section>
                        <section className={s.panel} aria-label="Merma por responsable">
                            <header className={s.panelHead}><h3>Por responsable</h3><span>Usuario que registró la merma</span></header>
                            <DataTable<UserTotal>
                                ariaLabel="Merma por responsable"
                                minWidth="0"
                                columns={userColumns}
                                rows={byUser}
                                rowKey={(u) => u.userId}
                                variant="flat"
                                hidePaginationIfSinglePage
                                empty="Sin datos"
                            />
                        </section>
                    </div>
                </>
            )}

            <DataTable<WasteRow>
                {...report.tableProps}
                ariaLabel="Detalle de mermas"
                rowKey={(entry) => entry.id}
                pageSizeOptions={[10, 20, 50, 100]}
                columns={detailColumns}
                footerLabel="Total de la página"
                empty={(
                    <EmptyState
                        title="Sin registros de merma para los filtros seleccionados"
                        action={<Button variant="primary" icon={Plus} onClick={() => setRecordOpen(true)}>Registrar merma</Button>}
                    />
                )}
            />

            <FullScreenModal
                isOpen={recordOpen}
                onClose={() => setRecordOpen(false)}
                title="Registrar merma"
                subtitle="Descuenta la pérdida del inventario al costo vigente de la bodega."
                dirty={Boolean(formData.productId || formData.quantity || formData.notes)}
                footer={({ requestClose }) => (
                    <>
                        <Button onClick={requestClose}>Cancelar</Button>
                        <Button variant="primary" icon={Save} loading={saving} onClick={() => void handleRecordWaste()}>Registrar merma</Button>
                    </>
                )}
            >
                <form onSubmit={handleRecordWaste} className={s.form}>
                    <FormGrid>
                        <Field label="Bodega" htmlFor="waste-warehouse" required>
                            <AppSelect
                                inputId="waste-warehouse"
                                options={warehouses.map((w) => ({ value: w.id.toString(), label: w.name }))}
                                value={formData.warehouseId || null}
                                onChange={(v) => v && setFormData({ ...formData, warehouseId: v, ...(v !== formData.warehouseId ? { productId: '' } : {}) })}
                                placeholder="Seleccionar bodega"
                            />
                        </Field>
                        <Field label="Producto" htmlFor="waste-product" required>
                            <ProductAsyncSelect
                                inputId="waste-product"
                                warehouseId={formData.warehouseId ? Number(formData.warehouseId) : null}
                                value={formData.productId ? Number(formData.productId) : null}
                                formatLabel={wasteProductLabel}
                                onChange={(id) => id && setFormData({ ...formData, productId: String(id) })}
                                placeholder={formData.warehouseId ? 'Seleccionar producto' : 'Seleccione primero la bodega'}
                                isDisabled={!formData.warehouseId}
                            />
                        </Field>
                        <Field label="Cantidad" htmlFor="waste-quantity" required>
                            <Input
                                id="waste-quantity"
                                type="number"
                                step="0.001"
                                className="ui-input--number"
                                value={formData.quantity}
                                onChange={(e) => setFormData({ ...formData, quantity: e.target.value })}
                                required
                                min="0.001"
                                placeholder="0.000"
                            />
                        </Field>
                        <Field label="Unidad" htmlFor="waste-unit">
                            <AppSelect
                                inputId="waste-unit"
                                options={productUnits.map((u) => ({ value: u.abbreviation, label: u.isBase ? `${u.abbreviation} (base)` : u.abbreviation }))}
                                value={formData.unit || null}
                                onChange={(v) => v && setFormData({ ...formData, unit: v })}
                                placeholder={formData.productId ? 'Unidad base' : 'Seleccione producto'}
                                isDisabled={!formData.productId || productUnits.length === 0}
                            />
                        </Field>
                        <Field label="Motivo" htmlFor="waste-reason" required>
                            <AppSelect
                                inputId="waste-reason"
                                options={wasteReasons.map((reason) => ({ value: reason, label: reason }))}
                                value={formData.reason || null}
                                onChange={(v) => v && setFormData({ ...formData, reason: v })}
                                placeholder="Seleccionar motivo"
                            />
                        </Field>
                    </FormGrid>
                    <Field label="Notas" htmlFor="waste-notes">
                        <Textarea
                            id="waste-notes"
                            value={formData.notes}
                            onChange={(e) => setFormData({ ...formData, notes: e.target.value })}
                            rows={3}
                            placeholder="Detalles adicionales..."
                        />
                    </Field>
                </form>
            </FullScreenModal>
        </PageContent>
    );
};

export default WasteReport;
