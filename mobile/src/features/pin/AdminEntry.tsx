import type { Session } from '../../core/session';
import type { AccountApi } from '../account/accountApi';
import { LoginScreen } from '../account/LoginScreen';
import './pin.css';

export const NOT_ADMIN_MESSAGE = 'Solo un administrador puede entrar aquí. La sesión se cerró.';

/** "Entrar como administrador" from the PIN screen: the password login, with Cancelar back to the PIN. */
export function AdminLoginScreen({ api, onLoggedIn, onCancel }: { api: AccountApi; onLoggedIn: (session: Session) => Promise<string | void>; onCancel: () => void }) {
    return <LoginScreen api={api} title="Entrar como administrador" onLoggedIn={onLoggedIn} onCancel={onCancel} noAutofill />;
}

/** Always visible over the admin screens on a shared tablet: the way back to the PIN screen. */
export function AdminBar({ name, onExit }: { name: string; onExit: () => void }) {
    return (
        <div className="admin-bar" role="region" aria-label="Modo administrador">
            <span className="admin-bar-text">
                Administrador · <strong>{name}</strong>
            </span>
            <button type="button" className="btn btn-outline" onClick={onExit}>
                Volver a la tablet
            </button>
        </div>
    );
}
