import React, { useState, useEffect, useCallback, useContext, useMemo } from 'react';
import { AuthContext } from '../context/auth-context';
import type { User } from '../types';
import api from '../services/api';
import { usePagedQuery } from '../hooks/usePagedQuery';
import { fetchBankDepositsPage, fetchPendingReconciliationsPage } from '../services/adminPaged';
import type { CurrencySettings } from '../utils/currency';
import { formatLocalDateInput } from '../utils/dateInput';
import {
    AppSelect, Badge, Button, Checkbox, DataTable, DateInput, EmptyState, Field, FormGrid, FormSection, FullScreenModal, IconButton, Input,
    LoadErrorState, NumberInput, PageContent, PageHeader, SegmentedControl, TableToolbar, Tabs, Textarea, formatMoney,
    type Column,
} from '@/ui';
import { ToastContainer } from '../components/Toast';
import { useToast } from '../hooks/useToast';
import { useConfirmDialog } from '../context/ConfirmContext';
import { Ban, CheckCircle2, Plus, RefreshCw } from 'lucide-react';
import styles from './BankReconciliation.module.css';
import { getApiErrorMessage } from '../utils/apiError';
import {
    bankReconciliationApi, fileToBase64,
    type BankAccountOption, type MatchedGroup, type MatchPayload, type PeriodRef, type StatementLine, type Suggestion, type Workspace,
} from '../components/bank/bankReconciliationApi';
import { MONTHS, sumMoney, unmatchedLines } from '../components/bank/bankMath';
import { BankPendingTab } from '../components/bank/BankPendingTab';
import { BankMatchedTab } from '../components/bank/BankMatchedTab';
import { BankSummaryTab } from '../components/bank/BankSummaryTab';
import { BankPaymentAccountsModal } from '../components/bank/BankPaymentAccountsModal';

function errorMessage(error: unknown): string {
    return getApiErrorMessage(error);
}

/** Turno de caja cerrado sin depósito (GET /advanced/reconciliation/pending). */
interface PendingShift {
    shiftId: number;
    date: string;
    cashRegister: string;
    user: string;
    startAmount: number;
    endAmount: number;
    expectedCash?: number;
    cashVariance?: number;
    closingDifference?: number;
    status: string;
}

interface BankDeposit {
    id: number;
    date: string;
    amount: number | string;
    bankAccount: string;
    reference: string;
    status: 'ACTIVE' | 'REVERSED';
    createdBy: { name: string };
    reversedBy?: { name: string } | null;
    reversalReason?: string | null;
    shifts: Array<{ shiftId: number }>;
}

type TabKey = 'pending' | 'matched' | 'deposits' | 'summary';
type DepositView = 'deposits' | 'shifts';

const ACCOUNT_KEY = 'bankRecon.account';
const storage = {
    get(key: string): string | null {
        try { return window.localStorage.getItem(key); } catch { return null; }
    },
    set(key: string, value: string) {
        try { window.localStorage.setItem(key, value); } catch { /* opcional */ }
    },
    getSession(key: string): string | null {
        try { return window.sessionStorage.getItem(key); } catch { return null; }
    },
    setSession(key: string, value: string | null) {
        try {
            if (value === null) window.sessionStorage.removeItem(key);
            else window.sessionStorage.setItem(key, value);
        } catch { /* opcional */ }
    },
};

/** Asignar métodos de cobro a cuentas afecta a toda la empresa: ADMIN/SUPERADMIN sin sucursal fija. */
function isCompanyAdmin(user: User | null | undefined): boolean {
    if (!user || (user.branchId !== null && user.branchId !== undefined)) return false;
    const names = [user.role?.name, ...(user.roles ?? []).map((r) => r.name), ...(user.userRoles ?? []).map((r) => r.role.name)];
    return names.some((n) => n === 'ADMIN' || n === 'SUPERADMIN');
}

/** Total y saldo del banco guardados en la sesión; `undefined` = nunca escrito. */
function readTotals(raw: string | null): { bankTotal?: number | null; bankBalance?: number | null } {
    try {
        const parsed = JSON.parse(raw ?? '{}') as Record<string, unknown>;
        const pick = (v: unknown) => (v === null ? null : typeof v === 'number' && Number.isFinite(v) ? v : undefined);
        return { bankTotal: pick(parsed.bankTotal), bankBalance: pick(parsed.bankBalance) };
    } catch {
        return {};
    }
}

