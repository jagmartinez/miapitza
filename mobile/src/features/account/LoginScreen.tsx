import { useState, type FormEvent } from 'react';
import type { Session } from '../../core/session';
import type { AccountApi } from './accountApi';

interface Props {
    api: AccountApi;
    /** May refuse the session (already signed out by the caller): the returned text is shown and the form is usable again. */
    onLoggedIn: (session: Session) => void | Promise<string | void | null>;
    /** Informational line above the form (session expired, password changed). */
    notice?: string | null;
    /** Heading of the form; defaults to the app name. */
    title?: string;
    /** Shows a "Cancelar" button (e.g. back to the tablet PIN screen). */
    onCancel?: () => void;
    /** Shared tablet: ask the browser / Android autofill not to offer saving or filling these credentials. */
    noAutofill?: boolean;
}

/** Username + password (+ 2FA when the server asks) for personal phones. */
export function LoginScreen({ api, onLoggedIn, notice, title = 'Mia Pitza Ops', onCancel, noAutofill = false }: Props) {
    const [username, setUsername] = useState('');
    const [password, setPassword] = useState('');
    const [code, setCode] = useState('');
    const [needsCode, setNeedsCode] = useState(false);
    const [error, setError] = useState<string | null>(null);
    const [busy, setBusy] = useState(false);

    async function submit(e: FormEvent) {
        e.preventDefault();
        if (busy) return;
        setBusy(true);
        setError(null);
        try {
            const result = await api.login(username.trim(), password, needsCode ? code.trim() : undefined);
            if (result.status === '2fa') {
                setNeedsCode(true);
                setBusy(false);
            } else {
                const refused = await onLoggedIn(result.session);
                if (typeof refused === 'string' && refused) {
                    setError(refused);
                    setPassword('');
                    setCode('');
                    setNeedsCode(false);
                    setBusy(false);
                }
            }
        } catch {
            setError('No se pudo iniciar sesión');
            setPassword('');
            setBusy(false);
        }
    }

    return (
        <main className="screen">
            <form className="form" onSubmit={(e) => void submit(e)}>
                <h1>{title}</h1>
                {notice && <p className="muted" role="status">{notice}</p>}
                <label className="field">Usuario
                    <input value={username} autoCapitalize="none" autoComplete={noAutofill ? 'off' : 'username'} onChange={(e) => setUsername(e.target.value)} />
                </label>
                <label className="field">Contraseña
                    <input type="password" value={password} autoComplete={noAutofill ? 'off' : 'current-password'} onChange={(e) => setPassword(e.target.value)} />
                </label>
                {needsCode && (
                    <label className="field">Código 2FA
                        <input value={code} inputMode="numeric" autoComplete="one-time-code" onChange={(e) => setCode(e.target.value)} />
                    </label>
                )}
                {error && <p className="error" role="alert">{error}</p>}
                <button type="submit" className="btn btn-primary" disabled={busy || !username.trim() || !password}>Entrar</button>
                {onCancel && <button type="button" className="btn" onClick={onCancel}>Cancelar</button>}
            </form>
        </main>
    );
}
