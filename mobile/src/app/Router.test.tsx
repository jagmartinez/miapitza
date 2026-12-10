import { configure, act, fireEvent, render, screen, waitFor } from '@testing-library/react';

// Lazy chunks and a busy machine make the 1 s default flaky (the full suite runs ~100 files in parallel).
configure({ asyncUtilTimeout: 5000 });
import { Router } from './Router';
import { appEvents } from '../core/events';
import type { Services } from '../core/services';
import { createSessionStore, memoryStore } from '../core/session';
import { fakeApi, pathOf, session } from '../test/helpers';
import { createAccountApi } from '../features/account/accountApi';

function build() {
    const api = fakeApi(() => ({ data: { success: true, data: [] } }));
    const sessions = createSessionStore(memoryStore());
    const keystoreFailure = () => Promise.reject(new Error('keystore'));
    const services = {
        sessions,
        http: api.http,
        realtime: { close: vi.fn(), reconnect: vi.fn(), connect: vi.fn(), subscribe: vi.fn(() => () => {}) },
        deviceApi: { cancel: vi.fn().mockResolvedValue(undefined) },
        pinApi: {
            roster: vi.fn().mockResolvedValue([{ id: 7, name: 'Ana Perez', initials: 'AP', color: null }]),
            login: vi.fn().mockResolvedValue(session),
            logout: vi.fn(keystoreFailure),
        },
        accountApi: { login: vi.fn(), logout: vi.fn(keystoreFailure) },
    } as unknown as Services;
    return { services, sessions, api };
}

describe('Router', () => {
    it('Cambiar usuario locks back to the PIN screen even when logout rejects', async () => {
        const { services, sessions } = build();
        await sessions.saveDeviceType('SERVICE_TABLET');
        render(<Router services={services} />);
        fireEvent.click(await screen.findByRole('button', { name: /Ana Perez/ }));
        for (const d of ['1', '2', '3', '4']) fireEvent.click(screen.getByRole('button', { name: d }));
        fireEvent.click(screen.getByRole('button', { name: 'Entrar' }));
        await screen.findByRole('button', { name: 'Mis mesas' }); // the tables screen, not the loading placeholder (its button is replaced)
        fireEvent.click(await screen.findByRole('button', { name: 'Cambiar usuario' }));
        expect(await screen.findByText('Elige tu usuario')).toBeInTheDocument();
    });

    it('account logout returns to the login form even when logout rejects', async () => {
        const { services, sessions } = build();
        await sessions.saveDeviceType('PERSONAL');
        await sessions.save(session);
        render(<Router services={services} />);
        fireEvent.click(await screen.findByRole('button', { name: 'Salir' }));
        await waitFor(() => expect(screen.getByRole('button', { name: 'Entrar' })).toBeInTheDocument());
    });

    it('revokes a stale stored session server-side when a shared tablet starts', async () => {
        const { services, sessions, api } = build();
        await sessions.saveDeviceType('SERVICE_TABLET');
        await sessions.save(session);
        render(<Router services={services} />);
        await screen.findByText('Elige tu usuario');
        const logout = api.calls.find((c) => pathOf(c) === 'POST /auth/logout');
        expect(logout?.headers.get('Authorization')).toBe('Bearer tok-1');
        expect(await sessions.load()).toBeNull();
    });
});

