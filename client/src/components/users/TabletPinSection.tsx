import { useEffect, useState, type KeyboardEvent } from 'react';
import { Eye, EyeOff, KeyRound } from 'lucide-react';
import { Badge, Button, Field, FormGrid, FormSection, IconButton, Input } from '@/ui';
import { usersAPI } from '../../services/api';
import { useAppToast } from '../../context/ToastContext';
import { getApiErrorMessage } from '../../utils/apiError';
import styles from '../../pages/catalog.module.css';
import { validateTabletPin } from './tabletPin';

interface Props {
    userId: number;
    hasPin?: boolean;
    pinMustChange?: boolean;
    pinTemporaryExpired?: boolean;
    /** Role checkboxes changed but not saved yet: the server checks the saved roles. */
    rolesUnsaved?: boolean;
    step: number;
    onAssigned?: () => void;
}

/**
 * "PIN de tablet" in the user edit modal. Lives inside the user form, so it never
 * submits it: its own button saves only the PIN, and Enter in the field does the same.
 */
export function TabletPinSection({ userId, hasPin, pinMustChange, pinTemporaryExpired, rolesUnsaved, step, onAssigned }: Props) {
    const { success: showSuccess } = useAppToast();
    const [open, setOpen] = useState(false);
    const [pin, setPin] = useState('');
    const [visible, setVisible] = useState(false);
    const [error, setError] = useState<string | null>(null);
    const [saving, setSaving] = useState(false);
    const [assigned, setAssigned] = useState(false);

    useEffect(() => {
        setOpen(false);
        setPin('');
        setVisible(false);
        setError(null);
        setAssigned(false);
    }, [userId]);

    const pending = assigned || pinMustChange === true;
    const expired = !assigned && pinMustChange === true && pinTemporaryExpired === true;
    // Replacing a PIN the person chose themself needs an explicit second click.
    const replacesOwnPin = hasPin === true && !pending;
    const status = expired
        ? { tone: 'danger' as const, label: 'PIN temporal vencido: asigna uno nuevo' }
        : pending
        ? { tone: 'warning' as const, label: 'PIN temporal pendiente de cambio' }
        : hasPin
            ? { tone: 'success' as const, label: 'Tiene PIN' }
            : { tone: 'neutral' as const, label: 'Sin PIN' };

    async function save() {
        if (saving || rolesUnsaved) return;
        const invalid = validateTabletPin(pin);
        if (invalid) {
            setError(invalid);
            return;
        }
        setSaving(true);
        setError(null);
        try {
            await usersAPI.setTemporaryPin(userId, pin);
            setPin('');
            setVisible(false);
            setOpen(false);
            setAssigned(true);
            showSuccess('PIN temporal asignado. Vence 48 horas después de asignarlo; la persona lo cambiará al entrar en la tablet.');
            onAssigned?.();
        } catch (err) {
            setError(getApiErrorMessage(err, 'No se pudo asignar el PIN temporal'));
        } finally {
            setSaving(false);
        }
    }

    function onKeyDown(e: KeyboardEvent<HTMLInputElement>) {
        if (e.key === 'Enter') {
            e.preventDefault();
            void save();
        }
    }

    return (
        <FormSection
            step={step}
            title="PIN de tablet"
            description="Para entrar en las tablets compartidas. La persona cambia el PIN temporal la primera vez que entra. Vence 48 horas después de asignarlo."
            actions={!open ? (
                <Button size="sm" icon={KeyRound} onClick={() => { setOpen(true); setError(null); }}>
                    Asignar PIN temporal
                </Button>
            ) : undefined}
        >
            <p><Badge tone={status.tone}>{status.label}</Badge></p>
            {open && (
                <FormGrid>
                    {rolesUnsaved && (
                        <p role="alert">
                            <Badge tone="warning">Roles sin guardar</Badge>{' '}
                            Pulsa «Guardar cambios» y vuelve a abrir el usuario para asignar el PIN.
                        </p>
                    )}
                    {replacesOwnPin && (
                        <p role="alert">
                            <Badge tone="warning">Esta persona ya tiene su propio PIN</Badge>{' '}
                            Al guardar, su PIN actual deja de funcionar y tendrá que crear uno nuevo.
                        </p>
                    )}
                    <Field label="PIN temporal" htmlFor="user-temp-pin" hint="De 4 a 6 dígitos." error={error ?? undefined}>
                        <Input
                            id="user-temp-pin"
                            type={visible ? 'text' : 'password'}
                            inputMode="numeric"
                            autoComplete="off"
                            maxLength={6}
                            value={pin}
                            onChange={(e) => { setPin(e.target.value.replace(/\D/g, '').slice(0, 6)); setError(null); }}
                            onKeyDown={onKeyDown}
                            autoFocus
                            suffix={(
                                <IconButton
                                    size="sm"
                                    icon={visible ? EyeOff : Eye}
                                    label={visible ? 'Ocultar PIN' : 'Mostrar PIN'}
                                    onClick={() => setVisible((v) => !v)}
                                />
                            )}
                        />
                    </Field>
                    <div className={styles.inline}>
                        <Button variant="primary" loading={saving} disabled={pin.length < 4 || rolesUnsaved === true} onClick={() => void save()}>
                            {replacesOwnPin ? 'Reemplazar PIN' : 'Guardar PIN'}
                        </Button>
                        <Button variant="ghost" disabled={saving} onClick={() => { setOpen(false); setPin(''); setError(null); }}>
                            Cancelar
                        </Button>
                    </div>
                </FormGrid>
            )}
        </FormSection>
    );
}
