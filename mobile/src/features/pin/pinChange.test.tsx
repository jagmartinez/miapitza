import { act, configure, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { AxiosError } from 'axios';
import { Router } from '../../app/Router';
import { appEvents } from '../../core/events';
import { createHttp } from '../../core/http';
import type { Services } from '../../core/services';
import { createSessionStore, memoryStore, type Session } from '../../core/session';
import { isPermanentSyncFailure } from '../../data/types';
import { fakeApi, pathOf, session, user } from '../../test/helpers';
import { createPinApi } from './pinApi';
import { PinChangeScreen } from './PinChangeScreen';

configure({ asyncUtilTimeout: 5000 });

const TEMP = '2580';
const typeInto = (label: string, value: string) => fireEvent.change(screen.getByLabelText(label), { target: { value } });

describe('pinApi temporary PIN', () => {
    function setup(handler: Parameters<typeof fakeApi>[0]) {
        const api = fakeApi(handler);
        const realtime = { close: vi.fn(), reconnect: vi.fn(async () => undefined) };
        return { ...api, pin: createPinApi({ http: api.http, sessions: api.sessions, realtime }) };
    }

    it('login keeps the pinMustChange flag on the session (never the PIN)', async () => {
        const { pin, sessions } = setup(() => ({ data: { success: true, data: { token: 'tok-new', user, pinMustChange: true } } }));
        const result = await pin.login(7, TEMP);
        expect(result.pinMustChange).toBe(true);
        expect(JSON.stringify(await sessions.load())).not.toContain(TEMP);
    });

    it('login without the flag leaves the session as before', async () => {
        const { pin } = setup(() => ({ data: { success: true, data: { token: 'tok-new', user, pinMustChange: false } } }));
        expect((await pin.login(7, '7391')).pinMustChange).toBeUndefined();
    });

    it('changeTemporaryPin sends { pin, currentPin } and clears the stored flag', async () => {
        const { pin, sessions, calls } = setup(() => ({ data: { success: true } }));
        await sessions.save({ ...session, pinMustChange: true });
        await pin.changeTemporaryPin('7391', TEMP);
        expect(pathOf(calls[0])).toBe('PUT /auth/me/pin');
        expect(JSON.parse(String(calls[0].data))).toEqual({ pin: '7391', currentPin: TEMP });
        expect((await sessions.load())?.pinMustChange).toBeUndefined();
        expect((await sessions.load())?.token).toBe('tok-1');
    });

    it('a wrong temporary PIN (401 on /auth/me/pin) does not end the session', async () => {
        const { pin, sessions } = setup(() => ({ status: 401, data: { message: 'Credenciales inválidas' } }));
        await sessions.save({ ...session, pinMustChange: true });
        const expired = vi.fn();
        const off = appEvents.on('session-expired', expired);
        await expect(pin.changeTemporaryPin('7391', '9468')).rejects.toBeTruthy();
        off();
        expect(expired).not.toHaveBeenCalled();
        expect(await sessions.load()).not.toBeNull();
    });
});

describe('http 403 PIN_CHANGE_REQUIRED', () => {
    it('emits pin-change-required, keeps the session, and the queue retries instead of failing', async () => {
        const sessions = createSessionStore(memoryStore());
        const http = createHttp({ baseURL: 'http://x/api', sessions });
        http.defaults.adapter = async (config) => {
            throw new AxiosError('fail', '403', config, null, { data: { success: false, code: 'PIN_CHANGE_REQUIRED' }, status: 403, statusText: '', headers: {}, config });
        };
        await sessions.save(session);
        const required = vi.fn();
        const off = appEvents.on('pin-change-required', required);
        await expect(http.get('/orders')).rejects.toBeTruthy();
        off();
        expect(required).toHaveBeenCalledTimes(1);
        expect(await sessions.load()).not.toBeNull();
        expect(isPermanentSyncFailure(403, 'PIN_CHANGE_REQUIRED')).toBe(false);
        expect(isPermanentSyncFailure(403, 'FORBIDDEN')).toBe(true);
    });
});

describe('PinChangeScreen', () => {
    it('validates the new PIN locally', async () => {
        const api = { changeTemporaryPin: vi.fn() };
        render(<PinChangeScreen api={api} tempPin={TEMP} onDone={vi.fn()} onCancel={vi.fn()} />);
        typeInto('Nuevo PIN', '1234');
        typeInto('Repite el PIN', '1234');
        fireEvent.click(screen.getByRole('button', { name: 'Guardar PIN' }));
        expect(await screen.findByText('El PIN es demasiado fácil de adivinar')).toBeInTheDocument();
        typeInto('Nuevo PIN', TEMP);
        typeInto('Repite el PIN', TEMP);
        fireEvent.click(screen.getByRole('button', { name: 'Guardar PIN' }));
        expect(await screen.findByText('El nuevo PIN debe ser distinto del temporal')).toBeInTheDocument();
        typeInto('Repite el PIN', '7392');
        typeInto('Nuevo PIN', '7391');
        fireEvent.click(screen.getByRole('button', { name: 'Guardar PIN' }));
        expect(await screen.findByText('Los PIN no coinciden')).toBeInTheDocument();
        expect(api.changeTemporaryPin).not.toHaveBeenCalled();
        expect(screen.queryByLabelText('PIN temporal')).toBeNull();
    });

    it('asks for the temporary PIN when it is not in memory, and shows a generic 401', async () => {
        const err = new AxiosError('x', '401', undefined, null, { status: 401, data: {}, statusText: '', headers: {}, config: {} as never });
        const api = { changeTemporaryPin: vi.fn().mockRejectedValue(err) };
        render(<PinChangeScreen api={api} tempPin={null} onDone={vi.fn()} onCancel={vi.fn()} />);
        typeInto('PIN temporal', '9468');
        typeInto('Nuevo PIN', '7391');
        typeInto('Repite el PIN', '7391');
        fireEvent.click(screen.getByRole('button', { name: 'Guardar PIN' }));
        expect(await screen.findByText('No se pudo verificar el PIN temporal')).toBeInTheDocument();
        expect(api.changeTemporaryPin).toHaveBeenCalledWith('7391', '9468');
    });
});

describe('Router forced "Crea tu PIN" flow', () => {
    function build(loginSession: Session = { ...session, pinMustChange: true }) {
        const api = fakeApi(() => ({ data: { success: true, data: [] } }));
        const sessions = createSessionStore(memoryStore());
        const pinApi = {
            roster: vi.fn().mockResolvedValue([{ id: 7, name: 'Ana Perez', initials: 'AP', color: null }]),
            login: vi.fn(async () => {
                await sessions.save(loginSession);
                return loginSession;
            }),
            changeTemporaryPin: vi.fn().mockResolvedValue(undefined),
            logout: vi.fn().mockResolvedValue(undefined),
        };
        const services = {
            sessions,
            http: api.http,
            realtime: { close: vi.fn(), reconnect: vi.fn(), connect: vi.fn(), subscribe: vi.fn(() => () => {}) },
            deviceApi: { cancel: vi.fn().mockResolvedValue(undefined) },
            pinApi,
            accountApi: { login: vi.fn(), logout: vi.fn() },
        } as unknown as Services;
        return { services, sessions, pinApi };
    }

    async function signIn(services: Services, sessions: ReturnType<typeof createSessionStore>) {
        await sessions.saveDeviceType('SERVICE_TABLET');
        render(<Router services={services} />);
        fireEvent.click(await screen.findByRole('button', { name: /Ana Perez/ }));
        for (const d of TEMP.split('')) fireEvent.click(screen.getByRole('button', { name: d }));
        fireEvent.click(screen.getByRole('button', { name: 'Entrar' }));
    }

    it('a temporary PIN login shows "Crea tu PIN", sends the typed PIN as currentPin and then enters', async () => {
        const { services, sessions, pinApi } = build();
        await signIn(services, sessions);
        expect(await screen.findByRole('heading', { name: 'Crea tu PIN' })).toBeInTheDocument();
        expect(screen.queryByRole('button', { name: 'Mis mesas' })).toBeNull();
        expect(screen.queryByLabelText('PIN temporal')).toBeNull();
        typeInto('Nuevo PIN', '7391');
        typeInto('Repite el PIN', '7391');
        fireEvent.click(screen.getByRole('button', { name: 'Guardar PIN' }));
        await waitFor(() => expect(pinApi.changeTemporaryPin).toHaveBeenCalledWith('7391', TEMP));
        expect(await screen.findByRole('button', { name: 'Mis mesas' })).toBeInTheDocument();
    });

    it('"Cancelar" logs out back to the user list', async () => {
        const { services, sessions, pinApi } = build();
        await signIn(services, sessions);
        fireEvent.click(await screen.findByRole('button', { name: 'Cancelar' }));
        expect(await screen.findByText('Elige tu usuario')).toBeInTheDocument();
        expect(pinApi.logout).toHaveBeenCalled();
    });

    it('a normal PIN login goes straight to the tables', async () => {
        const { services, sessions } = build({ ...session });
        await signIn(services, sessions);
        expect(await screen.findByRole('button', { name: 'Mis mesas' })).toBeInTheDocument();
        expect(screen.queryByRole('heading', { name: 'Crea tu PIN' })).toBeNull();
    });

    it('a 403 PIN_CHANGE_REQUIRED mid-session returns to the screen and asks for the temporary PIN', async () => {
        const { services, sessions, pinApi } = build({ ...session });
        await signIn(services, sessions);
        await screen.findByRole('button', { name: 'Mis mesas' });
        act(() => appEvents.emit('pin-change-required'));
        expect(await screen.findByRole('heading', { name: 'Crea tu PIN' })).toBeInTheDocument();
        typeInto('PIN temporal', '9468');
        typeInto('Nuevo PIN', '7391');
        typeInto('Repite el PIN', '7391');
        fireEvent.click(screen.getByRole('button', { name: 'Guardar PIN' }));
        await waitFor(() => expect(pinApi.changeTemporaryPin).toHaveBeenCalledWith('7391', '9468'));
        expect(await screen.findByRole('button', { name: 'Mis mesas' })).toBeInTheDocument();
    });
});