describe('Router lock and storage resilience', () => {
    it('Cambiar usuario locks at once even when logout never resolves', async () => {
        const { services, sessions } = build();
        (services.pinApi.logout as ReturnType<typeof vi.fn>).mockImplementation(() => new Promise(() => {}));
        await sessions.saveDeviceType('SERVICE_TABLET');
        render(<Router services={services} />);
        fireEvent.click(await screen.findByRole('button', { name: /Ana Perez/ }));
        for (const d of ['1', '2', '3', '4']) fireEvent.click(screen.getByRole('button', { name: d }));
        fireEvent.click(screen.getByRole('button', { name: 'Entrar' }));
        await screen.findByRole('button', { name: 'Mis mesas' }); // the tables screen, not the loading placeholder (its button is replaced)
        fireEvent.click(await screen.findByRole('button', { name: 'Cambiar usuario' }));
        expect(await screen.findByText('Elige tu usuario')).toBeInTheDocument();
    });

    it('account logout locks at once even when logout never resolves', async () => {
        const { services, sessions } = build();
        (services.accountApi.logout as ReturnType<typeof vi.fn>).mockImplementation(() => new Promise(() => {}));
        await sessions.saveDeviceType('PERSONAL');
        await sessions.save(session);
        render(<Router services={services} />);
        fireEvent.click(await screen.findByRole('button', { name: 'Salir' }));
        await waitFor(() => expect(screen.getByRole('button', { name: 'Entrar' })).toBeInTheDocument());
    });

    it('lands on setup instead of a blank screen when the store throws on load', async () => {
        const { services } = build();
        const boom = () => Promise.reject(new Error('keystore'));
        Object.assign(services.sessions, { deviceType: boom, load: boom });
        render(<Router services={services} />);
        expect(await screen.findByText('¿Qué es este dispositivo?')).toBeInTheDocument();
    });

    it('lands on setup when the underlying Keystore reads throw', async () => {
        const { services } = build();
        const sessions = createSessionStore({
            get: () => Promise.reject(new Error('keystore')),
            set: () => Promise.reject(new Error('keystore')),
            remove: () => Promise.reject(new Error('keystore')),
        });
        render(<Router services={{ ...services, sessions } as Services} />);
        expect(await screen.findByText('¿Qué es este dispositivo?')).toBeInTheDocument();
    });

    it('a revoked device still reaches setup when clearing storage throws', async () => {
        const { services, sessions } = build();
        await sessions.saveDeviceType('SERVICE_TABLET');
        const boom = () => Promise.reject(new Error('keystore'));
        const failing = Object.assign(Object.create(sessions), { clear: boom, clearDevice: boom });
        const roster401 = Object.assign(new Error('401'), { response: { status: 401 } });
        const pin = { ...services.pinApi, roster: vi.fn().mockRejectedValue(roster401) };
        render(<Router services={{ ...services, sessions: failing, pinApi: pin } as unknown as Services} />);
        expect(await screen.findByText('¿Qué es este dispositivo?')).toBeInTheDocument();
    });
});

describe('follow-up M7: a revoked device wipes the local database', () => {
    it('a revoked roster clears queue and drafts of every owner and lands on device setup', async () => {
        const { services, sessions } = build();
        const { loadWaiterData } = await import('../data/loadWaiterData');
        const { MobileDB } = await import('../data/cache');
        const data = await loadWaiterData(services);
        await data.db.syncQueue.add({ url: '/orders/1/items', method: 'POST', data: {}, timestamp: 1, operationType: 'ADD_ORDER_ITEM', status: 'pending', retryCount: 0, ownerKey: '1:99' });
        await data.db.drafts.put({ id: '1:99:o:5', ownerKey: '1:99', tableId: 2, orderId: 5, data: { items: [] }, updatedAt: Date.now() });
        (services.pinApi.roster as ReturnType<typeof vi.fn>).mockRejectedValue(Object.assign(new Error('401'), { response: { status: 401 } }));
        await sessions.saveDeviceType('SERVICE_TABLET');
        render(<Router services={services} />);
        expect(await screen.findByText('¿Qué es este dispositivo?')).toBeInTheDocument();
        await waitFor(async () => {
            const fresh = new MobileDB();
            expect(await fresh.syncQueue.count()).toBe(0);
            expect(await fresh.drafts.count()).toBe(0);
            fresh.close();
        });
    });
});

