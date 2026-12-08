import { useEffect, useState } from 'react';
import { AppSelect, Button, Field, FullScreenModal, LoadErrorState } from '@/ui';
import { getApiErrorMessage } from '../../utils/apiError';
import { bankReconciliationApi, type PaymentAccountMethod } from './bankReconciliationApi';
import styles from './BankReconciliationTabs.module.css';

interface Props {
    isOpen: boolean;
    accounts: string[];
    onClose(): void;
    onSaved(): void;
    onError(message: string): void;
}

const TYPE_LABEL: Record<PaymentAccountMethod['type'], string> = { CARD: 'Tarjeta', BANK_TRANSFER: 'Transferencia' };

/**
 * Asigna cada método de cobro con tarjeta/transferencia a la cuenta bancaria donde
 * se acredita. Sin asignar, sus cobros aparecen como pendientes en todas las cuentas.
 */
export function BankPaymentAccountsModal({ isOpen, accounts, onClose, onSaved, onError }: Props) {
    const [methods, setMethods] = useState<PaymentAccountMethod[] | null>(null);
    const [draft, setDraft] = useState<Record<number, string | null>>({});
    const [loadError, setLoadError] = useState<string | null>(null);
    const [saving, setSaving] = useState(false);
    const [extraAccounts, setExtraAccounts] = useState<string[]>([]);

    const load = async () => {
        setLoadError(null);
        setMethods(null);
        try {
            const result = await bankReconciliationApi.paymentAccounts();
            setMethods(result.methods);
            setDraft(Object.fromEntries(result.methods.map((m) => [m.id, m.bankAccount])));
        } catch (error) {
            setLoadError(getApiErrorMessage(error, 'No se pudieron cargar los métodos de cobro'));
        }
    };

    useEffect(() => {
        if (isOpen) void load();
    }, [isOpen]);

    const options = Array.from(new Set([
        ...accounts,
        ...extraAccounts,
        ...(methods ?? []).map((m) => m.bankAccount).filter((a): a is string => Boolean(a)),
    ])).map((a) => ({ value: a, label: a }));
    const dirty = methods !== null && methods.some((m) => (draft[m.id] ?? null) !== m.bankAccount);

    const save = async (e: React.FormEvent) => {
        e.preventDefault();
        setSaving(true);
        try {
            await bankReconciliationApi.savePaymentAccounts(draft);
            onSaved();
        } catch (error) {
            onError('No se pudo guardar la asignación: ' + getApiErrorMessage(error));
        } finally {
            setSaving(false);
        }
    };

    return (
        <FullScreenModal
            isOpen={isOpen}
            size="compact"
            onClose={onClose}
            title="Métodos de cobro por cuenta"
            subtitle="Cuenta bancaria donde se acredita cada método con tarjeta o transferencia"
            dirty={dirty}
            footer={({ requestClose }) => (
                <>
                    <Button variant="ghost" onClick={requestClose}>Cancelar</Button>
                    <Button variant="primary" type="submit" form="bank-payment-accounts" loading={saving} disabled={saving || methods === null}>Guardar</Button>
                </>
            )}
        >
            {loadError ? (
                <LoadErrorState message={loadError} onRetry={() => void load()} />
            ) : (
                <form id="bank-payment-accounts" onSubmit={(e) => void save(e)} className={styles.stack}>
                    <p className={styles.note}>
                        Los cobros de un método sin cuenta aparecen pendientes en todas las cuentas. Lo ya conciliado no cambia al reasignar.
                    </p>
                    {methods === null && <p className={styles.note} role="status">Cargando métodos…</p>}
                    {methods !== null && methods.length === 0 && <p className={styles.note}>No hay métodos de pago con tarjeta o transferencia.</p>}
                    <div className={styles.methodList}>
                        {(methods ?? []).map((m) => (
                            <Field key={m.id} label={`${m.name} · ${TYPE_LABEL[m.type]}${m.active ? '' : ' (inactivo)'}`} htmlFor={`bank-method-${m.id}`}>
                                <AppSelect<string>
                                    kind="creatable"
                                    inputId={`bank-method-${m.id}`}
                                    options={options}
                                    value={draft[m.id] ?? null}
                                    onChange={(v) => setDraft((cur) => ({ ...cur, [m.id]: v }))}
                                    onCreate={(label) => {
                                        const account = label.trim();
                                        if (!account) return;
                                        setExtraAccounts((cur) => cur.includes(account) ? cur : [...cur, account]);
                                        setDraft((cur) => ({ ...cur, [m.id]: account }));
                                    }}
                                    isClearable
                                    placeholder="Sin asignar (todas las cuentas)"
                                    noOptionsText="Escribe el nombre de la cuenta"
                                />
                            </Field>
                        ))}
                    </div>
                </form>
            )}
        </FullScreenModal>
    );
}
