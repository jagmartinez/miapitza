import { useState, type FormEvent } from 'react';
import { httpStatus } from '../../core/httpErrors';
import { validatePin } from '../account/profile/PinSetupSheet';
import type { PinApi } from './pinApi';

interface Props {
    api: Pick<PinApi, 'changeTemporaryPin'>;
    /**
     * The temporary PIN typed on the PIN screen a moment ago (memory only). Null when the
     * server asked mid-session (an admin assigned a new one): then it is asked for here.
     */
    tempPin: string | null;
    userName?: string;
    onDone: () => void;
    /** Back to the user list (the session is logged out). */
    onCancel: () => void;
}

function serverMessage(err: unknown): string {
    const message = (err as { response?: { data?: { message?: unknown } } })?.response?.data?.message;
    return typeof message === 'string' && message ? message : 'No se pudo guardar el PIN';
}

const digits = (set: (v: string) => void) => (e: { target: { value: string } }) => set(e.target.value.replace(/\D/g, '').slice(0, 6));

/** Blocking screen after signing in with a temporary PIN: the only exits are saving a new PIN or "Cancelar". */
export function PinChangeScreen({ api, tempPin, userName, onDone, onCancel }: Props) {
    const [current, setCurrent] = useState('');
    const [pin, setPin] = useState('');
    const [repeat, setRepeat] = useState('');
    const [error, setError] = useState<string | null>(null);
    const [busy, setBusy] = useState(false);
    const currentPin = tempPin ?? current;

    async function submit(e: FormEvent) {
        e.preventDefault();
        if (busy) return;
        const invalid = validatePin(pin);
        if (invalid) return setError(invalid);
        if (pin !== repeat) return setError('Los PIN no coinciden');
        if (pin === currentPin) return setError('El nuevo PIN debe ser distinto del temporal');
        setBusy(true);
        setError(null);
        try {
            await api.changeTemporaryPin(pin, currentPin);
            setPin('');
            setRepeat('');
            setCurrent('');
            onDone();
        } catch (err) {
            // 401: wrong temporary PIN or a lockout (the server never says which).
            setError(httpStatus(err) === 401 ? 'No se pudo verificar el PIN temporal' : serverMessage(err));
            setBusy(false);
        }
    }

    return (
        <main className="screen">
            <form className="form" onSubmit={(e) => void submit(e)}>
                <h1>Crea tu PIN</h1>
                <p className="muted">{userName ? `${userName}, el` : 'El'} PIN que te dieron es temporal. Elige uno propio de 4 a 6 dígitos para continuar.</p>
                {tempPin === null && (
                    <label className="field">PIN temporal
                        <input type="password" inputMode="numeric" autoComplete="off" maxLength={6} value={current} onChange={digits(setCurrent)} />
                    </label>
                )}
                <label className="field">Nuevo PIN
                    <input type="password" inputMode="numeric" autoComplete="off" maxLength={6} value={pin} onChange={digits(setPin)} />
                </label>
                <label className="field">Repite el PIN
                    <input type="password" inputMode="numeric" autoComplete="off" maxLength={6} value={repeat} onChange={digits(setRepeat)} />
                </label>
                {error && <p className="error" role="alert">{error}</p>}
                <button type="submit" className="btn btn-primary" disabled={busy || !pin || !repeat || !currentPin}>Guardar PIN</button>
                <button type="button" className="btn" onClick={onCancel} disabled={busy}>Cancelar</button>
            </form>
        </main>
    );
}