describe('kitchen mode', () => {
    it('keeps KitchenHome mounted while the session is renewed', async () => {
        const kitchenUser = { id: 3, name: 'Cocina', roles: ['COCINA'], permissions: [] };
        let n = 0;
        const api = fakeApi((config) =>
            pathOf(config) === 'POST /auth/device-login'
                ? { data: { success: true, data: { token: `k-${++n}`, user: kitchenUser, branch: { id: 1, name: 'Bamboo' } } } }
                : { data: { success: true, data: [] } },
        );
        const { services } = build();
        const kitchenServices = { ...services, http: api.http, sessions: api.sessions } as Services;
        await api.sessions.saveDeviceType('KITCHEN_TABLET');
        await api.sessions.saveDeviceToken('dev-1');
        render(<Router services={kitchenServices} />);
        const home = await screen.findByTestId('kitchen-home');
        await waitFor(() => expect(home).toHaveAttribute('data-has-session', 'true'));
        appEvents.emit('realtime-status', 'online');

        await api.sessions.clear();
        appEvents.emit('session-expired');
        await waitFor(() => expect(home).toHaveAttribute('data-has-session', 'false'));
        expect(home).toBeInTheDocument();
        expect(screen.getByTestId('kitchen-home')).toBe(home); // same instance, never unmounted
        await waitFor(() => expect(home).toHaveAttribute('data-has-session', 'true'), { timeout: 8000 });
        expect(screen.getByTestId('kitchen-home')).toBe(home);
        expect(n).toBe(2);
        expect(await screen.findByText('Cocina Bamboo')).toBeInTheDocument();
    });
});

describe('account mode', () => {
    it('keeps the account screen mounted across an expiry and shows login over it', async () => {
        const { services, sessions } = build();
        await sessions.saveDeviceType('PERSONAL');
        await sessions.save(session);
        render(<Router services={services} />);
        const tree = await screen.findByTestId('account-tree');
        await sessions.clear();
        act(() => appEvents.emit('session-expired'));
        expect(await screen.findByText('Tu sesión expiró. Vuelve a iniciar sesión.')).toBeInTheDocument();
        expect(screen.getByTestId('account-tree')).toBe(tree); // same instance, never unmounted
    });

    it('a 403 PASSWORD_CHANGE_REQUIRED opens the blocking change screen', async () => {
        const { services, sessions } = build();
        await sessions.saveDeviceType('PERSONAL');
        await sessions.save(session);
        render(<Router services={services} />);
        await screen.findByTestId('account-tree');
        act(() => appEvents.emit('password-change-required'));
        expect(await screen.findByLabelText('Nueva contraseña')).toBeInTheDocument();
    });

    it('a stored mustChangePassword session starts on the change screen', async () => {
        const { services, sessions } = build();
        await sessions.saveDeviceType('PERSONAL');
        await sessions.save({ ...session, mustChangePassword: true });
        render(<Router services={services} />);
        expect(await screen.findByLabelText('Nueva contraseña')).toBeInTheDocument();
    });
});