const BankReconciliation: React.FC = () => {
    const { toasts, removeToast, success: showSuccess, error: showError } = useToast();
    const { confirm } = useConfirmDialog();
    const canConfigurePayments = isCompanyAdmin(useContext(AuthContext)?.user);
    const now = new Date();
    const [activeTab, setActiveTab] = useState<TabKey>('pending');
    const [depositView, setDepositView] = useState<DepositView>('deposits');
    const [accounts, setAccounts] = useState<BankAccountOption[]>([]);
    const [account, setAccount] = useState<string | null>(() => storage.get(ACCOUNT_KEY));
    const [year, setYear] = useState(now.getFullYear());
    const [month, setMonth] = useState(now.getMonth() + 1);
    const [workspace, setWorkspace] = useState<Workspace | null>(null);
    const [workspaceError, setWorkspaceError] = useState<string | null>(null);
    const [lines, setLines] = useState<StatementLine[]>([]);
    const [suggestions, setSuggestions] = useState<Suggestion[]>([]);
    const [dateWindowDays, setDateWindowDays] = useState(3);
    const [bankTotal, setBankTotal] = useState<number | null>(null);
    const [bankBalance, setBankBalance] = useState<number | null>(null);
    const [isCloseOpen, setIsCloseOpen] = useState(false);
    const [closeNotes, setCloseNotes] = useState('');
    const [isReopenOpen, setIsReopenOpen] = useState(false);
    const [reopenReason, setReopenReason] = useState('');
    const [isPaymentAccountsOpen, setIsPaymentAccountsOpen] = useState(false);

    const pendingShifts = usePagedQuery<PendingShift>(fetchPendingReconciliationsPage);
    const shifts = pendingShifts.items;
    const depositsList = usePagedQuery<BankDeposit>(fetchBankDepositsPage, { enabled: activeTab === 'deposits' });
    const [selectedShifts, setSelectedShifts] = useState<number[]>([]);
    const [isDepositOpen, setIsDepositOpen] = useState(false);
    const [loading, setLoading] = useState(false);
    const [settings, setSettings] = useState<CurrencySettings>({});
    const [reverseTarget, setReverseTarget] = useState<BankDeposit | null>(null);
    const [reverseReason, setReverseReason] = useState('');
    const [isReconcileOpen, setIsReconcileOpen] = useState(false);
    const [reconcileReference, setReconcileReference] = useState('');

    const [depositForm, setDepositForm] = useState({
        date: formatLocalDateInput(),
        amount: '',
        bankAccount: '',
        reference: '',
        notes: ''
    });

    const period: PeriodRef | null = useMemo(() => (account ? { bankAccount: account, year, month } : null), [account, year, month]);
    const linesKey = period ? `bankRecon.lines:${period.bankAccount}:${period.year}-${period.month}` : null;
    const totalsKey = period ? `bankRecon.totals:${period.bankAccount}:${period.year}-${period.month}` : null;

    const loadSettings = useCallback(async () => {
        try {
            const response = await api.get('/settings');
            setSettings(response.data.data || {});
        } catch (error) {
            console.error('Error loading settings:', error);
            showError(getApiErrorMessage(error, 'No se pudo cargar la configuración monetaria (verifique los importes antes de conciliar)'));
        }
    }, [showError]);

    const loadAccounts = useCallback(async () => {
        try {
            const list = await bankReconciliationApi.accounts();
            setAccounts(list);
            setAccount((cur) => cur ?? list[0]?.bankAccount ?? null);
        } catch (error) {
            showError('No se pudieron cargar las cuentas bancarias: ' + errorMessage(error));
        }
    }, [showError]);

    const loadWorkspace = useCallback(async () => {
        if (!period) { setWorkspace(null); return; }
        setLoading(true);
        setWorkspaceError(null);
        try {
            setWorkspace(await bankReconciliationApi.workspace(period));
        } catch (error) {
            const message = 'No se pudo cargar la conciliación: ' + errorMessage(error);
            setWorkspaceError(message);
            setWorkspace(null);
        } finally {
            setLoading(false);
        }
    }, [period]);

    useEffect(() => { void loadSettings(); void loadAccounts(); }, [loadSettings, loadAccounts]);
    useEffect(() => { void loadWorkspace(); }, [loadWorkspace]);

    // Líneas importadas, total y saldo del banco: se conservan por cuenta/período durante la sesión del navegador.
    useEffect(() => {
        setSuggestions([]);
        if (!linesKey || !totalsKey) { setLines([]); setBankTotal(null); setBankBalance(null); return; }
        let restored: StatementLine[] = [];
        try { restored = JSON.parse(storage.getSession(linesKey) ?? '[]') as StatementLine[]; } catch { restored = []; }
        if (!Array.isArray(restored)) restored = [];
        const totals = readTotals(storage.getSession(totalsKey));
        setLines(restored);
        // Un total escrito a mano tiene prioridad sobre la suma de lo importado.
        setBankTotal(totals.bankTotal !== undefined ? totals.bankTotal : restored.length ? sumMoney(restored.map((l) => l.amount)) : null);
        setBankBalance(totals.bankBalance ?? null);
    }, [linesKey, totalsKey]);

    const persistLines = (next: StatementLine[]) => {
        setLines(next);
        if (linesKey) storage.setSession(linesKey, next.length ? JSON.stringify(next) : null);
    };

    const persistTotals = (next: { bankTotal?: number | null; bankBalance?: number | null }) => {
        if (!totalsKey) return;
        storage.setSession(totalsKey, JSON.stringify({ ...readTotals(storage.getSession(totalsKey)), ...next }));
    };
    const changeBankTotal = (value: number | null) => { setBankTotal(value); persistTotals({ bankTotal: value }); };
    const changeBankBalance = (value: number | null) => { setBankBalance(value); persistTotals({ bankBalance: value }); };

    const chooseAccount = (value: string | null) => {
        setAccount(value);
        if (value) storage.set(ACCOUNT_KEY, value);
    };

    const symbol = settings.currency_symbol || 'C$';
    const money = (value: unknown) => formatMoney(value, symbol);
    const closed = Boolean(workspace?.closed);
    const openLines = useMemo(() => unmatchedLines(lines, workspace?.matched ?? []), [lines, workspace?.matched]);
    const importedTotal = lines.length ? sumMoney(lines.map((l) => l.amount)) : null;

    // ---------------------------------------------------------- conciliación bancaria

    const handleImport = async (file: File) => {
        if (!period) return;
        if (file.size > 700 * 1024) { showError('El archivo supera 700 KB; exporta solo el mes a conciliar'); return; }
        setLoading(true);
        try {
            const parsed = await bankReconciliationApi.parseStatement(file.name, await fileToBase64(file));
            persistLines(parsed.lines);
            changeBankTotal(parsed.lines.length ? sumMoney(parsed.lines.map((l) => l.amount)) : null);
            setSuggestions([]);
            showSuccess(`${parsed.lines.length} línea(s) importadas${parsed.skipped ? `, ${parsed.skipped} omitida(s)` : ''}`);
        } catch (error) {
            showError('No se pudo leer el estado de cuenta: ' + errorMessage(error));
        } finally {
            setLoading(false);
        }
    };

    const handleSuggest = async () => {
        if (!period) return;
        setLoading(true);
        try {
            const result = await bankReconciliationApi.suggest(period, openLines, dateWindowDays);
            setSuggestions(result);
            if (result.length === 0) showError('No se encontraron coincidencias por monto y fecha; concilia manualmente.');
        } catch (error) {
            showError('No se pudieron calcular sugerencias: ' + errorMessage(error));
        } finally {
            setLoading(false);
        }
    };

    const handleMatch = async (matches: MatchPayload[]) => {
        if (!period) return false;
        setLoading(true);
        try {
            const result = await bankReconciliationApi.match(period, matches);
            showSuccess(`${result.matched} movimiento(s) conciliado(s)`);
            await loadWorkspace();
            return true;
        } catch (error) {
            showError('No se pudo conciliar: ' + errorMessage(error));
            return false;
        } finally {
            setLoading(false);
        }
    };

    const handleUndo = async (group: MatchedGroup) => {
        if (!period) return;
        const ok = await confirm(`Se deshará la conciliación de ${group.items.length} movimiento(s) por ${money(group.systemAmount)}; volverán a Pendientes.`, {
            title: 'Deshacer conciliación', confirmText: 'Deshacer', variant: 'warning',
        });
        if (!ok) return;
        setLoading(true);
        try {
            await bankReconciliationApi.unmatch(period, group.group);
            showSuccess('Conciliación deshecha');
            await loadWorkspace();
        } catch (error) {
            showError('No se pudo deshacer: ' + errorMessage(error));
        } finally {
            setLoading(false);
        }
    };

    const handleExport = async (format: 'xlsx' | 'pdf') => {
        if (!period) return;
        setLoading(true);
        try {
            await bankReconciliationApi.exportReport(period, format, { bankTotal, bankBalance, bankOnlyLines: openLines, statementImported: lines.length > 0 });
        } catch (error) {
            showError('No se pudo exportar el reporte: ' + errorMessage(error));
        } finally {
            setLoading(false);
        }
    };

    const handleClosePeriod = async (e: React.FormEvent) => {
        e.preventDefault();
        if (!period) return;
        setLoading(true);
        try {
            await bankReconciliationApi.close(period, { bankTotal, bankBalance, notes: closeNotes, bankOnlyLines: openLines, statementImported: lines.length > 0 });
            showSuccess(`Período ${MONTHS[month - 1]} ${year} cerrado`);
            setIsCloseOpen(false);
            setCloseNotes('');
            await loadWorkspace();
        } catch (error) {
            showError('No se pudo cerrar el período: ' + errorMessage(error));
        } finally {
            setLoading(false);
        }
    };

    const handleReopen = async (e: React.FormEvent) => {
        e.preventDefault();
        if (!period || !reopenReason.trim()) return;
        setLoading(true);
        try {
            await bankReconciliationApi.reopen(period, reopenReason.trim());
            showSuccess('Período reabierto');
            setIsReopenOpen(false);
            setReopenReason('');
            await loadWorkspace();
        } catch (error) {
            showError('No se pudo reabrir el período: ' + errorMessage(error));
        } finally {
            setLoading(false);
        }
    };

    // ---------------------------------------------------------- depósitos de caja

    const handleRecordDeposit = async (e: React.FormEvent) => {
        e.preventDefault();
        if (!(parseFloat(depositForm.amount) > 0)) {
            showError('El monto del depósito debe ser mayor a 0');
            return;
        }
        setLoading(true);
        try {
            await api.post('/advanced/reconciliation/deposit', {
                date: new Date(depositForm.date),
                amount: parseFloat(depositForm.amount),
                bankAccount: depositForm.bankAccount,
                reference: depositForm.reference,
                notes: depositForm.notes,
                shiftIds: selectedShifts
            });
            showSuccess('Depósito registrado exitosamente');
            setIsDepositOpen(false);
            setDepositForm({ date: formatLocalDateInput(), amount: '', bankAccount: '', reference: '', notes: '' });
            setSelectedShifts([]);
            void pendingShifts.reload();
            void depositsList.reload();
            void loadAccounts();
            void loadWorkspace();
        } catch (error: unknown) {
            showError('Error al registrar depósito: ' + errorMessage(error));
        } finally {
            setLoading(false);
        }
    };

    const handleReverseDeposit = async (e: React.FormEvent) => {
        e.preventDefault();
        const reason = reverseReason.trim();
        if (!reverseTarget || !reason) return;
        setLoading(true);
        try {
            await api.post(`/advanced/reconciliation/deposit/${reverseTarget.id}/reverse`, { reason });
            showSuccess('Depósito revertido; sus turnos vuelven a estar pendientes');
            setReverseTarget(null);
            setReverseReason('');
            void depositsList.reload();
            void pendingShifts.reload();
            void loadWorkspace();
        } catch (error: unknown) {
            showError('Error al revertir depósito: ' + errorMessage(error));
        } finally {
            setLoading(false);
        }
    };

    const handleMarkAsReconciled = async (e: React.FormEvent) => {
        e.preventDefault();
        if (selectedShifts.length === 0) {
            showError('Seleccione al menos un turno para conciliar');
            return;
        }
        const reference = reconcileReference.trim();
        if (!reference) return;
        setLoading(true);
        try {
            await api.post('/advanced/reconciliation/mark-reconciled', { shiftIds: selectedShifts, depositReference: reference });
            showSuccess(`${selectedShifts.length} turno(s) asociados al depósito ${reference}`);
            setSelectedShifts([]);
            setIsReconcileOpen(false);
            setReconcileReference('');
            void pendingShifts.reload();
            void depositsList.reload();
        } catch (error: unknown) {
            showError('Error al asociar turnos: ' + errorMessage(error));
        } finally {
            setLoading(false);
        }
    };

    const toggleShiftSelection = (shiftId: number) => {
        setSelectedShifts((prev) => prev.includes(shiftId) ? prev.filter((id) => id !== shiftId) : [...prev, shiftId]);
    };

    const offPageSelected = selectedShifts.filter((id) => !shifts.some((p) => p.shiftId === id));
    const allSelected = shifts.length > 0 && shifts.every((p) => selectedShifts.includes(p.shiftId));

    const shiftColumns: Column<PendingShift>[] = [
        {
            key: 'select',
            header: (
                <Checkbox
                    aria-label="Seleccionar todos los turnos"
                    checked={allSelected}
                    onChange={(e) => setSelectedShifts((prev) => {
                        const pageIds = shifts.map((p) => p.shiftId);
                        return e.target.checked ? Array.from(new Set([...prev, ...pageIds])) : prev.filter((id) => !pageIds.includes(id));
                    })}
                    label=""
                />
            ),
            width: '3rem',
            render: (shift) => (
                <Checkbox
                    aria-label={`Seleccionar turno ${shift.shiftId}`}
                    checked={selectedShifts.includes(shift.shiftId)}
                    onChange={() => toggleShiftSelection(shift.shiftId)}
                    label=""
                />
            ),
        },
        { key: 'date', header: 'Fecha', type: 'date' },
        { key: 'cashRegister', header: 'Caja' },
        { key: 'user', header: 'Usuario', hideBelow: 'md' },
        { key: 'expectedCash', header: `Esperado (${symbol})`, type: 'money', hideBelow: 'lg' },
        { key: 'endAmount', header: `Contado (${symbol})`, type: 'money' },
        { key: 'cashVariance', header: `Diferencia (${symbol})`, type: 'money', accessor: (s) => s.cashVariance ?? s.closingDifference ?? 0 },
        {
            key: 'status', header: 'Estado', type: 'status',
            render: (shift) => (
                <Badge tone={shift.status === 'BALANCED' ? 'success' : 'warning'} dot>
                    {shift.status === 'BALANCED' ? 'Cuadrado' : shift.status === 'SURPLUS' ? 'Sobrante' : 'Faltante'}
                </Badge>
            ),
        },
    ];

    const depositColumns: Column<BankDeposit>[] = [
        { key: 'date', header: 'Fecha', type: 'date' },
        { key: 'reference', header: 'Referencia' },
        { key: 'bankAccount', header: 'Cuenta', hideBelow: 'md' },
        { key: 'amount', header: `Monto (${symbol})`, type: 'money', accessor: (d) => Number(d.amount) },
        { key: 'shifts', header: 'Turnos', type: 'number', decimals: 0, hideBelow: 'lg', accessor: (d) => d.shifts.length },
        {
            key: 'status', header: 'Estado', type: 'status',
            render: (d) => <Badge tone={d.status === 'ACTIVE' ? 'success' : 'warning'} dot>{d.status === 'ACTIVE' ? 'Activo' : 'Revertido'}</Badge>,
        },
        {
            key: 'actions', header: 'Acciones', width: '100px', type: 'actions',
            render: (d) => (
                <span className={styles.rowActions}>
                    {d.status === 'ACTIVE' && (
                        <IconButton
                            icon={Ban} size="sm" tone="danger" tooltip="Anular" label="Revertir depósito" disabled={loading}
                            onClick={() => { setReverseReason(''); setReverseTarget(d); }}
                        />
                    )}
                    {d.status === 'REVERSED' && d.reversalReason && (
                        <span className={styles.muted} title={d.reversalReason}>Reverso registrado</span>
                    )}
                </span>
            ),
        },
    ];

    const accountOptions = useMemo(() => {
        const list = accounts.map((a) => ({ value: a.bankAccount, label: a.bankAccount, description: a.deposits ? `${a.deposits} depósito(s)` : undefined }));
        if (account && !list.some((o) => o.value === account)) list.unshift({ value: account, label: account, description: undefined });
        return list;
    }, [accounts, account]);
    const monthOptions = MONTHS.map((label, i) => ({ value: i + 1, label }));
    const yearOptions = Array.from({ length: 6 }, (_, i) => now.getFullYear() - i).map((y) => ({ value: y, label: String(y) }));

    const tabs = [
        { id: 'pending', label: 'Pendientes', badge: workspace ? workspace.pending.length : undefined },
        { id: 'matched', label: 'Conciliados', badge: workspace ? workspace.matched.length : undefined },
        { id: 'deposits', label: 'Depósitos', badge: pendingShifts.error ? undefined : pendingShifts.total || undefined },
        { id: 'summary', label: 'Resumen' },
    ];

    const depositDirty = Boolean(depositForm.amount || depositForm.bankAccount || depositForm.reference || depositForm.notes || selectedShifts.length > 0);
    const needsAccount = !period && activeTab !== 'deposits';

    return (
        <PageContent>
            <ToastContainer toasts={toasts} onRemove={removeToast} />

            <PageHeader
                title="Conciliación Bancaria"
                description="Concilia cobros con tarjeta, transferencias y depósitos de caja contra el estado de cuenta, por cuenta y mes"
                actions={(
                    <Button variant="primary" icon={Plus} onClick={() => { setDepositForm((f) => ({ ...f, bankAccount: f.bankAccount || account || '' })); setIsDepositOpen(true); }}>
                        Registrar depósito
                    </Button>
                )}
            />

            <TableToolbar
                actions={(
                    <Button icon={RefreshCw} onClick={() => void loadWorkspace()} disabled={loading || !period} loading={loading}>Actualizar</Button>
                )}
            >
                <Field label="Cuenta bancaria" htmlFor="bank-account">
                    <AppSelect<string>
                        kind="creatable"
                        inputId="bank-account"
                        options={accountOptions}
                        value={account}
                        onChange={chooseAccount}
                        onCreate={(label) => chooseAccount(label.trim() || null)}
                        placeholder="Selecciona o escribe la cuenta"
                        noOptionsText="Escribe el nombre de la cuenta"
                    />
                </Field>
                <Field label="Mes" htmlFor="bank-month">
                    <AppSelect<number> inputId="bank-month" options={monthOptions} value={month} onChange={(v) => v && setMonth(v)} isSearchable={false} />
                </Field>
                <Field label="Año" htmlFor="bank-year">
                    <AppSelect<number> inputId="bank-year" options={yearOptions} value={year} onChange={(v) => v && setYear(v)} isSearchable={false} />
                </Field>
                {workspace && (
                    <p className={styles.summary} role="status">
                        <Badge tone={closed ? 'success' : 'primary'} dot>{closed ? 'Período cerrado' : 'Período abierto'}</Badge>
                        <span>{workspace.summary.reconciledPercent}% conciliado · {money(workspace.summary.inTransit)} en tránsito</span>
                    </p>
                )}
            </TableToolbar>

            <Tabs ariaLabel="Secciones de conciliación" tabs={tabs} active={activeTab} onChange={(id) => setActiveTab(id as TabKey)} />

            {needsAccount && (
                <EmptyState title="Selecciona o escribe la cuenta bancaria a conciliar." />
            )}
            {!needsAccount && activeTab !== 'deposits' && workspaceError && (
                <LoadErrorState message={workspaceError} onRetry={() => void loadWorkspace()} />
            )}

            {activeTab === 'pending' && workspace && (
                <BankPendingTab
                    symbol={symbol}
                    closed={closed}
                    busy={loading}
                    pending={workspace.pending}
                    lines={openLines}
                    statementImported={lines.length > 0}
                    suggestions={suggestions}
                    dateWindowDays={dateWindowDays}
                    tolerance={workspace.tolerance}
                    paymentScope={workspace.paymentScope}
                    onConfigurePayments={canConfigurePayments ? () => setIsPaymentAccountsOpen(true) : undefined}
                    onDateWindowChange={setDateWindowDays}
                    onImport={(f) => void handleImport(f)}
                    onClearLines={() => { persistLines([]); setSuggestions([]); changeBankTotal(null); }}
                    onSuggest={() => void handleSuggest()}
                    onMatch={handleMatch}
                />
            )}

            {activeTab === 'matched' && workspace && (
                <BankMatchedTab symbol={symbol} closed={closed} busy={loading} matched={workspace.matched} onUndo={(g) => void handleUndo(g)} />
            )}

            {activeTab === 'summary' && workspace && (
                <BankSummaryTab
                    symbol={symbol}
                    busy={loading}
                    workspace={workspace}
                    bankTotal={bankTotal}
                    bankBalance={bankBalance}
                    bankOnlyLines={openLines}
                    importedTotal={importedTotal}
                    statementImported={lines.length > 0}
                    onBankTotalChange={changeBankTotal}
                    onBankBalanceChange={changeBankBalance}
                    onExport={(f) => void handleExport(f)}
                    onClose={() => { setCloseNotes(''); setIsCloseOpen(true); }}
                    onReopen={() => { setReopenReason(''); setIsReopenOpen(true); }}
                />
            )}

            {activeTab === 'deposits' && (
                <>
                    <TableToolbar
                        actions={depositView === 'shifts' && selectedShifts.length > 0 ? (
                            <Button variant="primary" icon={CheckCircle2} onClick={() => { setReconcileReference(''); setIsReconcileOpen(true); }} disabled={loading}>
                                Asociar {selectedShifts.length} a un depósito
                            </Button>
                        ) : undefined}
                    >
                        <SegmentedControl<DepositView>
                            ariaLabel="Vista de depósitos"
                            value={depositView}
                            onChange={setDepositView}
                            options={[
                                { value: 'deposits', label: 'Depósitos registrados' },
                                { value: 'shifts', label: `Turnos sin depositar${pendingShifts.total ? ` (${pendingShifts.total})` : ''}` },
                            ]}
                        />
                    </TableToolbar>
                    {depositView === 'deposits' ? (
                        <DataTable
                            ariaLabel="Historial de depósitos"
                            columns={depositColumns}
                            {...depositsList.tableProps}
                            rowKey={(d) => d.id}
                            empty="Sin depósitos registrados."
                        />
                    ) : (
                        <DataTable
                            ariaLabel="Turnos sin depositar"
                            columns={shiftColumns}
                            {...pendingShifts.tableProps}
                            rowKey={(shift) => shift.shiftId}
                            empty="Todos los turnos cerrados tienen depósito."
                        />
                    )}
                </>
            )}

            <FullScreenModal
                isOpen={isDepositOpen}
                onClose={() => setIsDepositOpen(false)}
                title="Registrar depósito bancario"
                dirty={depositDirty}
                footer={({ requestClose }) => (
                    <>
                        <Button variant="ghost" onClick={requestClose}>Cancelar</Button>
                        <Button variant="primary" type="submit" form="deposit-form" loading={loading} disabled={loading}>
                            {loading ? 'Guardando...' : 'Registrar depósito'}
                        </Button>
                    </>
                )}
            >
                <form id="deposit-form" onSubmit={handleRecordDeposit} className={styles.stack}>
                    <FormSection step={1} title="Datos del depósito">
                        <FormGrid>
                            <Field label="Fecha del depósito" htmlFor="deposit-date" required>
                                <DateInput id="deposit-date" value={depositForm.date} onChange={(e) => setDepositForm({ ...depositForm, date: e.target.value })} required />
                            </Field>
                            <Field label="Monto" htmlFor="deposit-amount" required>
                                <NumberInput
                                    id="deposit-amount"
                                    value={depositForm.amount === '' ? null : Number(depositForm.amount)}
                                    onChange={(v) => setDepositForm({ ...depositForm, amount: v === null ? '' : String(v) })}
                                    min={0.01}
                                    prefix={symbol}
                                />
                            </Field>
                            <Field label="Cuenta bancaria" htmlFor="deposit-bank-account" required>
                                <Input
                                    id="deposit-bank-account"
                                    value={depositForm.bankAccount}
                                    onChange={(e) => setDepositForm({ ...depositForm, bankAccount: e.target.value })}
                                    required
                                    placeholder="Ej: BAC — Cuenta Corriente 123456"
                                />
                            </Field>
                            <Field label="Referencia / Boleta" htmlFor="deposit-reference" required>
                                <Input
                                    id="deposit-reference"
                                    value={depositForm.reference}
                                    onChange={(e) => setDepositForm({ ...depositForm, reference: e.target.value })}
                                    required
                                    placeholder="Número de boleta o referencia"
                                />
                            </Field>
                        </FormGrid>
                        <Field label="Notas" htmlFor="deposit-notes">
                            <Textarea
                                id="deposit-notes"
                                value={depositForm.notes}
                                onChange={(e) => setDepositForm({ ...depositForm, notes: e.target.value })}
                                placeholder="Detalles adicionales del depósito..."
                            />
                        </Field>
                    </FormSection>

                    {(shifts.length > 0 || offPageSelected.length > 0) && (
                        <FormSection step={2} title="Turnos asociados (opcional)">
                            {pendingShifts.total > shifts.length && (
                                <p className={styles.muted}>
                                    Mostrando {shifts.length} de {pendingShifts.total} turnos sin depositar. Para elegir otros, selecciónalos en Depósitos → Turnos sin depositar.
                                </p>
                            )}
                            {offPageSelected.length > 0 && (
                                <p className={styles.muted}>
                                    {offPageSelected.length} turno(s) seleccionado(s) en otras páginas se incluirán en el depósito.{' '}
                                    <Button variant="ghost" size="sm" type="button" onClick={() => setSelectedShifts((cur) => cur.filter((id) => shifts.some((p) => p.shiftId === id)))}>
                                        Quitar
                                    </Button>
                                </p>
                            )}
                            <div role="group" aria-label="Turnos asociados" className={styles.checkList}>
                                {shifts.map((shift) => (
                                    <Checkbox
                                        key={shift.shiftId}
                                        checked={selectedShifts.includes(shift.shiftId)}
                                        onChange={() => toggleShiftSelection(shift.shiftId)}
                                        label={`${new Date(shift.date).toLocaleDateString('es-NI')} — ${shift.cashRegister} — ${money(shift.endAmount)}`}
                                    />
                                ))}
                            </div>
                        </FormSection>
                    )}
                </form>
            </FullScreenModal>

            <FullScreenModal
                isOpen={reverseTarget !== null}
                size="compact"
                onClose={() => setReverseTarget(null)}
                title="Revertir depósito"
                subtitle={reverseTarget ? `Referencia ${reverseTarget.reference}` : undefined}
                dirty={reverseReason.trim() !== ''}
                footer={({ requestClose }) => (
                    <>
                        <Button variant="ghost" onClick={requestClose}>Cancelar</Button>
                        <Button variant="danger" type="submit" form="reverse-deposit-form" loading={loading} disabled={loading || !reverseReason.trim()}>
                            Revertir depósito
                        </Button>
                    </>
                )}
            >
                <form id="reverse-deposit-form" onSubmit={(e) => void handleReverseDeposit(e)}>
                    <Field label="Motivo del reverso" htmlFor="reverse-deposit-reason" required>
                        <Textarea id="reverse-deposit-reason" value={reverseReason} onChange={(e) => setReverseReason(e.target.value)} maxLength={500} autoFocus />
                    </Field>
                </form>
            </FullScreenModal>

            <FullScreenModal
                isOpen={isReconcileOpen}
                size="compact"
                onClose={() => setIsReconcileOpen(false)}
                title="Asociar turnos a un depósito"
                subtitle={`${selectedShifts.length} turno(s) seleccionado(s)`}
                dirty={reconcileReference.trim() !== ''}
                footer={({ requestClose }) => (
                    <>
                        <Button variant="ghost" onClick={requestClose}>Cancelar</Button>
                        <Button variant="primary" type="submit" form="reconcile-form" loading={loading} disabled={loading || !reconcileReference.trim()}>
                            Asociar turnos
                        </Button>
                    </>
                )}
            >
                <form id="reconcile-form" onSubmit={(e) => void handleMarkAsReconciled(e)}>
                    <Field label="Referencia del depósito bancario" htmlFor="reconcile-reference" required>
                        <Input id="reconcile-reference" value={reconcileReference} onChange={(e) => setReconcileReference(e.target.value)} placeholder="Número de boleta o referencia" autoFocus />
                    </Field>
                </form>
            </FullScreenModal>

            <FullScreenModal
                isOpen={isCloseOpen}
                size="compact"
                onClose={() => setIsCloseOpen(false)}
                title="Cerrar período"
                subtitle={period ? `${period.bankAccount} · ${MONTHS[month - 1]} ${year}` : undefined}
                dirty={closeNotes.trim() !== ''}
                footer={({ requestClose }) => (
                    <>
                        <Button variant="ghost" onClick={requestClose}>Cancelar</Button>
                        <Button variant="primary" type="submit" form="bank-close-form" loading={loading} disabled={loading}>Cerrar período</Button>
                    </>
                )}
            >
                <form id="bank-close-form" onSubmit={(e) => void handleClosePeriod(e)} className={styles.stack}>
                    <p className={styles.muted}>
                        Se guardará una instantánea del resumen ({bankTotal === null ? 'sin total del banco' : `banco ${money(bankTotal)}`}
                        {workspace ? `, ${workspace.summary.pendingCount} partida(s) en tránsito` : ''}). Mientras esté cerrado no se podrán conciliar,
                        deshacer, registrar ni revertir depósitos de este mes en esta cuenta.
                    </p>
                    <Field label="Notas del cierre" htmlFor="bank-close-notes">
                        <Textarea id="bank-close-notes" value={closeNotes} onChange={(e) => setCloseNotes(e.target.value)} maxLength={1000} />
                    </Field>
                </form>
            </FullScreenModal>

            <BankPaymentAccountsModal
                isOpen={isPaymentAccountsOpen}
                accounts={accounts.map((a) => a.bankAccount)}
                onClose={() => setIsPaymentAccountsOpen(false)}
                onSaved={() => { setIsPaymentAccountsOpen(false); showSuccess('Métodos de cobro asignados'); setSuggestions([]); void loadWorkspace(); }}
                onError={showError}
            />

            <FullScreenModal
                isOpen={isReopenOpen}
                size="compact"
                onClose={() => setIsReopenOpen(false)}
                title="Reabrir período"
                dirty={reopenReason.trim() !== ''}
                footer={({ requestClose }) => (
                    <>
                        <Button variant="ghost" onClick={requestClose}>Cancelar</Button>
                        <Button variant="danger" type="submit" form="bank-reopen-form" loading={loading} disabled={loading || !reopenReason.trim()}>Reabrir</Button>
                    </>
                )}
            >
                <form id="bank-reopen-form" onSubmit={(e) => void handleReopen(e)}>
                    <Field label="Motivo de la reapertura" htmlFor="bank-reopen-reason" required>
                        <Textarea id="bank-reopen-reason" value={reopenReason} onChange={(e) => setReopenReason(e.target.value)} maxLength={500} autoFocus />
                    </Field>
                </form>
            </FullScreenModal>
        </PageContent>
    );
};

export default BankReconciliation;
