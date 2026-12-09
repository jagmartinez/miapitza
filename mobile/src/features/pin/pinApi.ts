import type { AxiosInstance } from 'axios';
import type { Session, SessionStore } from '../../core/session';
import type { createRealtime } from '../../core/realtime';
import { lockAndRevoke } from '../../core/revoke';

/** What the server exposes for the shared tablet: no PIN length, no credentials. */
export interface RosterUser {
    id: number;
    name: string;
    initials: string;
    color: string | null;
}

export interface PinApi {
    roster(): Promise<RosterUser[]>;
    /** Branch name the last roster reported (kept for the session screens); null with an older server. */
    branchName?(): Promise<string | null>;
    login(userId: number, pin: string): Promise<Session>;
    /** Replaces a temporary PIN from the session it opened; `currentPin` is the temporary PIN. */
    changeTemporaryPin(pin: string, currentPin: string): Promise<void>;
    logout(): Promise<void>;
}

type RealtimeControl = Pick<ReturnType<typeof createRealtime>, 'close' | 'reconnect'>;

export function createPinApi(deps: { http: AxiosInstance; sessions: SessionStore; realtime: RealtimeControl }): PinApi {
    const { http, sessions, realtime } = deps;
    return {
        async roster() {
            const res = await http.get('/auth/device-roster');
            const name = res.data?.branch?.name;
            if (typeof name === 'string' && name.trim()) await sessions.saveBranchName(name.trim());
            return res.data.data as RosterUser[];
        },

        branchName: () => sessions.branchName(),

        async login(userId, pin) {
            const res = await http.post('/auth/pin-login', { userId, pin });
            const { token, user, pinMustChange } = res.data.data;
            const session: Session = { token, user, issuedAt: Date.now() };
            if (pinMustChange === true) session.pinMustChange = true;
            // Save first: the realtime AUTH reads the stored token, so reconnecting earlier
            // would re-authenticate the socket as the previous user.
            await sessions.save(session);
            await realtime.reconnect();
            return session;
        },

        async changeTemporaryPin(pin, currentPin) {
            await http.put('/auth/me/pin', { pin, currentPin });
            const current = await sessions.load();
            if (current?.pinMustChange) {
                const { pinMustChange: _done, ...rest } = current;
                void _done;
                await sessions.save(rest);
            }
        },

        async logout() {
            await lockAndRevoke({ http, sessions, realtime });
        },
    };
}