describe('stale branch name after re-registering (M1)', () => {
    it('a revoked kitchen tablet re-registered without a branch name does not keep the old "Cocina Bamboo"', async () => {
        const kitchenUser = { id: 3, name: 'Cocina', roles: ['COCINA'], permissions: [] };
        let logins = 0;
        let revoked = false;
        const api = fakeApi((config) => {
            const p = pathOf(config);
            if (p === 'POST /auth/device-login') {
                logins++;
                if (logins === 1) return { data: { success: true, data: { token: 'k-1', user: kitchenUser, branch: { id: 1, name: 'Bamboo' } } } };
                if (!revoked) { revoked = true; return { status: 401, data: { code: 'DEVICE_NOT_ACTIVE' } }; }
                return { data: { success: true, data: { token: 'k-2', user: kitchenUser, branch: null } } };
            }
            if (p === 'POST /auth/login') return { data: { success: true, data: { token: 'adm', user: { ...kitchenUser, id: 1, role: { id: 9, name: 'ADMIN' }, roles: ['ADMIN'], branchId: 2 } } } };
            if (p === 'GET /v1/operational-devices/setup-options') return { data: { success: true, data: { branches: [{ id: 2, name: 'Norte', kitchenUsers: [{ id: 3, name: 'Cocina', username: 'k' }] }] } } };
            if (p === 'POST /v1/operational-devices') return { status: 201, data: { success: true, data: { device: { id: 6 }, deviceToken: 'dev-2' } } };
            return { data: { success: true, data: [] } };
        });
        const { services } = build();
        const { createDeviceApi } = await import('../features/device/deviceApi');
        const kitchenServices = { ...services, http: api.http, sessions: api.sessions, deviceApi: createDeviceApi({ http: api.http, sessions: api.sessions }) } as Services;
        await api.sessions.saveDeviceType('KITCHEN_TABLET');
        await api.sessions.saveDeviceToken('dev-1');
        render(<Router services={kitchenServices} />);
        expect(await screen.findByText('Cocina Bamboo')).toBeInTheDocument();
        appEvents.emit('realtime-status', 'online');
        await api.sessions.clear();
        appEvents.emit('session-expired');
        // The renewal answers DEVICE_NOT_ACTIVE: the tablet is unpaired and lands on setup.
        expect(await screen.findByText('¿Qué es este dispositivo?', undefined, { timeout: 8000 })).toBeInTheDocument();
        fireEvent.click(screen.getByRole('button', { name: /Tablet de cocina/ }));
        fireEvent.change(screen.getByLabelText('Usuario'), { target: { value: 'admin' } });
        fireEvent.change(screen.getByLabelText('Contraseña'), { target: { value: 'secret-pass' } });
        fireEvent.click(screen.getByRole('button', { name: 'Continuar' }));
        fireEvent.change(await screen.findByLabelText(/Nombre del dispositivo/), { target: { value: 'Cocina 2' } });
        await waitFor(() => expect(screen.getByRole('button', { name: 'Registrar dispositivo' })).toBeEnabled());
        fireEvent.click(screen.getByRole('button', { name: 'Registrar dispositivo' }));
        const title = await screen.findByText(/^Cocina$/, undefined, { timeout: 8000 });
        expect(title).toBeInTheDocument();
        expect(screen.queryByText('Cocina Bamboo')).toBeNull();
    });
});

