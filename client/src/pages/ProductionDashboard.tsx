import { useState, useEffect, useCallback, useMemo } from 'react';
import { useNavigate } from 'react-router-dom';
import { productionReportsAPI, branchesAPI } from '../services/api';
import { useAuth } from '../hooks/useAuth';
import { useCurrency } from '../hooks/useCurrency';
import { getUserRoleNames } from '../utils/authz';
import { formatLocalDateInput } from '../utils/dateInput';
import {
    AppSelect, Badge, Button, DataTable, DateInput, EmptyState, LoadErrorState, PageContent, PageHeader, SegmentedControl, Skeleton,
    StatCard, TableToolbar, formatNumber, formatPercent,
    type Column, type Opt, type Tone,
} from '@/ui';
import type { Branch } from '../types';
import { Package, RefreshCw } from 'lucide-react';
import { ParetoBars, TrendChart } from '@/ui/charts';
import { toPareto } from './dashboardCharts';
import s from './Production.module.css';
import { getApiErrorMessage } from '../utils/apiError';

/**
 * Panel de producción. Responde tres preguntas:
 * 1) ¿Producimos lo planificado? → cumplimiento del plan y órdenes atrasadas.
 * 2) ¿A qué costo frente al estándar? → variación de costo (total, por día y por receta).
 * 3) ¿Dónde se pierde? → rendimiento real vs teórico, sobreconsumo de insumos y órdenes con desviación.
 */
interface Kpis {
    total: number; finished: number; cancelled: number;
    totalEstimatedCost: number; totalRealCost: number; costVariance: number; costVariancePct: number;
    realizedOrders: number;
    scheduledOrders?: number; scheduledFinished?: number; plannedValue?: number; producedValue?: number;
    planCompliancePct?: number | null; yieldPct?: number | null; avgYieldPct: number; yieldLossValue?: number; overrunCost?: number;
    overdueOrders?: number; inProgressOpen?: number; staleDrafts?: number;
}
interface PreviousKpis {
    costVariance: number; avgYieldPct: number;
    costVariancePct?: number | null; yieldPct?: number | null; planCompliancePct?: number | null; yieldLossValue?: number;
}
interface DaySeries { date: string; orders: number; realCost: number; estimatedCost: number }
export interface RecipeRow {
    productId: number; name: string; unit: string; orders: number; produced: number; planned: number; producedValue: number;
    realCost: number; estimatedCost: number; costVariance: number; costVariancePct: number | null; yieldPct: number | null; yieldLossValue: number;
}
interface ComponentDeviation {
    componentProductId: number; name: string; unit: string; required: number; consumed: number;
    varianceQty: number; varianceCost: number; variancePct: number | null; orders: number;
}
interface BranchRow { branchId: number; name: string; orders: number; realCost: number; costVariancePct?: number | null; yieldPct?: number | null }
export interface AttentionRow {
    id: number; code: string; productName: string; status: string; date: string; finishedAt: string | null;
    issue: 'OVERDUE' | 'IN_PROGRESS' | 'YIELD' | 'COST'; daysLate: number; yieldPct: number | null; costVariancePct: number | null; impact: number;
}
interface DashboardData {
    kpis: Kpis;
    previous: PreviousKpis | null;
    timeSeries: DaySeries[];
    branchComparison: BranchRow[];
    recipes?: RecipeRow[];
    componentDeviations?: ComponentDeviation[];
    attentionOrders?: AttentionRow[];
}

const ISSUE_META: Record<AttentionRow['issue'], { label: string; tone: Tone }> = {
    OVERDUE: { label: 'Atrasada', tone: 'danger' },
    IN_PROGRESS: { label: 'En proceso', tone: 'primary' },
    YIELD: { label: 'Bajo rendimiento', tone: 'warning' },
    COST: { label: 'Sobrecosto', tone: 'warning' },
};

const fmtDay = (d: string) => {
    const parts = d.split('-');
    return parts.length === 3 ? `${parts[2]}/${parts[1]}` : d;
};
const fmtDate = (d: string | null) => (d ? new Date(d).toLocaleDateString('es-NI') : '-');

