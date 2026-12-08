import { useState } from 'react';
import { normalizePaged, usePagedQuery } from '../hooks/usePagedQuery';
import { getApiErrorMessage } from '../utils/apiError';
import api, { suppliersAPI } from '../services/api';
import { useAuth } from '../hooks/useAuth';
import { useConfirmDialog } from '../context/ConfirmContext';
import { useAppToast } from '../context/ToastContext';
import { hasAnyRole } from '../utils/authz';
import { Plus, Trash2, Truck, Search, History, Pencil, LineChart } from 'lucide-react';
import SupplierPriceIntelModal from '../components/suppliers/SupplierPriceIntelModal';
import type { Supplier } from '../types';
import styles from './catalog.module.css';
import {
    AppSelect, Badge, Button, DataTable, EmptyState, Field, FormGrid, FormSection, FullScreenModal, IconButton, Input,
    PageContent, PageHeader, TableToolbar, Textarea, type Column,
} from '@/ui';


const FIXED_SUPPLY_TYPES = [
    'Aceites y Especias', 'Carnes y Embutidos', 'Lácteos', 'Frutas y Verduras',
    'Vinos', 'Mariscos', 'Harinas y Sales', 'Panadería', 'Bebidas', 'Suministros'
];

export default function Suppliers() {
    const { user } = useAuth();
    const { confirm } = useConfirmDialog();
    const { error: showError } = useAppToast();
    /** Backend: POST/PUT /suppliers — SUPERADMIN | ADMIN */
    const canManageSupplier = hasAnyRole(user, ['SUPERADMIN', 'ADMIN', 'BODEGA']);
    /** Backend: DELETE /suppliers — SUPERADMIN only */
    const canDeleteSupplier = hasAnyRole(user, ['SUPERADMIN']);
    /** Backend: /suppliers/:id/price-history/(summary|export) — mismos roles que lectura de OC */
    const canViewPrices = hasAnyRole(user, ['SUPERADMIN', 'ADMIN', 'BODEGA', 'CHEF']);

    const [isModalOpen, setIsModalOpen] = useState(false);
    const [editingSupplier, setEditingSupplier] = useState<Supplier | null>(null);
    const [formData, setFormData] = useState({
        name: '',
        contact: '',
        phone: '',
        email: '',
        address: '',
        taxId: '',
        supplyType: ''
    });
    const [supplyTypeFilter, setSupplyTypeFilter] = useState<string | null>(null);
    const [saving, setSaving] = useState(false);

    // Búsqueda (nombre, contacto, tipo), filtro por tipo y paginación en el servidor.
    const list = usePagedQuery<Supplier>(
        // Las búsquedas no se guardan en la caché offline (una entrada por término).
        (params) => (params.q
            ? api.get('/suppliers', { params, skipOfflineCache: true })
            : suppliersAPI.getAll(params)
        ).then((res) => normalizePaged<Supplier>(res.data)),
        { filters: { supplyType: supplyTypeFilter } },
    );
    const searchTerm = list.search;
    const setSearchTerm = list.setSearch;
    const loadSuppliers = list.reload;

    // Análisis de precios: proveedor elegido o todos (null).
    const [priceIntel, setPriceIntel] = useState<{ open: boolean; supplier: { id: number; name: string } | null }>({ open: false, supplier: null });

    const handleOpenModal = (supplier?: Supplier) => {
        if (!canManageSupplier) return;
        if (supplier) {
            setEditingSupplier(supplier);
            setFormData({
                name: supplier.name,
                contact: supplier.contact || '',
                phone: supplier.phone || '',
                email: supplier.email || '',
                address: supplier.address || '',
                taxId: supplier.taxId || '',
                supplyType: supplier.supplyType || ''
            });
        } else {
            setEditingSupplier(null);
            setFormData({
                name: '',
                contact: '',
                phone: '',
                email: '',
                address: '',
                taxId: '',
                supplyType: ''
            });
        }
        setIsModalOpen(true);
    };

    const handleSubmit = async (e: React.FormEvent) => {
        e.preventDefault();
        if (!canManageSupplier) return;
        setSaving(true);
        try {
            if (editingSupplier) {
                await suppliersAPI.update(editingSupplier.id, formData);
            } else {
                await suppliersAPI.create(formData);
            }
            setIsModalOpen(false);
            loadSuppliers();
        } catch (error) {
            console.error('Error saving supplier:', error);
            showError(getApiErrorMessage(error, 'Error al guardar proveedor'));
        } finally {
            setSaving(false);
        }
    };

    const handleDelete = async (id: number) => {
        if (!canDeleteSupplier) return;
        if (!(await confirm('¿Estás seguro de eliminar este proveedor?', { title: 'Confirmar acción' }))) return;
        try {
            await suppliersAPI.delete(id);
            loadSuppliers();
        } catch (error) {
            console.error('Error deleting supplier:', error);
            showError(getApiErrorMessage(error, 'Error al eliminar proveedor'));
        }
    };

    const columns: Column<Supplier>[] = [
        {
            key: 'name',
            header: 'Proveedor',
            render: (s) => (
                <div className={styles.cellStack}>
                    <span className={styles.cellTitle}>{s.name}</span>
                    {s.taxId && <span className={styles.muted}>RUC/NIT: {s.taxId}</span>}
                </div>
            )
        },
        { key: 'type', header: 'Tipo', type: 'status', render: (s) => s.supplyType ? <Badge>{s.supplyType}</Badge> : '—' },
        { key: 'contact', header: 'Contacto', accessor: (s) => s.contact || '—' },
        { key: 'phone', header: 'Teléfono', accessor: (s) => s.phone || '—' },
        { key: 'email', header: 'Email', accessor: (s) => s.email || '—', hideBelow: 'lg' },
        {
            key: 'actions',
            header: 'Acciones',
            type: 'actions',
            width: '136px',
            render: (s) => (
                <div className={styles.rowActions}>
                    {canManageSupplier && <IconButton size="sm" icon={Pencil} tooltip="Editar" label={`Editar ${s.name}`} onClick={() => handleOpenModal(s)} />}
                    {canViewPrices && <IconButton size="sm" icon={History} tooltip="Historial de precios" label={`Historial de precios de ${s.name}`} onClick={() => setPriceIntel({ open: true, supplier: { id: s.id, name: s.name } })} />}
                    {canDeleteSupplier && <IconButton size="sm" icon={Trash2} tone="danger" tooltip="Eliminar" label={`Eliminar ${s.name}`} onClick={() => handleDelete(s.id)} />}
                </div>
            )
        }
    ] as Column<Supplier>[];

    return (
        <PageContent>
            <PageHeader
                title="Proveedores"
                description="Proveedores, contactos e historial de precios de compra."
                actions={canManageSupplier || canViewPrices ? (
                    <>
                        {canViewPrices && (
                            <Button icon={LineChart} onClick={() => setPriceIntel({ open: true, supplier: null })}>
                                Análisis de precios
                            </Button>
                        )}
                        {canManageSupplier && (
                            <Button variant="primary" icon={Plus} onClick={() => handleOpenModal()}>
                                Nuevo proveedor
                            </Button>
                        )}
                    </>
                ) : undefined}
            />

            <TableToolbar>
                <Input
                    type="search"
                    aria-label="Buscar proveedor"
                    placeholder="Buscar por nombre, contacto o tipo"
                    prefix={<Search size={14} aria-hidden="true" />}
                    value={searchTerm}
                    onChange={(e) => setSearchTerm(e.target.value)}
                />
                <AppSelect
                    options={FIXED_SUPPLY_TYPES.map(type => ({ value: type, label: type }))}
                    value={supplyTypeFilter}
                    onChange={(v) => setSupplyTypeFilter(v)}
                    placeholder="Todos los tipos"
                    isClearable
                    aria-label="Filtrar por tipo de suministro"
                />
            </TableToolbar>

            <DataTable<Supplier>
                ariaLabel="Listado de proveedores"
                {...list.tableProps}
                error={list.error ? 'No se pudieron cargar los proveedores' : null}
                rowKey={(s) => s.id}
                columns={columns}
                onRowClick={canManageSupplier ? (s) => handleOpenModal(s) : undefined}
                empty={(
                    <EmptyState
                        icon={Truck}
                        title={searchTerm.trim() || supplyTypeFilter ? 'No se encontraron proveedores' : 'No hay proveedores registrados'}
                        action={searchTerm || supplyTypeFilter ? (
                            <Button onClick={() => { setSearchTerm(''); setSupplyTypeFilter(null); }}>Limpiar filtros</Button>
                        ) : undefined}
                    />
                )}
            />

            <FullScreenModal
                isOpen={isModalOpen}
                onClose={() => setIsModalOpen(false)}
                title={editingSupplier ? 'Editar proveedor' : 'Nuevo proveedor'}
                breadcrumb={['Compras', 'Proveedores']}
                footer={({ requestClose }) => (
                    <>
                        <Button onClick={requestClose}>Cancelar</Button>
                        <Button variant="primary" type="submit" form="supplier-form" loading={saving}>
                            {editingSupplier ? 'Guardar cambios' : 'Guardar proveedor'}
                        </Button>
                    </>
                )}
            >
                <form id="supplier-form" onSubmit={handleSubmit} className={styles.stack}>
                    <FormSection step={1} title="Empresa" description="Razón social, identificación fiscal y tipo de suministro.">
                        <FormGrid>
                            <Field label="Nombre de la empresa" htmlFor="supplier-name" required>
                                <Input id="supplier-name" value={formData.name}
                                    onChange={(e) => setFormData({ ...formData, name: e.target.value })}
                                    required placeholder="Ej: Distribuidora Central S.A." />
                            </Field>
                            <Field label="RUC / NIT (opcional)" htmlFor="supplier-tax-id">
                                <Input id="supplier-tax-id" value={formData.taxId}
                                    onChange={(e) => setFormData({ ...formData, taxId: e.target.value })}
                                    placeholder="Ej: J031000000123" />
                            </Field>
                            <Field label="Tipo de suministro" htmlFor="supplier-supply-type">
                                <AppSelect
                                    inputId="supplier-supply-type"
                                    options={FIXED_SUPPLY_TYPES.map(type => ({ value: type, label: type }))}
                                    value={formData.supplyType || null}
                                    onChange={(v) => setFormData({ ...formData, supplyType: v ?? '' })}
                                    placeholder="Seleccionar tipo"
                                />
                            </Field>
                        </FormGrid>
                    </FormSection>

                    <FormSection step={2} title="Contacto" description="Persona y medios para pedidos y cobros.">
                        <FormGrid>
                            <Field label="Nombre del contacto" htmlFor="supplier-contact">
                                <Input id="supplier-contact" value={formData.contact}
                                    onChange={(e) => setFormData({ ...formData, contact: e.target.value })}
                                    placeholder="Ej: Juan Pérez" />
                            </Field>
                            <Field label="Teléfono" htmlFor="supplier-phone">
                                <Input id="supplier-phone" type="tel" value={formData.phone}
                                    onChange={(e) => setFormData({ ...formData, phone: e.target.value })}
                                    placeholder="Ej: +505 8888 8888" />
                            </Field>
                            <Field label="Email" htmlFor="supplier-email">
                                <Input id="supplier-email" type="email" value={formData.email}
                                    onChange={(e) => setFormData({ ...formData, email: e.target.value })}
                                    placeholder="Ej: contacto@empresa.com" />
                            </Field>
                        </FormGrid>
                    </FormSection>

                    <FormSection step={3} title="Ubicación">
                        <Field label="Dirección completa" htmlFor="supplier-address">
                            <Textarea
                                id="supplier-address"
                                rows={3}
                                value={formData.address}
                                onChange={(e) => setFormData({ ...formData, address: e.target.value })}
                                placeholder="Calle, ciudad, puntos de referencia..."
                            />
                        </Field>
                    </FormSection>
                </form>
            </FullScreenModal>

            <SupplierPriceIntelModal
                isOpen={priceIntel.open}
                supplier={priceIntel.supplier}
                onClose={() => setPriceIntel({ open: false, supplier: null })}
            />
        </PageContent>
    );
}
