import { useCallback, useEffect, useRef, useState } from 'react';
import { Download } from 'lucide-react';
import {
    Badge, Button, DataTable, DateInput, Field, FullScreenModal, NumberInput, StatCard, TableToolbar, Tabs,
    formatMoney, formatNumber, formatQty, type Column,
} from '@/ui';
import { useCurrency } from '../../hooks/useCurrency';
import { formatLocalDateInput } from '../../utils/dateInput';
import { getApiErrorMessage } from '../../utils/apiError';
import { useAppToast } from '../../context/ToastContext';
import {
    downloadPriceHistoryExcel, fetchPriceHistoryRows, fetchPriceIntelSummary,
    type PriceHistoryRow, type PriceIntelQuery, type PriceIntelSummary, type ProductPriceIntel,
} from './supplierPriceIntelApi';
import styles from './SupplierPriceIntel.module.css';

const DEFAULT_PERIOD_DAYS = 90;
const DEFAULT_THRESHOLD = 10;

type IntelTab = 'products' | 'purchases';

interface Props {
    isOpen: boolean;
    /** null = todos los proveedores. */
    supplier: { id: number; name: string } | null;
    onClose(): void;
}

const signedPercent = (value: number | null | undefined, decimals = 1): string => {
    if (value === null || value === undefined || !Number.isFinite(value)) return '—';
    const sign = value > 0 ? '+' : value < 0 ? '−' : '';
    return `${sign}${formatNumber(Math.abs(value), decimals)} %`;
};

const daysAgo = (days: number) => {
    const d = new Date();
    d.setDate(d.getDate() - days);
    return d;
};
// El período nunca queda vacío: borrar una fecha vuelve al valor por defecto.
const defaultFrom = () => formatLocalDateInput(daysAgo(DEFAULT_PERIOD_DAYS));
const defaultTo = () => formatLocalDateInput();