/** Rendimiento: >= 98 % bien, >= 95 % vigilar, debajo es pérdida relevante. */
export const yieldTone = (pct: number | null | undefined): Tone => (pct == null ? 'neutral' : pct >= 98 ? 'success' : pct >= 95 ? 'warning' : 'danger');
/** Variación de costo: hasta 2 % tolerable, hasta 5 % vigilar. */
export const varianceTone = (pct: number | null | undefined): Tone => (pct == null ? 'neutral' : pct <= 2 ? 'success' : pct <= 5 ? 'warning' : 'danger');
const complianceTone = (pct: number | null | undefined): Tone => (pct == null ? 'neutral' : pct >= 95 ? 'success' : pct >= 80 ? 'warning' : 'danger');

const todayStr = () => formatLocalDateInput();
const monthStartStr = () => {
    const d = new Date();
    return formatLocalDateInput(new Date(d.getFullYear(), d.getMonth(), 1));
};

/** Diferencia en puntos porcentuales frente al período anterior; null si no hay base. */
export function pointsDelta(current: number | null | undefined, previous: number | null | undefined): string | null {
    if (current == null || previous == null) return null;
    const diff = current - previous;
    if (Math.abs(diff) < 0.05) return 'igual que el período anterior';
    return `${diff > 0 ? '+' : '-'}${formatNumber(Math.abs(diff), 1)} pp frente al período anterior`;
}

const signedPct = (pct: number | null | undefined) => (pct == null ? 'N/D' : `${pct > 0 ? '+' : ''}${formatPercent(pct)}`);

