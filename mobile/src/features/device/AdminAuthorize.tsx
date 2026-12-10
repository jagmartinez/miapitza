import { useRef, useState, type FormEvent } from 'react';
import type { LoginUser } from '../../core/session';
import type { DeviceApi } from './deviceApi';
import './device.css';

interface Props {
    api: Pick<DeviceApi, 'adminLogin' | 'cancel'>;
    /** Called with the admin and its token. The token lives only in the caller's state: never persist it. */
    onAuthorized: (admin: LoginUser, token: string) => void;
    onCancel: () => void;
    hint?: string;
    /** Message from the caller (e.g. why the previous authorization was dropped). */
    error?: string | null;
    /** Keep the running app session while authorizing (Impresora); setup replaces it. */
    keepSession?: boolean;
}

/** Administrator password login (with 2FA when the server asks). The admin session is held by the DeviceApi, never stored as the app session. */
export function AdminAuthorize({ api, onAuthorized, onCancel, hint = 'Solo para registrar este dispositivo.', error: outerError = null, keepSession = false }: Props) {
    const [username, setUsername] = useState('');
    const [password, setPassword] = useState('');
    const [code, setCode] = useState('');
    const [needsCode, setNeedsCode] = useState(false);
    const [error, setError] = useState<string | null>(null);
    const [busy, setBusy] = useState(false);
    // The caller's message is about the previous attempt: it goes away once the admin retries.
    const [outerDismissed, setOuterDismissed] = useState(false);
    // Bumped when the admin leaves; a late login result is then ignored.
    const loginSeq = useRef(0);

    async function login(e: FormEvent) {
        e.preventDefault();
        if (busy) return;
        const seq = ++loginSeq.current;
        setBusy(true);
        setError(null);
        setOuterDismissed(true);
        try {
            const result = await api.adminLogin(username.trim(), password, needsCode ? code.trim() : undefined, keepSession ? { keepSession: true } : undefined);
            if (seq !== loginSeq.current || result.status === 'cancelled') return;
            if (result.status === '2fa') {
                setNeedsCode(true);
            } else {
                setPassword('');
                setCode('');
                onAuthorized(result.user, result.token);
            }
        } catch {
            if (seq === loginSeq.current) setError('No se pudo iniciar sesión');
        } finally {
            if (seq === loginSeq.current) setBusy(false);
        }
    }

    const shown = error ?? (outerDismissed ? null : outerError);
    return (
        <main className="screen">
            <form className="form" onSubmit={(e) => void login(e)}>
                <h1>Acceso de administrador</h1>
                <p className="muted" style={{ margin: 0 }}>{hint}</p>
                <label className="field">Usuario
                    <input value={username} autoCapitalize="none" autoComplete="off" onChange={(e) => setUsername(e.target.value)} />
                </label>
                <label className="field">Contraseña
                    <input type="password" value={password} autoComplete="off" onChange={(e) => setPassword(e.target.value)} />
                </label>
                {needsCode && (
                    <label className="field">Código 2FA
                        <input value={code} inputMode="numeric" autoComplete="off" onChange={(e) => setCode(e.target.value)} />
                    </label>
                )}
                {shown && <p className="error" role="alert">{shown}</p>}
                <button type="submit" className="btn btn-primary" disabled={busy || !username.trim() || !password || (needsCode && !code.trim())}>Continuar</button>
                <button type="button" className="btn" onClick={() => { loginSeq.current++; setBusy(false); void api.cancel(); onCancel(); }}>Atrás</button>
            </form>
        </main>
    );
}
