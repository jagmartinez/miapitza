import type { AxiosInstance } from 'axios';
import type { createRealtime } from '../../core/realtime';
import { lockAndRevoke } from '../../core/revoke';
import type { Session, SessionStore } from '../../core/session';

export type AccountLoginResult = { status: 'ok'; session: Session } | { status: '2fa' };

export interface AccountApi {
    login(username: string, password: string, twoFactorCode?: string): Promise<AccountLoginResult>;
    /** Checks the credentials without storing the session nor authenticating realtime (the caller decides with `adopt`/`revoke`). */
    authenticate(username: string, password: string, twoFactorCode?: string): Promise<AccountLoginResult>;
    /** Stores a session from `authenticate` and authenticates realtime with it. */
    adopt(session: Session): Promise<void>;
    /** Revokes one token server-side (explicit Authorization, best effort); the stored session is untouched. */
    revoke(token: string): Promise<void>;
    logout(): Promise<void>;
    /** Server revokes every session on success, so the local one is dropped too. */
    changePassword(oldPassword: string, newPassword: string): Promise<void>;
}

type RealtimeControl = Pick<ReturnType<typeof createRealtime>, 'close' | 'reconnect'>;

const REVOKE_TIMEOUT_MS = 5_000;

export function createAccountApi(deps: { http: AxiosInstance; sessions: SessionStore; realtime: RealtimeControl }): AccountApi {
    const { http, sessions, realtime } = deps;
    const api: AccountApi = {
        async authenticate(username, password, twoFactorCode) {
            const body: Record<string, string> = { username, password };
            if (twoFactorCode) body.twoFactorCode = twoFactorCode;
            const res = await http.post('/auth/login', body);
            const data = res.data?.data;
            if (data?.requires2FA) return { status: '2fa' };
            if (typeof data?.token !== 'string' || !data.token) throw new Error('login');
            const session: Session = { token: data.token, user: data.user, issuedAt: Date.now() };
            if (typeof data.mustChangePassword === 'boolean') session.mustChangePassword = data.mustChangePassword;
            if (typeof data.passwordExpired === 'boolean') session.passwordExpired = data.passwordExpired;
            if (typeof data.sessionTimeoutMinutes === 'number') session.sessionTimeoutMinutes = data.sessionTimeoutMinutes;
            return { status: 'ok', session };
        },
        async adopt(session) {
            await sessions.save(session);
            await realtime.reconnect();
        },
        async revoke(token) {
            await http
                .post('/auth/logout', undefined, { headers: { Authorization: `Bearer ${token}` }, timeout: REVOKE_TIMEOUT_MS })
                .then(() => undefined, () => undefined);
        },
        async login(username, password, twoFactorCode) {
            const result = await api.authenticate(username, password, twoFactorCode);
            if (result.status === 'ok') await api.adopt(result.session);
            return result;
        },
        async changePassword(oldPassword, newPassword) {
            await http.post('/auth/change-password', { oldPassword, newPassword });
            realtime.close();
            try {
                await sessions.clear();
            } catch {
                // The server already revoked every session; login must still be reached.
            }
        },
        async logout() {
            await lockAndRevoke({ http, sessions, realtime });
        },
    };
    return api;
}