export default function ProductionDashboard() {
    const navigate = useNavigate();
    const { user } = useAuth();
    const { formatMoney, symbol } = useCurrency();
    const roles = getUserRoleNames(user);
    const isAdmin = roles.includes('SUPERADMIN') || roles.includes('ADMIN');

    const [dateFrom, setDateFrom] = useState(monthStartStr());
    const [dateTo, setDateTo] = useState(todayStr());
    const [branches, setBranches] = useState<Branch[]>([]);
    const [branchId, setBranchId] = useState<string>('all');
    const [data, setData] = useState<DashboardData | null>(null);
    const [loading, setLoading] = useState(true);
    const [error, setError] = useState<string | null>(null);
    const [branchWarning, setBranchWarning] = useState<string | null>(null);
    const [recipeSort, setRecipeSort] = useState<'deviation' | 'volume'>('deviation');

    useEffect(() => {
        if (!isAdmin) return;
        branchesAPI.getAll()
            .then((res) => {
                setBranches((res.data?.data ?? res.data ?? []) as Branch[]);
                setBranchWarning(null);
            })
            .catch(() => {
                setBranches([]);
                setBranchWarning('No se pudieron cargar las sucursales. El filtro de sucursal puede estar incompleto.');
            });
    }, [isAdmin]);

    const load = useCallback(async () => {
        setLoading(true);
        setError(null);
        try {
            const params: Record<string, unknown> = { dateFrom, dateTo };
            if (isAdmin && branchId !== 'all') params.branchId = branchId;
            const res = await productionReportsAPI.getDashboard(params);
            setData(res.data.data as DashboardData);
        } catch (err) {
            setError(getApiErrorMessage(err));
        } finally {
            setLoading(false);
        }
    }, [dateFrom, dateTo, branchId, isAdmin]);

    useEffect(() => { void load(); }, [load]);

    const branchOptions: Opt<string>[] = [{ value: 'all', label: 'Todas las sucursales' }, ...branches.map(b => ({ value: String(b.id), label: b.name }))];

    const kpis = data?.kpis;
    const prev = data?.previous ?? null;

    const recipes = useMemo(() => {
        const rows = [...(data?.recipes ?? [])];
        if (recipeSort === 'deviation') {
            // Mayor sobrecosto + pérdida de rendimiento primero: es lo que hay que corregir.
            rows.sort((a, b) => (Math.max(0, b.costVariance) + b.yieldLossValue) - (Math.max(0, a.costVariance) + a.yieldLossValue));
        }
        return rows;
    }, [data?.recipes, recipeSort]);

    const overConsumed = useMemo(
        () => (data?.componentDeviations ?? []).filter((c) => c.varianceCost > 0),
        [data?.componentDeviations],
    );

    const recipeColumns: Column<RecipeRow>[] = [
        { key: 'name', header: 'Receta', render: (r) => <span className={s.cellTitle}>{r.name}</span> },
        { key: 'orders', header: 'Órdenes', type: 'number', decimals: 0, hideBelow: 'md' },
        { key: 'produced', header: 'Producido', type: 'qty', render: (r) => `${formatNumber(r.produced)} ${r.unit}` },
        { key: 'estimatedCost', header: `Costo estándar (${symbol})`, type: 'money', hideBelow: 'lg' },
        { key: 'realCost', header: `Costo real (${symbol})`, type: 'money' },
        {
            key: 'costVariancePct',
            header: 'Variación',
            type: 'percent',
            render: (r) => (r.costVariancePct == null
                ? <span className={s.nd}>N/D</span>
                : <Badge tone={varianceTone(r.costVariancePct)}>{signedPct(r.costVariancePct)}</Badge>),
        },
        {
            key: 'yieldPct',
            header: 'Rendimiento',
            type: 'percent',
            render: (r) => (r.yieldPct == null ? <span className={s.nd}>N/D</span> : <Badge tone={yieldTone(r.yieldPct)}>{formatPercent(r.yieldPct)}</Badge>),
        },
        {
            key: 'yieldLossValue',
            header: `Pérdida (${symbol})`,
            headerTitle: 'Producción faltante frente a lo planificado, valorada a costo estándar',
            type: 'money',
            hideBelow: 'md',
            render: (r) => (r.yieldLossValue > 0 ? <span className={s.bad}>{formatNumber(r.yieldLossValue)}</span> : formatNumber(0)),
        },
    ];

    const branchColumns: Column<BranchRow>[] = [
        { key: 'name', header: 'Sucursal', render: (b) => <span className={s.cellTitle}>{b.name}</span> },
        { key: 'realCost', header: `Costo real (${symbol})`, type: 'money' },
        {
            key: 'costVariancePct', header: 'Variación', type: 'percent',
            render: (b) => (b.costVariancePct == null ? <span className={s.nd}>N/D</span> : <Badge tone={varianceTone(b.costVariancePct)}>{signedPct(b.costVariancePct)}</Badge>),
        },
        {
            key: 'yieldPct', header: 'Rendimiento', type: 'percent',
            render: (b) => (b.yieldPct == null ? <span className={s.nd}>N/D</span> : <Badge tone={yieldTone(b.yieldPct)}>{formatPercent(b.yieldPct)}</Badge>),
        },
    ];

    const attentionColumns: Column<AttentionRow>[] = [
        { key: 'code', header: 'Orden', render: (o) => <span className={s.cellTitle}>{o.code}</span> },
        { key: 'productName', header: 'Producto' },
        { key: 'issue', header: 'Motivo', type: 'status', render: (o) => <Badge tone={ISSUE_META[o.issue].tone}>{ISSUE_META[o.issue].label}</Badge> },
        {
            key: 'detail',
            header: 'Detalle',
            render: (o) => {
                if (o.issue === 'OVERDUE') return `${formatNumber(o.daysLate, 0)} ${o.daysLate === 1 ? 'día' : 'días'} de atraso`;
                if (o.issue === 'IN_PROGRESS') return 'Pendiente de finalizar';
                const parts: string[] = [];
                if (o.yieldPct != null) parts.push(`rendimiento ${formatPercent(o.yieldPct)}`);
                if (o.costVariancePct != null) parts.push(`costo ${signedPct(o.costVariancePct)}`);
                return parts.join(' · ');
            },
        },
        {
            key: 'impact',
            header: `Monto (${symbol})`,
            headerTitle: 'Abiertas: costo estándar comprometido. Finalizadas: sobrecosto + pérdida de rendimiento.',
            type: 'money',
        },
        { key: 'date', header: 'Fecha', type: 'date', hideBelow: 'lg', render: (o) => fmtDate(o.finishedAt || o.date) },
    ];

    const hasRealized = (kpis?.realizedOrders ?? 0) > 0;
    const planPct = kpis?.planCompliancePct ?? null;
    const yieldPct = kpis?.yieldPct ?? (hasRealized ? kpis?.avgYieldPct ?? null : null);
    const overdue = kpis?.overdueOrders ?? 0;
    const inProgress = kpis?.inProgressOpen ?? 0;
    const staleDrafts = kpis?.staleDrafts ?? 0;
    const draftsNote = staleDrafts > 0 ? ` ${formatNumber(staleDrafts, 0)} borradores de días anteriores sin confirmar (no cuentan).` : '';
    const attention = data?.attentionOrders ?? [];

    return (
        <PageContent>
            <PageHeader
                title="Panel de producción"
                description="Cumplimiento del plan, costo frente al estándar y dónde se pierde"
                actions={<Button icon={RefreshCw} onClick={() => void load()}>Actualizar</Button>}
            />

            <TableToolbar>
                <DateInput id="pd-from" aria-label="Desde" title="Desde" value={dateFrom} max={dateTo} onChange={(e) => setDateFrom(e.target.value)} />
                <DateInput id="pd-to" aria-label="Hasta" title="Hasta" value={dateTo} min={dateFrom} max={todayStr()} onChange={(e) => setDateTo(e.target.value)} />
                {isAdmin && branches.length > 0 && (
                    <AppSelect<string>
                        aria-label="Sucursal"
                        inputId="pd-branch"
                        options={branchOptions}
                        value={branchId}
                        onChange={(v) => setBranchId(v ?? 'all')}
                        isClearable={false}
                    />
                )}
            </TableToolbar>

            {branchWarning && <div className={s.banner} role="status">{branchWarning}</div>}
            {error && <LoadErrorState message={error} onRetry={() => void load()} />}

            {loading ? (
                <Skeleton height={240} />
            ) : !kpis || !data ? (
                !error && <EmptyState icon={Package} title="Sin datos para el período seleccionado" />
            ) : (
                <>
                    <div className={s.stats}>
                        <StatCard
                            label="Cumplimiento del plan"
                            value={planPct != null ? formatPercent(planPct) : 'N/D'}
                            context={planPct != null
                                ? `${formatNumber(kpis.scheduledFinished ?? 0, 0)} de ${formatNumber(kpis.scheduledOrders ?? 0, 0)} órdenes confirmadas finalizadas (sin borradores); producido ${formatMoney(kpis.producedValue ?? 0)} de ${formatMoney(kpis.plannedValue ?? 0)} planificado a costo estándar.${pointsDelta(planPct, prev?.planCompliancePct) ? ` ${pointsDelta(planPct, prev?.planCompliancePct)}.` : ''}`
                                : 'No hay órdenes confirmadas con costo estándar en el período.'}
                            tone={complianceTone(planPct)}
                        />
                        <StatCard
                            label="Variación de costo"
                            value={hasRealized ? signedPct(kpis.costVariancePct) : 'N/D'}
                            context={hasRealized
                                ? `Real ${formatMoney(kpis.totalRealCost)} vs estándar ${formatMoney(kpis.totalEstimatedCost)} (${formatMoney(kpis.costVariance)}) en ${formatNumber(kpis.realizedOrders, 0)} producciones.${pointsDelta(kpis.costVariancePct, prev?.costVariancePct) ? ` ${pointsDelta(kpis.costVariancePct, prev?.costVariancePct)}.` : ''}`
                                : 'Requiere producciones finalizadas con costo estándar.'}
                            tone={hasRealized ? varianceTone(kpis.costVariancePct) : 'neutral'}
                        />
                        <StatCard
                            label="Rendimiento real vs teórico"
                            value={yieldPct != null ? formatPercent(yieldPct) : 'N/D'}
                            context={yieldPct != null
                                ? `Pérdida de producción valorada en ${formatMoney(kpis.yieldLossValue ?? 0)} a costo estándar.${pointsDelta(yieldPct, prev?.yieldPct) ? ` ${pointsDelta(yieldPct, prev?.yieldPct)}.` : ''}`
                                : 'Sin producciones finalizadas en el período.'}
                            tone={yieldTone(yieldPct)}
                        />
                        <StatCard
                            label="Órdenes atrasadas"
                            value={formatNumber(overdue, 0)}
                            context={overdue > 0
                                ? `Confirmadas, creadas antes de hoy y sin finalizar; ${formatNumber(inProgress, 0)} en proceso. Meta: 0.${draftsNote}`
                                : `Sin atrasos; ${formatNumber(inProgress, 0)} en proceso.${draftsNote}`}
                            tone={overdue > 0 ? 'danger' : 'success'}
                            action={overdue + inProgress > 0 ? { label: 'Ver órdenes', onClick: () => navigate('/production-orders') } : undefined}
                        />
                    </div>

                    <div className={s.chartGrid}>
                        <section className={`${s.panel} ${s.panelWide}`} aria-label="Tendencia de costo real vs estándar">
                            <header className={s.panelHead}><h3>Costo real vs estándar por día</h3><span>Producciones finalizadas, por fecha de finalización</span></header>
                            {data.timeSeries.length === 0 ? (
                                <EmptyState title="Sin producciones finalizadas en el período" />
                            ) : (
                                <TrendChart
                                    buckets={data.timeSeries.map((d) => fmtDay(d.date))}
                                    current={data.timeSeries.map((d) => d.realCost)}
                                    previous={data.timeSeries.map((d) => d.estimatedCost)}
                                    previousLabel="Costo estándar"
                                    format={(v) => formatMoney(v)}
                                    ariaLabel="Costo real frente al estándar por día"
                                />
                            )}
                        </section>

                        <section className={s.panel} aria-label="Insumos con sobreconsumo">
                            <header className={s.panelHead}><h3>Insumos con sobreconsumo</h3><span>Consumido sobre lo requerido por receta</span></header>
                            {overConsumed.length === 0 ? (
                                <EmptyState title="Sin sobreconsumo de insumos en el período" />
                            ) : (
                                <ParetoBars
                                    ariaLabel="Costo de sobreconsumo por insumo"
                                    items={toPareto(overConsumed.map((c) => ({ name: c.name, value: c.varianceCost })), 8)}
                                    format={(v) => formatMoney(v)}
                                />
                            )}
                        </section>
                    </div>

                    <section className={s.panel} aria-label="Desviación por receta">
                        <header className={s.panelHead}>
                            <h3>Desviación por receta</h3>
                            <SegmentedControl<'deviation' | 'volume'>
                                ariaLabel="Ordenar recetas"
                                size="sm"
                                options={[{ value: 'deviation', label: 'Mayor desviación' }, { value: 'volume', label: 'Mayor volumen' }]}
                                value={recipeSort}
                                onChange={setRecipeSort}
                            />
                        </header>
                        <DataTable<RecipeRow>
                            ariaLabel="Desviación por receta"
                            columns={recipeColumns}
                            rows={recipes}
                            rowKey={(r) => r.productId}
                            minWidth="44rem"
                            variant="flat"
                            hidePaginationIfSinglePage
                            empty="Sin producciones finalizadas en el período"
                        />
                    </section>

                    {data.branchComparison.length > 1 && (
                        <section className={s.panel} aria-label="Comparativa por sucursal">
                            <header className={s.panelHead}><h3>Comparativa por sucursal</h3><span>Variación de costo y rendimiento</span></header>
                            <DataTable<BranchRow>
                                ariaLabel="Comparativa por sucursal"
                                columns={branchColumns}
                                rows={data.branchComparison}
                                rowKey={(b) => b.branchId}
                                minWidth="28rem"
                                variant="flat"
                                hidePaginationIfSinglePage
                            />
                        </section>
                    )}

                    <section className={s.panel} aria-label="Órdenes que requieren atención">
                        <header className={s.panelHead}>
                            <h3>Órdenes que requieren atención</h3>
                            <Button variant="ghost" onClick={() => navigate('/production-orders')}>Ver todas</Button>
                        </header>
                        <DataTable<AttentionRow>
                            ariaLabel="Órdenes que requieren atención"
                            columns={attentionColumns}
                            rows={attention}
                            rowKey={(o) => `${o.issue}-${o.id}`}
                            minWidth="40rem"
                            variant="flat"
                            hidePaginationIfSinglePage
                            onRowClick={() => navigate('/production-orders')}
                            empty={<EmptyState icon={Package} title="Nada pendiente: sin atrasos ni desviaciones relevantes" />}
                        />
                    </section>
                </>
            )}
        </PageContent>
    );
}