describe('Entrar como administrador (paired service tablet)', () => {
    const adminUser = { ...session.user, id: 1, name: 'Jefa Admin', role: { id: 2, name: 'ADMIN' }, roles: ['ADMIN'] };
    const waiterUser = { ...session.user, id: 8, name: 'Pepe Mesero' };
    type LoginAnswer = { token: string; user: unknown };

    /** Real accountApi over a scripted http: the stored session is what the tests inspect. */
    async function openAdminLogin(opts: { stored?: boolean } = {}) {
        const pending: Array<(a: LoginAnswer) => void> = [];
        let answer: LoginAnswer | 'defer' = { token: 'tok-admin', user: adminUser };
        const api = fakeApi(async (config) => {
            if (pathOf(config) === 'POST /auth/login') {
                const data = answer === 'defer' ? await new Promise<LoginAnswer>((resolve) => pending.push(resolve)) : answer;
                return { data: { success: true, data } };
            }
            return { data: { success: true, data: [] } };
        });
        const sessions = createSessionStore(memoryStore());
        await sessions.saveDeviceType('SERVICE_TABLET');
        await sessions.saveDeviceToken?.('dev-tok');
        const realtime = { close: vi.fn(), reconnect: vi.fn(), connect: vi.fn(), subscribe: vi.fn(() => () => {}) };
        const services = {
            sessions,
            http: api.http,
            realtime,
            deviceApi: { cancel: vi.fn().mockResolvedValue(undefined) },
            pinApi: {
                roster: vi.fn().mockResolvedValue([{ id: 7, name: 'Ana Perez', initials: 'AP', color: null }]),
                login: vi.fn(async () => {
                    await sessions.save(session);
                    return session;
                }),
                logout: vi.fn(async () => sessions.clear()),
            },
            accountApi: createAccountApi({ http: api.http, sessions, realtime }),
        } as unknown as Services;
        const clearDevice = vi.spyOn(sessions, 'clearDevice');
        if (opts.stored) await sessions.save({ ...session, token: 'tok-admin', user: adminUser });
        render(<Router services={services} />);
        fireEvent.click(await screen.findByRole('button', { name: 'Entrar como administrador' }));
        await screen.findByRole('heading', { name: 'Entrar como administrador' });
        const logoutsWith = (token: string) => api.calls.filter((c) => pathOf(c) === 'POST /auth/logout' && c.headers.get('Authorization') === `Bearer ${token}`).length;
        return {
            services,
            sessions,
            realtime,
            clearDevice,
            logoutsWith,
            answerWith: (a: LoginAnswer | 'defer') => (answer = a),
            resolvePending: (a: LoginAnswer) => pending.shift()?.(a),
        };
    }
    function signIn() {
        fireEvent.change(screen.getByLabelText('Usuario'), { target: { value: 'jefa' } });
        fireEvent.change(screen.getByLabelText('Contraseña'), { target: { value: 'secreta123' } });
        fireEvent.click(screen.getByRole('button', { name: 'Entrar' }));
    }
    const pinIn = async () => {
        fireEvent.click(await screen.findByRole('button', { name: /Ana Perez/ }));
        for (const d of ['1', '2', '3', '4']) fireEvent.click(screen.getByRole('button', { name: d }));
        fireEvent.click(screen.getByRole('button', { name: 'Entrar' }));
        await screen.findByRole('button', { name: 'Mis mesas' });
    };

    afterEach(() => vi.useRealTimers());

    it('Cancelar returns to the PIN screen', async () => {
        await openAdminLogin();
        fireEvent.click(screen.getByRole('button', { name: 'Cancelar' }));
        expect(await screen.findByText('Elige tu usuario')).toBeInTheDocument();
    });

    it('an admin sees the account screens; "Volver a la tablet" clears the stored session and keeps the tablet paired', async () => {
        const { sessions, clearDevice, logoutsWith } = await openAdminLogin();
        signIn();
        expect(await screen.findByRole('region', { name: 'Modo administrador' })).toHaveTextContent('Jefa Admin');
        expect((await sessions.load())?.token).toBe('tok-admin');
        expect(await screen.findByRole('button', { name: 'Salir' })).toBeInTheDocument(); // the account home
        fireEvent.click(screen.getByRole('button', { name: 'Volver a la tablet' }));
        expect(await screen.findByText('Elige tu usuario')).toBeInTheDocument();
        await waitFor(async () => expect(await sessions.load()).toBeNull());
        await waitFor(() => expect(logoutsWith('tok-admin')).toBe(1));
        expect(clearDevice).not.toHaveBeenCalled();
        expect(await sessions.deviceType()).toBe('SERVICE_TABLET');
    });

    it('the account "Salir" also goes back to the PIN screen', async () => {
        const { sessions } = await openAdminLogin();
        signIn();
        fireEvent.click(await screen.findByRole('button', { name: 'Salir' }));
        expect(await screen.findByText('Elige tu usuario')).toBeInTheDocument();
        await waitFor(async () => expect(await sessions.load()).toBeNull());
    });

    it('a non-admin is refused before anything is stored: no session, no realtime, token revoked', async () => {
        const { sessions, realtime, clearDevice, logoutsWith, answerWith } = await openAdminLogin();
        answerWith({ token: 'tok-mesero', user: waiterUser });
        const save = vi.spyOn(sessions, 'save');
        signIn();
        expect(await screen.findByRole('alert')).toHaveTextContent('Solo un administrador puede entrar aquí');
        expect(save).not.toHaveBeenCalled();
        expect(await sessions.load()).toBeNull();
        expect(realtime.reconnect).not.toHaveBeenCalled();
        expect(logoutsWith('tok-mesero')).toBe(1);
        expect(screen.queryByRole('region', { name: 'Modo administrador' })).not.toBeInTheDocument();
        // The form is usable again.
        fireEvent.change(screen.getByLabelText('Contraseña'), { target: { value: 'otra' } });
        expect(screen.getByRole('button', { name: 'Entrar' })).not.toBeDisabled();
        expect(clearDevice).not.toHaveBeenCalled();
    });

    it('Cancelar with the login in flight: the late answer is revoked and never overwrites the waiter who signed in meanwhile', async () => {
        const { sessions, realtime, logoutsWith, answerWith, resolvePending } = await openAdminLogin();
        answerWith('defer');
        signIn();
        fireEvent.click(screen.getByRole('button', { name: 'Cancelar' }));
        await pinIn();
        realtime.reconnect.mockClear();
        resolvePending({ token: 'tok-late', user: adminUser });
        await waitFor(() => expect(logoutsWith('tok-late')).toBe(1));
        expect((await sessions.load())?.token).toBe('tok-1');
        expect(screen.getByRole('button', { name: 'Mis mesas' })).toBeInTheDocument();
        expect(screen.queryByRole('region', { name: 'Modo administrador' })).not.toBeInTheDocument();
        expect(realtime.reconnect).not.toHaveBeenCalled();
    });

    it('Cancelar with the login in flight and nobody else: the tablet stays on the PIN screen with no session', async () => {
        const { sessions, logoutsWith, answerWith, resolvePending } = await openAdminLogin();
        answerWith('defer');
        signIn();
        fireEvent.click(screen.getByRole('button', { name: 'Cancelar' }));
        await screen.findByText('Elige tu usuario');
        resolvePending({ token: 'tok-late', user: adminUser });
        await waitFor(() => expect(logoutsWith('tok-late')).toBe(1));
        expect(await sessions.load()).toBeNull();
        expect(screen.getByText('Elige tu usuario')).toBeInTheDocument();
        expect(screen.queryByRole('region', { name: 'Modo administrador' })).not.toBeInTheDocument();
    });

    it('the idle lock (on return from the background) logs the admin out to the PIN screen and clears the session', async () => {
        const { sessions, logoutsWith } = await openAdminLogin();
        signIn();
        await screen.findByRole('region', { name: 'Modo administrador' });
        vi.useFakeTimers({ toFake: ['Date'] });
        vi.setSystemTime(Date.now() + 121_000);
        act(() => {
            document.dispatchEvent(new Event('visibilitychange'));
        });
        vi.useRealTimers();
        expect(await screen.findByText('Elige tu usuario')).toBeInTheDocument();
        await waitFor(async () => expect(await sessions.load()).toBeNull());
        await waitFor(() => expect(logoutsWith('tok-admin')).toBe(1));
    });

    it('an expired admin session lands on the PIN screen', async () => {
        await openAdminLogin();
        signIn();
        await screen.findByRole('region', { name: 'Modo administrador' });
        act(() => appEvents.emit('session-expired'));
        expect(await screen.findByText('Elige tu usuario')).toBeInTheDocument();
        expect(screen.queryByRole('heading', { name: 'Entrar como administrador' })).not.toBeInTheDocument();
    });

    it('a stored admin session is revoked and cleared when the tablet starts', async () => {
        const { sessions, logoutsWith } = await openAdminLogin({ stored: true });
        await waitFor(() => expect(logoutsWith('tok-admin')).toBe(1));
        expect(await sessions.load()).toBeNull();
    });
});
