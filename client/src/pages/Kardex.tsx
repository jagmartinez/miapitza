import { useState, useEffect, useCallback, useRef } from 'react';
import api from '../services/api';
import ProductAsyncSelect from '../components/ProductAsyncSelect';
import { normalizePaged, usePagedQuery } from '../hooks/usePagedQuery';
import { notifyError } from '../services/notify';
import { useNavigate } from 'react-router-dom';
import { warehousesAPI, reportsAPI, settingsAPI, productsAPI } from '../services/api';
import { ToastContainer } from '../components/Toast';
import { useToast } from '../hooks/useToast';
import { formatCurrency, type CurrencySettings } from '../utils/currency';
import { formatLocalDateInput } from '../utils/dateInput';
import { kardexUrlFilters } from '../utils/kardexLink';
import { FileText, Download, Filter, ArrowLeft } from 'lucide-react';
import catalog from './catalog.module.css';
import {
    AppSelect, Badge, Button, DataTable, DateInput, EmptyState, PageContent, PageHeader, TableToolbar,
    formatNumber, type Column, type Tone,
} from '@/ui';

const MOVEMENT_LABEL: Record<string, string> = {
    IN: 'Entrada',
    OUT: 'Salida',
    ADJUSTMENT: 'Ajuste',
    TRANSFER: 'Traslado',
    COUNT: 'Conteo',
    WASTE: 'Merma',
    PRODUCTION: 'Producción',
};
const MOVEMENT_TONE: Record<string, Tone> = {
    IN: 'success',
    OUT: 'warning',
    ADJUSTMENT: 'primary',
    TRANSFER: 'neutral',
    WASTE: 'danger',
};
import { getApiErrorMessage } from '../utils/apiError';

interface WarehouseRow {
    id: number;
    name: string;
}


interface KardexMovement {
    id: number;
    date: string;
    type: string;
    reference: string;
    reason: string;
    in: number | null;
    out: number | null;
    balance: number;
    unitCost: number;
    totalCost: number;
    balanceCost: number;
    originalUnit?: string | null;
    originalQuantity?: number | null;
    warehouse: string;
    branch: string;
    user: string;
}

/** Agregados del kardex que el servidor envía como hermanos de `data` en modo paginado. */
interface KardexData {
    product: {
        id: number;
        name: string;
        sku: string;
        unit: string;
    };
    baseUnitAbbr?: string;
    warehouse: { id?: number; name?: string } | string | null;
    dateRange: {
        from: Date | null;
        to: Date | null;
    };
    openingBalance: {
        quantity: number;
        cost: number;
    };
    /** Saldo acumulado justo antes de la primera fila de la página. */
    pageOpeningBalance?: {
        quantity: number;
        cost: number;
    };
    closingBalance: {
        quantity: number;
        cost: number;
    };
    totals: {
        totalIn: number;
        totalOut: number;
        netChange: number;
    };
}

const PAGE_SIZE = 20;

const todayStr = () => formatLocalDateInput();
const monthStartStr = () => {
    const d = new Date();
    return formatLocalDateInput(new Date(d.getFullYear(), d.getMonth(), 1));
};

const productOptionLabel = (p: { name: string; sku?: string | null }) => `${p.name}${p.sku ? ` (${p.sku})` : ''}`;

const num = (value: number | string | null | undefined) => {
    const n = Number(value);
    return Number.isFinite(n) ? n : 0;
};


