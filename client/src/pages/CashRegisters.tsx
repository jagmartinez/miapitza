import { useState, useEffect, useCallback, useRef } from 'react';
import { getApiErrorMessage } from '../utils/apiError';
import { notifyError } from '../services/notify';
import { useAuth } from '../hooks/useAuth';
import { useConfirmDialog } from '../context/ConfirmContext';
import { useAppToast } from '../context/ToastContext';
import { hasAnyRole } from '../utils/authz';
import { useNavigate } from 'react-router-dom';
import { branchesAPI, cashRegistersAPI, cashShiftsAPI } from '../services/api';
import { Unlock, Eye, Plus } from 'lucide-react';
import type { Branch, CashRegister, CashShift } from '../types';
import { useCurrency } from '../hooks/useCurrency';
import { normalizePaged, usePagedQuery } from '../hooks/usePagedQuery';
import { formatLocalDateInput } from '../utils/dateInput';
import styles from './CashRegisters.module.css';
import openingStyles from './OpeningCountFields.module.css';
import { OpeningCountFields } from './OpeningCountFields';
import { buildOpeningCount, openingCountErrorMessage, openingCountTotal, type DenominationCounts } from '../utils/openingCount';
import {
    AppSelect, Badge, Button, DataTable, DateInput, Field, FormSection, FullScreenModal, IconButton, Input,
    PageContent, PageHeader, TableToolbar, Tabs, formatNumber, type Column,
} from '@/ui';