export default function SupplierPriceIntelModal({ isOpen, supplier, onClose }: Props) {
    const { symbol } = useCurrency();
    const { error: showError } = useAppToast();
    const money = (value: unknown) => formatMoney(value, symbol);
    // Los precios en unidad base (g/ml) suelen ser menores a un centavo: hasta 6 decimales.
    const unitPrice = (value: number) => (
        Number.isFinite(value) && value !== 0 && Math.abs(value) < 1
            ? `${symbol} ${value.toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 6, useGrouping: false })}`
            : money(value)
    );

    const [dateFrom, setDateFrom] = useState(defaultFrom);
    const [dateTo, setDateTo] = useState(defaultTo);
    const [threshold, setThreshold] = useState<number>(DEFAULT_THRESHOLD);
    const [tab, setTab] = useState<IntelTab>('products');

    const [summary, setSummary] = useState<PriceIntelSummary | null>(null);
    const [loading, setLoading] = useState(false);
    const [error, setError] = useState<string | null>(null);
    const [rows, setRows] = useState<PriceHistoryRow[] | null>(null);
    const [rowsLoading, setRowsLoading] = useState(false);
    const [rowsError, setRowsError] = useState<string | null>(null);
    const [exporting, setExporting] = useState(false);

    const supplierId = supplier?.id;
    // Descarta respuestas de filtros anteriores.
    const summaryReq = useRef(0);
    const rowsReq = useRef(0);
    const query: PriceIntelQuery = {
        dateFrom: dateFrom || undefined,
        dateTo: dateTo || undefined,
        threshold,
    };
    const queryKey = JSON.stringify(query);

    const loadSummary = useCallback(async (q: PriceIntelQuery) => {
        const req = ++summaryReq.current;
        setLoading(true);
        setError(null);
        try {
            const data = await fetchPriceIntelSummary(supplierId, q);
            if (req === summaryReq.current) setSummary(data);
        } catch (err) {
            if (req !== summaryReq.current) return;
            setSummary(null);
            setError(getApiErrorMessage(err, 'No se pudieron calcular los indicadores de precios'));
        } finally {
            if (req === summaryReq.current) setLoading(false);
        }
    }, [supplierId]);

    const loadRows = useCallback(async (q: PriceIntelQuery) => {
        if (!supplierId) return;
        const req = ++rowsReq.current;
        setRowsLoading(true);
        setRowsError(null);
        try {
            const data = await fetchPriceHistoryRows(supplierId, q);
            if (req === rowsReq.current) setRows(data);
        } catch (err) {
            if (req !== rowsReq.current) return;
            setRows([]);
            setRowsError(getApiErrorMessage(err, 'No se pudo cargar el historial de precios'));
        } finally {
            if (req === rowsReq.current) setRowsLoading(false);
        }
    }, [supplierId]);

    // Recalcula al abrir o cambiar filtros (con una breve espera mientras se escribe).
    useEffect(() => {
        if (!isOpen) return;
        const q = JSON.parse(queryKey) as PriceIntelQuery;
        setLoading(true);
        const timer = window.setTimeout(() => { void loadSummary(q); }, 250);
        rowsReq.current += 1;
        setRowsLoading(false);
        setRows(null);
        return () => window.clearTimeout(timer);
    }, [isOpen, queryKey, loadSummary]);

    // El detalle de compras se pide solo al abrir su pestaña.
    useEffect(() => {
        if (isOpen && tab === 'purchases' && rows === null && !rowsLoading) {
            void loadRows(JSON.parse(queryKey) as PriceIntelQuery);
        }
    }, [isOpen, tab, rows, rowsLoading, queryKey, loadRows]);

    useEffect(() => {
        if (!isOpen) {
            setTab('products');
            setSummary(null);
            setRows(null);
        }
    }, [isOpen]);

    const handleExport = async () => {
        setExporting(true);
        try {
            await downloadPriceHistoryExcel(supplierId, query);
        } catch (err) {
            showError(getApiErrorMessage(err, 'No se pudo exportar el historial de precios'));
        } finally {
            setExporting(false);
        }
    };

    const k = summary?.kpis;
    const global = !supplierId;

    const productColumns: Column<ProductPriceIntel>[] = [
        {
            key: 'product', header: 'Producto',
            render: (p) => (
                <div className={styles.cellStack}>
                    <span className={styles.cellTitle}>
                        {p.productName}{p.paretoClass === 'A' ? <> <Badge tone="primary">80/20</Badge></> : null}
                    </span>
                    <span className={styles.muted}>{p.productSku ? `${p.productSku} · ` : ''}{p.purchases} compra(s) · {formatQty(p.quantity)} {p.unit}</span>
                </div>
            ),
        },
        {
            key: 'spend', header: 'Gasto', type: 'money',
            render: (p) => (
                <div className={styles.cellStack}>
                    <span>{money(p.spend)}</span>
                    <span className={styles.muted}>{formatNumber(p.sharePct, 1)} % del total</span>
                </div>
            ),
        },
        {
            key: 'last', header: 'Último precio', type: 'money',
            render: (p) => (
                <div className={styles.cellStack}>
                    <span>{unitPrice(p.lastPrice)}/{p.unit}</span>
                    {global ? <span className={styles.muted}>{p.lastSupplierName}</span> : null}
                </div>
            ),
        },
        { key: 'avg', header: 'Prom. ponderado', type: 'money', render: (p) => unitPrice(p.avgPrice) },
        {
            key: 'range', header: 'Mín – Máx', type: 'money', hideBelow: 'lg',
            render: (p) => `${unitPrice(p.minPrice)} – ${unitPrice(p.maxPrice)}`,
        },
        {
            key: 'varAvg', header: 'Último vs prom.', type: 'number',
            render: (p) => <span className={(p.varVsAvgPct ?? 0) > 0 ? styles.up : (p.varVsAvgPct ?? 0) < 0 ? styles.down : undefined}>{signedPercent(p.varVsAvgPct)}</span>,
        },
        {
            key: 'inflation', header: 'Inflación', headerTitle: 'Último precio vs primera compra del período', type: 'number',
            render: (p) => <span className={(p.inflationPct ?? 0) > 0 ? styles.up : (p.inflationPct ?? 0) < 0 ? styles.down : undefined}>{signedPercent(p.inflationPct)}</span>,
        },
        {
            key: 'cv', header: 'Volatilidad', headerTitle: 'Coeficiente de variación del precio', type: 'number', hideBelow: 'lg',
            render: (p) => (p.volatilityPct === null ? '—' : `${formatNumber(p.volatilityPct, 1)} %`),
        },
        {
            key: 'alt', header: 'Mejor alternativa',
            render: (p) => (p.bestAlternative ? (
                <div className={styles.cellStack}>
                    <span>{p.bestAlternative.supplierName}</span>
                    <span className={styles.muted}>{unitPrice(p.bestAlternative.price)}/{p.unit}</span>
                </div>
            ) : <span className={styles.muted}>Sin alternativa</span>),
        },
        {
            key: 'savings', header: 'Ahorro potencial', type: 'money',
            render: (p) => (p.potentialSavings === null ? '—' : money(p.potentialSavings)),
        },
        {
            key: 'alerts', header: 'Alertas',
            render: (p) => (
                <div className={styles.alerts}>
                    {p.alerts.strongIncrease ? <Badge tone="danger" dot>Alza fuerte</Badge> : null}
                    {p.alerts.pricierThanAlternative ? <Badge tone="warning" dot>Hay más barato</Badge> : null}
                    {!p.alerts.strongIncrease && !p.alerts.pricierThanAlternative ? <span className={styles.muted}>—</span> : null}
                </div>
            ),
        },
    ];

    const historyColumns: Column<PriceHistoryRow>[] = [
        { key: 'date', header: 'Fecha', type: 'date', accessor: (r) => r.date },
        { key: 'po', header: 'OC', accessor: (r) => `#${r.purchaseOrderId}` },
        {
            key: 'product', header: 'Producto',
            render: (r) => (
                <div className={styles.cellStack}>
                    <span className={styles.cellTitle}>{r.productName}</span>
                    {r.productSku ? <span className={styles.muted}>{r.productSku}</span> : null}
                </div>
            ),
        },
        { key: 'quantity', header: 'Cantidad', type: 'qty', render: (r) => `${formatQty(r.quantity)} ${r.unit}` },
        { key: 'unitCost', header: 'Precio unit.', type: 'money', render: (r) => `${unitPrice(r.unitCost)}/${r.unit}` },
        { key: 'subtotal', header: 'Subtotal', type: 'money', render: (r) => money(r.subtotal) },
        { key: 'variation', header: 'Var. vs anterior', type: 'number', render: (r) => signedPercent(r.variationPct) },
        { key: 'branch', header: 'Sucursal', accessor: (r) => r.branchName || '—', hideBelow: 'lg' },
    ];

    const spendContext = k
        ? [
            k.spendChangePct !== null
                ? `${signedPercent(k.spendChangePct)} vs período anterior (${money(k.previousSpend)})`
                : 'Sin período anterior comparable',
            k.productsCount > 0 ? `${k.paretoProducts} de ${k.productsCount} productos concentran el 80 %` : null,
        ].filter(Boolean).join(' · ')
        : '';

    return (
        <FullScreenModal
            isOpen={isOpen}
            onClose={onClose}
            title={`Análisis de precios · ${supplier?.name ?? 'Todos los proveedores'}`}
            breadcrumb={['Compras', 'Proveedores']}
            subtitle="El costo de compra es la llave del margen: precios en unidad base, compras recibidas."
        >
            <div className={styles.stack}>
                <TableToolbar
                    actions={(
                        <Button icon={Download} onClick={() => void handleExport()} loading={exporting}>
                            Exportar Excel
                        </Button>
                    )}
                >
                    <Field label="Desde" htmlFor="price-intel-from">
                        <DateInput id="price-intel-from" value={dateFrom} max={dateTo || undefined} onChange={(e) => setDateFrom(e.target.value || defaultFrom())} />
                    </Field>
                    <Field label="Hasta" htmlFor="price-intel-to">
                        <DateInput id="price-intel-to" value={dateTo} min={dateFrom || undefined} onChange={(e) => setDateTo(e.target.value || defaultTo())} />
                    </Field>
                    <Field label="Umbral de alza" htmlFor="price-intel-threshold">
                        <span className={styles.threshold}>
                            <NumberInput id="price-intel-threshold" value={threshold} min={0} decimals={0} suffix="%"
                                onChange={(v) => setThreshold(v ?? DEFAULT_THRESHOLD)} />
                        </span>
                    </Field>
                </TableToolbar>

                {k ? (
                    <div className={styles.kpiGrid}>
                        <StatCard label="Gasto del período" value={money(k.totalSpend)} context={spendContext} />
                        <StatCard
                            label="Inflación ponderada de precios"
                            value={signedPercent(k.weightedInflationPct)}
                            tone={k.weightedInflationPct === null ? 'neutral' : k.weightedInflationPct > k.threshold ? 'danger' : k.weightedInflationPct > 0 ? 'warning' : 'success'}
                            context={k.productsWithTrend > 0
                                ? `Último vs primer precio del período, ponderado por gasto (${k.productsWithTrend} productos con 2+ compras)`
                                : 'Se necesitan 2+ compras de un producto en el período'}
                        />
                        <StatCard
                            label="Ahorro potencial"
                            value={money(k.potentialSavings)}
                            tone={k.potentialSavings > 0 ? 'warning' : 'success'}
                            context={k.productsWithSavings > 0
                                ? `${formatNumber(k.savingsPctOfSpend ?? 0, 1)} % del gasto si se compra al mejor proveedor (${k.productsWithSavings} productos)`
                                : 'Ya se compra al mejor precio conocido'}
                        />
                        <StatCard
                            label={`Productos con alza > ${formatNumber(k.threshold, 0)} %`}
                            value={formatNumber(k.productsAboveThreshold, 0)}
                            tone={k.productsAboveThreshold > 0 ? 'danger' : 'success'}
                            context={`de ${k.productsCount} productos comprados; revisar precio o negociar`}
                        />
                    </div>
                ) : null}

                {!global ? (
                    <Tabs
                        ariaLabel="Vista del análisis de precios"
                        active={tab}
                        onChange={(id) => setTab(id as IntelTab)}
                        tabs={[
                            { id: 'products', label: 'Indicadores por producto', badge: summary ? summary.products.length : undefined },
                            { id: 'purchases', label: 'Compras' },
                        ]}
                    />
                ) : null}

                {tab === 'products' || global ? (
                    <DataTable<ProductPriceIntel>
                        ariaLabel="Indicadores de precio por producto"
                        rows={summary?.products ?? []}
                        loading={loading}
                        error={error}
                        onRetry={() => void loadSummary(query)}
                        rowKey={(p) => p.productId}
                        columns={productColumns}
                        empty="No hay compras recibidas en el período"
                    />
                ) : (
                    <DataTable<PriceHistoryRow>
                        ariaLabel="Historial de precios"
                        rows={rows ?? []}
                        loading={rowsLoading || rows === null}
                        error={rowsError}
                        onRetry={() => void loadRows(query)}
                        rowKey={(r) => r.itemId}
                        columns={historyColumns}
                        empty="No hay compras de este proveedor en el período"
                    />
                )}
            </div>
        </FullScreenModal>
    );
}