export default function Kardex() {
    const navigate = useNavigate();
    const { toasts, removeToast, success: showSuccess, error: showError } = useToast();
    // Track whether a productId arrived via the URL (explicit selection has
    // priority) and whether we already applied the default preselection.
    const urlHadProductIdRef = useRef(false);
    const autoSelectedRef = useRef(false);

    const [warehouses, setWarehouses] = useState<WarehouseRow[]>([]);
    const [productLabel, setProductLabel] = useState<string | undefined>(undefined);

    // Filters
    const [selectedProduct, setSelectedProduct] = useState<number | null>(null);
    const [selectedWarehouse, setSelectedWarehouse] = useState<number | null>(null);
    const [dateFrom, setDateFrom] = useState(monthStartStr);
    const [dateTo, setDateTo] = useState(todayStr);
    const [movementType, setMovementType] = useState<string>('');
    const [settings, setSettings] = useState<CurrencySettings>({});

    const loadSettings = useCallback(async () => {
        try {
            const res = await settingsAPI.getAll();
            setSettings(res.data.data || {});
        } catch (error) {
            notifyError(error, 'No se pudo cargar la configuración; los montos usan el formato predeterminado', { type: 'warning' });
        }
    }, []);

    // Sin productId en la URL se preselecciona el primer producto activo (una sola fila).
    const loadFirstProduct = useCallback(async () => {
        try {
            const res = await productsAPI.getAll({ active: true, page: 1, limit: 1 });
            const first = normalizePaged<{ id: number; name: string; sku?: string | null }>(res.data).items[0];
            if (first && !urlHadProductIdRef.current && !autoSelectedRef.current) {
                autoSelectedRef.current = true;
                setProductLabel(productOptionLabel(first));
                setSelectedProduct((current) => current ?? first.id);
            }
        } catch (error) {
            notifyError(error, 'No se pudieron cargar los productos');
        }
    }, []);

    const loadWarehouses = useCallback(async () => {
        try {
            const res = await warehousesAPI.getAll();
            setWarehouses(res.data.data || []);
        } catch (error) {
            notifyError(error, 'No se pudieron cargar las bodegas');
        }
    }, []);

    // Movimientos paginados en el servidor (orden cronológico); saldos y totales del periodo completo.
    const kardexList = usePagedQuery<KardexMovement>(
        (params) => api.get('/reports/kardex', { params }).then((res) => normalizePaged<KardexMovement>(res.data)),
        {
            enabled: !!selectedProduct,
            defaultPageSize: PAGE_SIZE,
            filters: {
                productId: selectedProduct,
                warehouseId: selectedWarehouse,
                dateFrom,
                dateTo,
                type: movementType,
            },
        },
    );
    const kardexData = selectedProduct && kardexList.extra?.product ? (kardexList.extra as unknown as KardexData) : null;
    const loading = kardexList.loading;

    useEffect(() => {
        void loadWarehouses();
        void loadSettings();

        const fromUrl = kardexUrlFilters(window.location.search);
        if (fromUrl.productId) {
            urlHadProductIdRef.current = true;
            setSelectedProduct(fromUrl.productId);
        } else {
            void loadFirstProduct();
        }
        if (fromUrl.warehouseId) setSelectedWarehouse(fromUrl.warehouseId);
        if (fromUrl.dateFrom) setDateFrom(fromUrl.dateFrom);
    }, [loadWarehouses, loadFirstProduct, loadSettings]);

    const movements = kardexList.items;
    // Stock/balances are kept in the product's base unit; prefer its real
    // abbreviation and fall back to the legacy `unit` field.
    const unitLabel = kardexData?.baseUnitAbbr || kardexData?.product.unit || '';
    // Muestra la unidad/cantidad original cuando difiere de la unidad base del kardex.
    const originalHint = (movement: (typeof movements)[number]) => {
        const showOriginal = !!movement.originalUnit
            && movement.originalUnit !== unitLabel
            && movement.originalQuantity != null;
        return showOriginal ? (
            <span className={catalog.muted}>
                ({formatNumber(num(movement.originalQuantity), 3)} {movement.originalUnit})
            </span>
        ) : null;
    };

    const handleExport = async () => {
        if (!selectedProduct) {
            showError('Selecciona un producto');
            return;
        }

        try {
            const params: Record<string, string> = {
                productId: selectedProduct.toString()
            };
            if (selectedWarehouse) params.warehouseId = selectedWarehouse.toString();
            if (dateFrom) params.dateFrom = dateFrom;
            if (dateTo) params.dateTo = dateTo;

            const res = await reportsAPI.exportKardex(params);
            const blob = new Blob([res.data], { type: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet' });
            const url = window.URL.createObjectURL(blob);
            const a = document.createElement('a');
            a.href = url;
            a.download = `Kardex_${kardexData?.product.name}_${formatLocalDateInput()}.xlsx`;
            document.body.appendChild(a);
            a.click();
            window.URL.revokeObjectURL(url);
            document.body.removeChild(a);

            showSuccess('Kardex exportado correctamente');
        } catch (error: unknown) {
            showError(getApiErrorMessage(error, 'Error al exportar el kardex'));
        }
    };

    return (
        <PageContent>
            <PageHeader
                title={`Kardex de inventario${kardexData ? `: ${kardexData.product.name}` : ''}`}
                description="Entradas, salidas y saldo valorizado por producto."
                actions={<Button icon={ArrowLeft} variant="ghost" onClick={() => navigate('/inventory')}>Volver a Inventario</Button>}
            />

            <TableToolbar actions={(
                <>
                    <Button icon={Download} onClick={handleExport} disabled={!kardexData}>Excel</Button>
                    <Button variant="primary" icon={Filter} onClick={kardexList.reload} disabled={!selectedProduct} loading={loading}>
                        Aplicar
                    </Button>
                </>
            )}>
                <ProductAsyncSelect
                    aria-label="Producto"
                    formatLabel={productOptionLabel}
                    selectedLabel={productLabel}
                    value={selectedProduct}
                    onChange={(id, product) => {
                        setProductLabel(product ? productOptionLabel(product) : undefined);
                        setSelectedProduct(id);
                    }}
                    placeholder="Buscar producto por nombre o SKU..."
                    isClearable
                />
                <AppSelect<number>
                    aria-label="Almacén"
                    options={warehouses.map(w => ({ value: w.id, label: w.name }))}
                    value={selectedWarehouse}
                    onChange={(v) => setSelectedWarehouse(v ?? null)}
                    placeholder="Todos los almacenes"
                    isClearable
                />
                <DateInput aria-label="Desde" value={dateFrom} onChange={(e) => setDateFrom(e.target.value)} />
                <DateInput aria-label="Hasta" value={dateTo} onChange={(e) => setDateTo(e.target.value)} />
                <AppSelect<string>
                    aria-label="Tipo de movimiento"
                    isClearable={false}
                    isSearchable={false}
                    options={[
                        { value: '', label: 'Todos los tipos' },
                        { value: 'IN', label: 'Entrada' },
                        { value: 'OUT', label: 'Salida' },
                        { value: 'ADJUSTMENT', label: 'Ajuste' },
                        { value: 'TRANSFER', label: 'Transferencia' }
                    ]}
                    value={movementType}
                    onChange={(v) => setMovementType(v || '')}
                />
            </TableToolbar>

            {kardexData && (
                <p className={catalog.summaryLine} role="status">
                    <span>Saldo inicial <strong>{formatNumber(num(kardexData.openingBalance.quantity))} {unitLabel}</strong> ({formatCurrency(kardexData.openingBalance.cost, settings)})</span>
                    <span>Entradas <strong>{formatNumber(num(kardexData.totals.totalIn))} {unitLabel}</strong></span>
                    <span>Salidas <strong>{formatNumber(num(kardexData.totals.totalOut))} {unitLabel}</strong></span>
                    <span>Saldo final <strong>{formatNumber(num(kardexData.closingBalance.quantity))} {unitLabel}</strong> ({formatCurrency(kardexData.closingBalance.cost, settings)})</span>
                </p>
            )}

            <DataTable
                ariaLabel="Movimientos de kardex"
                {...kardexList.tableProps}
                rows={selectedProduct ? movements : []}
                rowKey={(movement) => movement.id}
                pageSizeOptions={[10, 20, 50, 100]}
                empty={(
                    <EmptyState
                        icon={FileText}
                        title={kardexData ? 'No hay movimientos en el período seleccionado' : 'Selecciona un producto'}
                        description={kardexData ? undefined : 'Elige un producto y aplica los filtros para ver entradas, salidas y saldo.'}
                    />
                )}
                columns={[
                    { key: 'date', header: 'Fecha', type: 'date' },
                    { key: 'type', header: 'Tipo', type: 'status', render: (movement) => (
                        <Badge tone={MOVEMENT_TONE[movement.type] ?? 'neutral'}>{MOVEMENT_LABEL[movement.type] ?? movement.type}</Badge>
                    ) },
                    { key: 'reference', header: 'Referencia', type: 'text' },
                    { key: 'in', header: 'Entrada', type: 'qty', render: (movement) => (
                        <span className={catalog.cellStack}>
                            {movement.in ? `${formatNumber(num(movement.in), 3)} ${unitLabel}` : '—'}
                            {movement.in ? originalHint(movement) : null}
                        </span>
                    ) },
                    { key: 'out', header: 'Salida', type: 'qty', render: (movement) => (
                        <span className={catalog.cellStack}>
                            {movement.out ? `${formatNumber(num(movement.out), 3)} ${unitLabel}` : '—'}
                            {movement.out ? originalHint(movement) : null}
                        </span>
                    ) },
                    { key: 'balance', header: 'Saldo', type: 'qty', render: (movement) => <strong>{formatNumber(num(movement.balance), 3)} {unitLabel}</strong> },
                    { key: 'unitCost', header: 'Costo unit.', type: 'money', render: (movement) => formatCurrency(movement.unitCost, settings) },
                    { key: 'totalCost', header: 'Costo total', type: 'money', render: (movement) => formatCurrency(movement.totalCost, settings) },
                    { key: 'warehouse', header: 'Almacén', hideBelow: 'lg' },
                    { key: 'branch', header: 'Sucursal', hideBelow: 'lg' },
                    { key: 'user', header: 'Responsable' },
                ] as Column<(typeof movements)[number]>[]}
            />

            <ToastContainer toasts={toasts} onRemove={removeToast} />
        </PageContent>
    );
}