export default function CashRegisters() {
    const { user } = useAuth();
    const { confirm } = useConfirmDialog();
    const { error: showError, warning: showWarning } = useAppToast();
    const navigate = useNavigate();
    const { formatMoney, symbol } = useCurrency();
    const canCreateRegister = hasAnyRole(user, ['ADMIN', 'SUPERADMIN']);
    const [registers, setRegisters] = useState<CashRegister[]>([]);
    const [loading, setLoading] = useState(true);
    const [loadError, setLoadError] = useState<string | null>(null);
    const [viewTab, setViewTab] = useState<'registers' | 'history'>('registers');

    // Filters
    const [searchQuery, setSearchQuery] = useState('');
    const [startDate, setStartDate] = useState(() => {
        const d = new Date();
        d.setDate(d.getDate() - 7);
        return formatLocalDateInput(d);
    });
    const [endDate, setEndDate] = useState(() => {
        return formatLocalDateInput();
    });

    // Open Shift Modal
    const [isModalOpen, setIsModalOpen] = useState(false);
    const [selectedRegisterId, setSelectedRegisterId] = useState<number | null>(null);
    const [openBills, setOpenBills] = useState<DenominationCounts>({});
    const [openCoins, setOpenCoins] = useState<DenominationCounts>({});
    const openingTotal = openingCountTotal(openBills, openCoins);
    const openingRef = useRef(false);
    const [opening, setOpening] = useState(false);

    // Create Register Modal
    const [isCreateModalOpen, setIsCreateModalOpen] = useState(false);
    const [newRegisterName, setNewRegisterName] = useState('');
    const [newRegisterBranchId, setNewRegisterBranchId] = useState(() => user?.branchId ? String(user.branchId) : '');
    const [branches, setBranches] = useState<Branch[]>([]);
    const [activeTab, setActiveTab] = useState<'general' | 'configuracion'>('general');

    const loadRegisters = useCallback(async () => {
        try {
            setLoading(true);
            setLoadError(null);
            const res = await cashRegistersAPI.getAll();
            setRegisters(res.data.data);
        } catch (error) {
            setLoadError(getApiErrorMessage(error, 'No se pudieron cargar las cajas'));
            notifyError(error, 'No se pudieron cargar las cajas');
        } finally {
            setLoading(false);
        }
    }, []);

    useEffect(() => {
        if (user?.branchId) return;
        let cancelled = false;
        branchesAPI.getAll({ status: 'ACTIVE' })
            .then((response) => {
                if (cancelled) return;
                const rows = (response.data.data || []) as Branch[];
                setBranches(rows);
                if (rows.length === 1) setNewRegisterBranchId(String(rows[0].id));
            })
            .catch((error) => {
                if (!cancelled) showError(getApiErrorMessage(error, 'No se pudieron cargar las sucursales'));
            });
        return () => { cancelled = true; };
    }, [showError, user?.branchId]);

    // Historial de turnos: paginado, búsqueda (caja, cajero o #turno) y rango de fechas en el servidor.
    const shiftList = usePagedQuery<CashShift>(
        (params) => cashShiftsAPI.getAll(params).then((res) => normalizePaged<CashShift>(res.data)),
        {
            enabled: viewTab === 'history',
            filters: { startDate, endDate: endDate ? endDate + 'T23:59:59.999Z' : undefined },
        },
    );
    const { setSearch: setShiftSearch } = shiftList;

    useEffect(() => {
        if (viewTab === 'registers') loadRegisters();
    }, [viewTab, loadRegisters]);

    const handleCreateRegister = async (e: React.FormEvent) => {
        e.preventDefault();
        if (!canCreateRegister) {
            showWarning('Solo administradores pueden crear cajas registradoras.');
            return;
        }
        if (!newRegisterName.trim()) {
            showWarning('Indique el nombre de la caja.');
            return;
        }
        if (!user?.branchId && !newRegisterBranchId) {
            showWarning('Seleccione la sucursal de la caja.');
            setActiveTab('configuracion');
            return;
        }
        const payload: { name: string; branchId?: number } = { name: newRegisterName.trim() };
        if (user?.branchId) {
            payload.branchId = user.branchId;
        } else {
            payload.branchId = Number(newRegisterBranchId);
        }
        try {
            await cashRegistersAPI.create(payload);
            setIsCreateModalOpen(false);
            setNewRegisterName('');
            setNewRegisterBranchId(user?.branchId ? String(user.branchId) : '');
            loadRegisters();
        } catch (error) {
            console.error('Error creating register:', error);
            showError(getApiErrorMessage(error, 'Error al crear caja'));
        }
    };

    const handleOpenShiftClick = (e?: React.MouseEvent, registerId?: number | null) => {
        e?.stopPropagation();
        setSelectedRegisterId(registerId ?? null);
        setOpenBills({});
        setOpenCoins({});
        setIsModalOpen(true);
    };

    const confirmOpenShift = async (e?: React.FormEvent) => {
        e?.preventDefault();
        if (openingRef.current) return;
        if (!selectedRegisterId) {
            showWarning('Seleccione una caja para abrir el turno.');
            return;
        }
        if (openingTotal <= 0) {
            showWarning('Cuenta el fondo inicial con billetes y monedas para abrir el turno.');
            return;
        }

        openingRef.current = true;
        setOpening(true);
        try {
            const res = await cashShiftsAPI.open({
                cashRegisterId: selectedRegisterId,
                startAmount: openingTotal,
                openingCount: buildOpeningCount(openBills, openCoins),
            });
            setIsModalOpen(false);
            navigate(`/cash-shifts/${res.data.data.id}`);
        } catch (error: unknown) {
            const errData = typeof error === 'object' && error !== null && 'response' in error
                ? (error as { response?: { data?: { message?: string; code?: string; error?: { code?: string }; errors?: Array<{ message: string }> } } }).response?.data
                : undefined;
            const apiMsg = errData?.message;
            const countMsg = openingCountErrorMessage(errData?.code ?? errData?.error?.code, apiMsg);
            if (countMsg) {
                showError(countMsg);
                return;
            }
            const validationMsg = errData?.errors?.map((e) => e.message).join('. ');
            const errorMessage = (apiMsg && apiMsg !== 'Error de validación' ? apiMsg : validationMsg) || apiMsg || 'Error al abrir turno';
            if (errorMessage.includes('turno abierto') || errorMessage.includes('already has an open shift')) {
                const confirmNavigate = await confirm('Esta caja ya tiene un turno abierto. ¿Deseas ir al turno activo?', { title: 'Confirmar acción' });
                if (confirmNavigate && selectedRegisterId) {
                    handleViewActiveShift(undefined, selectedRegisterId);
                }
                setIsModalOpen(false);
            } else {
                showError(errorMessage);
            }
        } finally {
            openingRef.current = false;
            setOpening(false);
        }
    };

    // Enter en una cantidad pasa a la siguiente; nunca envía el formulario (solo el clic en "Abrir Turno").
    const handleCountEnter = (e: React.KeyboardEvent<HTMLFormElement>) => {
        if (e.key !== 'Enter' || !(e.target instanceof HTMLInputElement)) return;
        e.preventDefault();
        const inputs = Array.from(e.currentTarget.querySelectorAll<HTMLInputElement>('input'));
        inputs[inputs.indexOf(e.target) + 1]?.focus();
    };

    const handleViewActiveShift = async (e?: React.MouseEvent, registerId?: number) => {
        e?.stopPropagation();
        if (!registerId) return;
        try {
            const res = await cashRegistersAPI.getActiveShift(registerId);
            if (res.data.data) {
                navigate(`/cash-shifts/${res.data.data.id}`);
            } else {
                showError('No hay turno activo (error de sincronización)');
                loadRegisters();
            }
        } catch (error) {
            notifyError(error, 'No se pudo abrir el turno activo');
        }
    };

    const selectedRegister = selectedRegisterId
        ? registers.find((r) => r.id === selectedRegisterId)
        : null;

    const query = searchQuery.trim().toLowerCase();
    const filteredRegisters = registers.filter((r) =>
        r.name.toLowerCase().includes(query) ||
        (r.branch?.name || '').toLowerCase().includes(query)
    );


    const registerColumns: Column<CashRegister>[] = [
        { key: 'name', header: 'Caja', render: (r) => <strong>{r.name}</strong> },
        { key: 'branch', header: 'Sucursal', render: (r) => r.branch?.name || 'Sucursal Principal' },
        {
            key: 'status',
            header: 'Estado',
            type: 'status',
            render: (r) => <Badge tone={r.status === 'OPEN' ? 'success' : 'neutral'} dot>{r.status === 'OPEN' ? 'Abierta' : 'Cerrada'}</Badge>,
        },
        {
            key: 'actions',
            header: 'Acciones',
            type: 'actions',
            width: '100px',
            render: (r) => r.status === 'CLOSED' ? (
                <IconButton size="sm" icon={Unlock} tone="primary" label={`Abrir caja ${r.name}`} tooltip="Abrir caja" onClick={(e) => handleOpenShiftClick(e, r.id)} />
            ) : (
                <IconButton size="sm" icon={Eye} label={`Ver turno ${r.name}`} tooltip="Ver turno" onClick={(e) => void handleViewActiveShift(e, r.id)} />
            ),
        },
    ];

    const shiftColumns: Column<CashShift>[] = [
        { key: 'id', header: 'Turno', render: (s) => `#${s.id}` },
        { key: 'register', header: 'Caja', render: (s) => s.register?.name || s.cashRegister?.name || 'Caja' },
        { key: 'user', header: 'Cajero', render: (s) => s.user?.name || 'N/D' },
        {
            key: 'startDate',
            header: 'Inicio',
            type: 'date',
            render: (s) => `${new Date(s.startDate).toLocaleDateString('es-NI')} ${new Date(s.startDate).toLocaleTimeString('es-NI', { hour: '2-digit', minute: '2-digit' })}`,
        },
        {
            key: 'state',
            header: 'Estado',
            type: 'status',
            render: (s) => <Badge tone={s.endDate ? 'neutral' : 'success'} dot>{s.endDate ? 'Finalizado' : 'En Curso'}</Badge>,
        },
        { key: 'startAmount', header: 'Saldo Inicial', type: 'money', render: (s) => formatMoney(Number(s.startAmount)) },
        {
            key: 'difference',
            header: 'Diferencia',
            type: 'money',
            render: (s) => {
                if (!s.endDate || s.difference === undefined || s.difference === null) return 'N/D';
                const diff = Number(s.difference);
                if (!Number.isFinite(diff)) return 'N/D';
                return <span className={diff < 0 ? styles.loss : undefined}>{formatMoney(diff)}</span>;
            },
        },
    ];

    return (
        <PageContent>
            <PageHeader
                title="Cajas Registradoras"
                description={viewTab === 'registers'
                    ? `${formatNumber(registers.length, 0)} cajas registradas`
                    : (shiftList.loading || shiftList.error)
                        ? 'Turnos de caja'
                        : `${formatNumber(shiftList.total, 0)} turnos encontrados`}
                actions={viewTab === 'registers' && canCreateRegister ? (
                    <Button variant="primary" icon={Plus} onClick={() => {
                        setActiveTab('general');
                        setIsCreateModalOpen(true);
                    }}>
                        Nueva Caja
                    </Button>
                ) : undefined}
            />

            <Tabs
                ariaLabel="Vista de cajas"
                active={viewTab}
                onChange={(id) => setViewTab(id as 'registers' | 'history')}
                tabs={[
                    { id: 'registers', label: 'Cajas' },
                    { id: 'history', label: 'Historial' },
                ]}
            />

            <TableToolbar>
                <Input
                    type="search"
                    aria-label="Buscar"
                    placeholder={viewTab === 'registers' ? 'Buscar caja o sucursal...' : 'Buscar por caja o cajero...'}
                    value={searchQuery}
                    onChange={(e) => {
                        setSearchQuery(e.target.value);
                        setShiftSearch(e.target.value);
                    }}
                />
                {viewTab === 'history' && (
                    <>
                        <Field label="Desde" htmlFor="cash-from">
                            <DateInput id="cash-from" value={startDate} onChange={(e) => setStartDate(e.target.value)} />
                        </Field>
                        <Field label="Hasta" htmlFor="cash-to">
                            <DateInput id="cash-to" value={endDate} onChange={(e) => setEndDate(e.target.value)} />
                        </Field>
                    </>
                )}
            </TableToolbar>

            {viewTab === 'registers' ? (
                <DataTable<CashRegister>
                    ariaLabel="Cajas registradoras"
                    columns={registerColumns}
                    rows={filteredRegisters}
                    rowKey={(r) => r.id}
                    loading={loading}
                    defaultPageSize={25}
                    resetKey={searchQuery}
                    onRowClick={(r) => void (r.status === 'OPEN' ? handleViewActiveShift(undefined, r.id) : handleOpenShiftClick(undefined, r.id))}
                    error={loadError}
                    onRetry={() => void loadRegisters()}
                    empty="No se encontraron cajas registradas"
                />
            ) : (
                <DataTable<CashShift>
                    {...shiftList.tableProps}
                    ariaLabel="Historial de turnos de caja"
                    columns={shiftColumns}
                    rowKey={(s) => s.id}
                    onRowClick={(s) => navigate(`/cash-shifts/${s.id}`)}
                    empty="No se encontró actividad en el rango seleccionado"
                />
            )}

            <FullScreenModal
                isOpen={isModalOpen}
                onClose={() => setIsModalOpen(false)}
                title="Apertura de Caja"
                subtitle={selectedRegister ? `${selectedRegister.name}${selectedRegister.branch?.name ? ` · ${selectedRegister.branch.name}` : ''}` : undefined}
                footer={({ requestClose }) => (
                    <>
                        <Button variant="ghost" onClick={requestClose}>Cancelar</Button>
                        <Button variant="primary" type="submit" form="open-shift-form" disabled={openingTotal <= 0 || opening}>{opening ? 'Abriendo…' : 'Abrir Turno'}</Button>
                    </>
                )}
            >
                <form id="open-shift-form" onSubmit={(e) => void confirmOpenShift(e)} onKeyDown={handleCountEnter}>
                <FormSection title="Fondo inicial · billetaje" description="Cuenta el efectivo con el que abre la caja, billete por billete. El total es el fondo inicial.">
                    <OpeningCountFields
                        symbol={symbol}
                        bills={openBills}
                        coins={openCoins}
                        onBillsChange={setOpenBills}
                        onCoinsChange={setOpenCoins}
                        formatMoney={formatMoney}
                    />
                    {openingTotal <= 0 && (
                        <p role="status" className={openingStyles.reason}>
                            Ingresa la cantidad de billetes y monedas: el turno no se puede abrir con el fondo en cero.
                        </p>
                    )}
                </FormSection>
                </form>
            </FullScreenModal>

            <FullScreenModal
                isOpen={isCreateModalOpen}
                onClose={() => setIsCreateModalOpen(false)}
                title="Nueva Caja Registradora"
                tabs={[{ id: 'general', label: 'General' }, { id: 'configuracion', label: 'Configuración' }]}
                activeTab={activeTab}
                onTabChange={(id) => setActiveTab(id as 'general' | 'configuracion')}
                footer={({ requestClose }) => (
                    <>
                        <Button type="button" variant="ghost" onClick={requestClose}>Cancelar</Button>
                        <Button variant="primary" type="submit" form="create-register-form">Guardar Caja</Button>
                    </>
                )}
            >
                <form id="create-register-form" onSubmit={handleCreateRegister} noValidate>
                {activeTab === 'general' && (
                    <FormSection title="Identificación">
                        <Field label="Nombre de la Caja" htmlFor="register-name" required>
                            <Input id="register-name" type="text" value={newRegisterName} onChange={(e) => setNewRegisterName(e.target.value)} placeholder="Ej: Caja Barra..." autoFocus />
                        </Field>
                    </FormSection>
                )}
                {activeTab === 'configuracion' && (
                    <FormSection title="Ubicación">
                        {user?.branchId ? (
                            <Field label="Sucursal" htmlFor="register-branch">
                                <Input id="register-branch" type="text" value={user.branch?.name || `Sucursal #${user.branchId}`} disabled />
                            </Field>
                        ) : (
                            <Field label="Sucursal" htmlFor="register-branch-select" required>
                                <AppSelect<string>
                                    isClearable={false}
                                    inputId="register-branch-select"
                                    options={branches.map((branch) => ({ value: String(branch.id), label: branch.name }))}
                                    value={newRegisterBranchId || null}
                                    onChange={(value) => setNewRegisterBranchId(value ?? '')}
                                />
                            </Field>
                        )}
                    </FormSection>
                )}
                </form>
            </FullScreenModal>
        </PageContent>
    );
}
