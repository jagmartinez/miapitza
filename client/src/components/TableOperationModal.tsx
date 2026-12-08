import { useEffect, useMemo, useState } from 'react';
import {
    AppSelect, Button, Checkbox, Field, FormGrid, FormSection, FullScreenModal, Input, NumberInput, SegmentedControl, Textarea,
    formatNumber,
} from '@/ui';
import { ordersAPI } from '../services/api';
import { ACTIVE_ORDER_STATUSES } from '../utils/orderStatus';
import type { Order, Table } from '../types';
import { ArrowRight, Merge, Search } from 'lucide-react';
import './TableOperationModal.css';

type Operation = 'TRANSFER' | 'CONSOLIDATE';
type OperationOption = { value: string; label: string };

interface Props {
    isOpen: boolean;
    operation: Operation;
    tables: Table[];
    initialTableId?: number | null;
    submitting: boolean;
    onClose: () => void;
    onTransfer: (data: {
        sourceTableId: number;
        destinationTableId: number;
        orderId: number;
        items?: Array<{ orderItemId: number; quantity: number }>;
        reason?: string;
    }) => Promise<void>;
    onConsolidate: (data: { destinationTableId: number; sourceTableIds: number[]; reason?: string }) => Promise<void>;
}

export default function TableOperationModal({
    isOpen, operation, tables, initialTableId, submitting, onClose, onTransfer, onConsolidate
}: Props) {
    const [sourceTableId, setSourceTableId] = useState('');
    const [destinationTableId, setDestinationTableId] = useState('');
    const [sourceTableIds, setSourceTableIds] = useState<number[]>([]);
    const [orderId, setOrderId] = useState('');
    const [transferMode, setTransferMode] = useState<'FULL' | 'PARTIAL'>('FULL');
    const [transferQuantities, setTransferQuantities] = useState<Record<number, number>>({});
    const [orders, setOrders] = useState<Order[]>([]);
    const [loadingOrders, setLoadingOrders] = useState(false);
    const [ordersError, setOrdersError] = useState('');
    const [reason, setReason] = useState('');
    const [sourceSearch, setSourceSearch] = useState('');

    useEffect(() => {
        if (!isOpen) return;
        const initialTable = initialTableId ? tables.find((table) => table.id === initialTableId) : undefined;
        setSourceTableId(operation === 'TRANSFER' && initialTable?.status === 'OCCUPIED' ? String(initialTable.id) : '');
        setDestinationTableId(operation === 'CONSOLIDATE' && initialTable && ['AVAILABLE', 'OCCUPIED'].includes(initialTable.status) ? String(initialTable.id) : '');
        setSourceTableIds(operation === 'CONSOLIDATE' && initialTable?.activeTableGroupId
            ? tables.filter((table) => table.id !== initialTable.id
                && table.activeTableGroupId === initialTable.activeTableGroupId
                && table.status === 'OCCUPIED'
                && (table.activeOrderCount ?? 1) > 0).map((table) => table.id)
            : []);
        setOrderId('');
        setTransferMode('FULL');
        setTransferQuantities({});
        setOrders([]);
        setOrdersError('');
        setReason('');
        setSourceSearch('');
    }, [initialTableId, isOpen, operation, tables]);

    useEffect(() => {
        if (operation !== 'TRANSFER' || !sourceTableId) {
            setOrders([]);
            setOrderId('');
            return;
        }
        let cancelled = false;
        setLoadingOrders(true);
        setOrdersError('');
        // Filtro en servidor por mesa y estados activos (no depende del límite por defecto de 50).
        ordersAPI.getAll({ tableId: Number(sourceTableId), statuses: ACTIVE_ORDER_STATUSES.join(','), limit: 200 })
            .then((response) => {
                if (cancelled) return;
                const active = (response.data.data as Order[]).filter((order) => ACTIVE_ORDER_STATUSES.includes(order.status));
                setOrders(active);
                setOrderId(active.length === 1 ? String(active[0].id) : '');
                setTransferQuantities({});
            })
            .catch(() => {
                if (cancelled) return;
                setOrders([]);
                setOrderId('');
                setOrdersError('No se pudieron cargar las órdenes activas de esta mesa.');
            })
            .finally(() => { if (!cancelled) setLoadingOrders(false); });
        return () => { cancelled = true; };
    }, [operation, sourceTableId]);

    const eligibleSources = useMemo(() => tables.filter((table) => table.status === 'OCCUPIED'), [tables]);
    const selectedTransferSource = tables.find((table) => table.id === Number(sourceTableId));
    const selectedConsolidationDestination = tables.find((table) => table.id === Number(destinationTableId));
    const eligibleDestinations = useMemo(
        () => tables.filter((table) => {
            if (table.status !== 'AVAILABLE' && table.status !== 'OCCUPIED') return false;
            if (operation !== 'TRANSFER' || !selectedTransferSource) return true;
            return (table.activeTableGroupId ?? null) === (selectedTransferSource.activeTableGroupId ?? null);
        }),
        [operation, selectedTransferSource, tables]
    );
    const selectedOrder = useMemo(
        () => orders.find((order) => order.id === Number(orderId)),
        [orderId, orders]
    );
    // The backend only splits lines that have not been sent to kitchen (a sent
    // line belongs to a KDS batch); voided rows (quantity 0) are history.
    const transferableItems = useMemo(
        () => (selectedOrder?.items || []).filter((item) => !item.kitchenBatchId && Number(item.quantity) > 0),
        [selectedOrder]
    );
    const transferSlices = useMemo(() => Object.entries(transferQuantities)
        .filter(([, quantity]) => quantity > 0)
        .map(([itemId, quantity]) => ({ orderItemId: Number(itemId), quantity })), [transferQuantities]);
    const sourceOptions = useMemo<OperationOption[]>(() => eligibleSources.map((table) => ({
        value: String(table.id),
        label: `Mesa ${table.number}${table.location ? ` · ${table.location}` : ''}`
    })), [eligibleSources]);
    const destinationOptions = useMemo<OperationOption[]>(() => eligibleDestinations
        .filter((table) => String(table.id) !== sourceTableId)
        .map((table) => ({
            value: String(table.id),
            label: `Mesa ${table.number} · ${table.status === 'AVAILABLE' ? 'Disponible' : 'Ocupada'}${table.location ? ` · ${table.location}` : ''}`
        })), [eligibleDestinations, sourceTableId]);
    const orderOptions = useMemo<OperationOption[]>(() => orders.map((order) => ({
        value: String(order.id),
        label: `Orden #${order.id} · ${order.items?.length || 0} productos`
    })), [orders]);
    const consolidationSources = useMemo(
        () => eligibleSources.filter((table) => table.id !== Number(destinationTableId)
            && (table.activeOrderCount ?? 1) > 0
            && (!selectedConsolidationDestination
                || (table.activeTableGroupId ?? null) === (selectedConsolidationDestination.activeTableGroupId ?? null))),
        [destinationTableId, eligibleSources, selectedConsolidationDestination]
    );
    const visibleConsolidationSources = useMemo(() => {
        const query = sourceSearch.trim().toLocaleLowerCase('es');
        if (!query) return consolidationSources;
        return consolidationSources.filter((table) => (
            `mesa ${table.number} ${table.location || 'salón principal'}`.toLocaleLowerCase('es').includes(query)
        ));
    }, [consolidationSources, sourceSearch]);

    const submit = async () => {
        if (operation === 'TRANSFER') {
            await onTransfer({
                sourceTableId: Number(sourceTableId),
                destinationTableId: Number(destinationTableId),
                orderId: Number(orderId),
                ...(transferMode === 'PARTIAL' ? { items: transferSlices } : {}),
                reason: reason.trim() || undefined
            });
        } else {
            await onConsolidate({
                destinationTableId: Number(destinationTableId),
                sourceTableIds,
                reason: reason.trim() || undefined
            });
        }
    };

    const valid = operation === 'TRANSFER'
        ? Boolean(sourceTableId && destinationTableId && orderId && sourceTableId !== destinationTableId
            && (transferMode === 'FULL' || transferSlices.length > 0))
        : Boolean(destinationTableId && sourceTableIds.length > 0 && !sourceTableIds.includes(Number(destinationTableId)));

    const sourceTableNumber = tables.find((table) => table.id === Number(sourceTableId))?.number;
    const destinationTableNumber = tables.find((table) => table.id === Number(destinationTableId))?.number;

    return (
        <FullScreenModal
            isOpen={isOpen}
            onClose={submitting ? () => undefined : onClose}
            title={operation === 'TRANSFER' ? 'Cambiar consumo de mesa' : 'Consolidar cuentas de mesas'}
            subtitle={operation === 'TRANSFER'
                ? 'El traslado completo conserva productos, notas, modificadores y estado de cocina.'
                : 'Las órdenes origen se absorben en una cuenta principal. Si las mesas están unidas físicamente, seguirán ocupadas hasta separarlas o cerrar la operación.'}
            dirty={Boolean(sourceTableId || destinationTableId || sourceTableIds.length || reason.trim()) && !submitting}
            footer={({ requestClose }) => (
                <>
                    <Button variant="secondary" disabled={submitting} onClick={requestClose}>Cancelar</Button>
                    <Button variant="primary" disabled={!valid || submitting} loading={submitting} onClick={submit}>
                        {submitting ? 'Procesando…' : operation === 'TRANSFER' ? 'Cambiar mesa' : 'Consolidar cuentas'}
                    </Button>
                </>
            )}
        >
            <div className="table-operation-form">
                <FormSection
                    step={1}
                    title={operation === 'TRANSFER' ? 'Define el traslado' : 'Elige la cuenta principal'}
                    description={operation === 'TRANSFER' ? 'Selecciona origen, destino y alcance.' : 'Después marca las mesas que se unirán.'}
                >
                    {operation === 'TRANSFER' && sourceTableId && destinationTableId && (
                        <div className={`table-transfer-route mode-${transferMode.toLowerCase()}`} aria-label="Vista previa del cambio de mesa">
                            <div><small>Origen</small><strong>Mesa {sourceTableNumber}</strong><span>{transferMode === 'FULL' ? 'Se libera al completar' : 'Conserva el consumo restante'}</span></div>
                            <ArrowRight size={20} aria-hidden="true" className="table-transfer-route__arrow" />
                            <div><small>Destino</small><strong>Mesa {destinationTableNumber}</strong><span>{transferMode === 'FULL' ? 'Recibe toda la orden' : 'Recibe solo lo seleccionado'}</span></div>
                        </div>
                    )}
                    <FormGrid>
                        {operation === 'TRANSFER' && (
                            <Field label="Mesa origen" htmlFor="operation-source">
                                <AppSelect<string>
                                    inputId="operation-source"
                                    placeholder="Selecciona una mesa ocupada"
                                    options={sourceOptions}
                                    value={sourceTableId || null}
                                    onChange={(value) => {
                                        const nextId = value || '';
                                        setSourceTableId(nextId);
                                        if (nextId === destinationTableId) setDestinationTableId('');
                                    }}
                                />
                            </Field>
                        )}

                        <Field
                            label={operation === 'TRANSFER' ? 'Mesa destino' : 'Cuenta principal / mesa destino'}
                            htmlFor="operation-destination"
                            error={operation === 'TRANSFER' && sourceTableId && destinationOptions.length === 0
                                ? 'No hay otra mesa compatible disponible como destino.'
                                : undefined}
                        >
                            <AppSelect<string>
                                inputId="operation-destination"
                                placeholder={operation === 'TRANSFER' ? 'Selecciona la mesa destino' : 'Selecciona dónde quedará la cuenta'}
                                options={destinationOptions}
                                value={destinationTableId || null}
                                onChange={(value) => {
                                    const nextId = value || '';
                                    setDestinationTableId(nextId);
                                    setSourceTableIds((current) => current.filter((id) => id !== Number(nextId)));
                                }}
                            />
                        </Field>

                        {operation === 'TRANSFER' && (
                            <Field label="Orden a trasladar" htmlFor="operation-order" error={ordersError || undefined}>
                                <AppSelect<string>
                                    inputId="operation-order"
                                    placeholder={loadingOrders ? 'Cargando órdenes…' : 'Selecciona una orden'}
                                    options={orderOptions}
                                    value={orderId || null}
                                    isDisabled={!sourceTableId || loadingOrders}
                                    onChange={(value) => {
                                        setOrderId(value || '');
                                        setTransferQuantities({});
                                    }}
                                />
                            </Field>
                        )}
                    </FormGrid>
                </FormSection>

                {operation === 'TRANSFER' && selectedOrder && (
                    <FormSection step={2} title="Alcance del traslado">
                        <SegmentedControl<'FULL' | 'PARTIAL'>
                            ariaLabel="Alcance del traslado"
                            options={[
                                { value: 'FULL', label: 'Orden completa' },
                                { value: 'PARTIAL', label: 'Productos y cantidades' },
                            ]}
                            value={transferMode}
                            onChange={setTransferMode}
                        />
                        {transferMode === 'PARTIAL' && (
                            transferableItems.length === 0 ? (
                                <p className="table-operation-note" role="alert">La orden no tiene productos trasladables: los ya enviados a cocina se trasladan moviendo la orden completa.</p>
                            ) : (
                                <ul className="table-operation-items">
                                    {transferableItems.map((item) => {
                                        const quantity = transferQuantities[item.id] ?? 0;
                                        const name = item.menuItem?.name || `Producto #${item.menuItemId}`;
                                        return (
                                            <li key={item.id}>
                                                <span className="table-operation-items__name">
                                                    {name} <small>({formatNumber(item.quantity, 0)} disp.)</small>
                                                </span>
                                                <NumberInput
                                                    decimals={0}
                                                    min={0}
                                                    value={quantity}
                                                    aria-label={`Cantidad a trasladar de ${item.menuItem?.name || `producto ${item.menuItemId}`}`}
                                                    onChange={(value) => {
                                                        const next = Math.max(0, Math.min(item.quantity, Math.trunc(value ?? 0)));
                                                        setTransferQuantities((current) => ({ ...current, [item.id]: next }));
                                                    }}
                                                />
                                            </li>
                                        );
                                    })}
                                </ul>
                            )
                        )}
                    </FormSection>
                )}

                {operation === 'CONSOLIDATE' && (
                    <FormSection
                        step={2}
                        title="Mesas origen"
                        description={`${sourceTableIds.length} seleccionadas · ${consolidationSources.length} disponibles`}
                    >
                        <Input
                            type="search"
                            prefix={<Search size={16} aria-hidden="true" />}
                            value={sourceSearch}
                            onChange={(event) => setSourceSearch(event.target.value)}
                            placeholder="Buscar por mesa o salón"
                            aria-label="Buscar mesas origen"
                        />
                        {visibleConsolidationSources.length === 0 ? (
                            <p className="table-operation-note">No hay mesas ocupadas que coincidan con la búsqueda.</p>
                        ) : (
                            <div className="table-operation-checks">
                                {visibleConsolidationSources.map((table) => (
                                    <Checkbox
                                        key={table.id}
                                        className={sourceTableIds.includes(table.id) ? 'is-selected' : ''}
                                        checked={sourceTableIds.includes(table.id)}
                                        onChange={(event) => setSourceTableIds((current) => event.target.checked
                                            ? [...current, table.id]
                                            : current.filter((id) => id !== table.id))}
                                        label={<><strong>Mesa {table.number}</strong> <small>{table.location || 'Salón principal'}</small></>}
                                    />
                                ))}
                            </div>
                        )}
                        {sourceTableIds.length > 0 && (
                            <p className="table-consolidation-preview">
                                <Merge size={16} aria-hidden="true" />
                                <span><strong>{sourceTableIds.length + 1} cuentas → mesa principal</strong> · Los productos y totales quedarán en una sola orden.</span>
                            </p>
                        )}
                    </FormSection>
                )}

                <Field label="Motivo (opcional)" htmlFor="operation-reason">
                    <Textarea id="operation-reason" value={reason} maxLength={500} rows={3} onChange={(event) => setReason(event.target.value)} placeholder="Ej.: clientes se movieron a la terraza" />
                </Field>
            </div>
        </FullScreenModal>
    );
}
