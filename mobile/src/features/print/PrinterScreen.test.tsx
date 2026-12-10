import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import type { InternalAxiosRequestConfig } from 'axios';
import { PrinterScreen } from './PrinterScreen';
import { createDeviceApi } from '../device/deviceApi';
import { fakeApi, pathOf, user } from '../../test/helpers';
import type { BluetoothPrinterPlugin } from './printerConfig';
import type { DevicePrinterConfig, LoginUser } from '../../core/session';
import { PrinterError } from '@web/printing/transport';

const waiter: LoginUser = { ...user, permissions: ['orders.view'] };
const manager: LoginUser = { ...user, role: { id: 9, name: 'ADMIN' }, roles: ['ADMIN'], permissions: ['printers.manage'] };
const admin: LoginUser = { ...user, id: 1, role: { id: 9, name: 'ADMIN' }, roles: ['ADMIN'], branchId: 3, permissions: ['printers.manage'] };
const cfgSalon: DevicePrinterConfig = { address: 'AA:01', name: 'POS-80', role: 'SALON', codePage: 'CP850', codePageIndex: 2 };
const cfgCocina: DevicePrinterConfig = { ...cfgSalon, role: 'COCINA' };

function setup(opts: { user?: LoginUser; config?: DevicePrinterConfig; granted?: boolean; deviceType?: 'SERVICE_TABLET' | 'KITCHEN_TABLET'; branchId?: number; testFails?: boolean | 'native'; adminUser?: LoginUser; denyOnSave?: boolean } = {}) {
    const api = fakeApi((c) => {
        const p = pathOf(c);
        if (p === 'POST /auth/login') return { data: { success: true, data: { token: 'admin-tok', user: opts.adminUser ?? admin } } };
        return { data: { success: true } };
    });
    const plugin: BluetoothPrinterPlugin = {
        listBonded: vi.fn(async () => ({ devices: [{ name: 'POS-80', address: 'AA:01' }, { name: 'Otra', address: 'AA:02' }] })),
        checkPermission: vi.fn(async () => ({ granted: opts.granted ?? true })),
        requestPermission: vi.fn(async () => ({ granted: opts.granted ?? true })),
        send: vi.fn(async () => undefined),
    };
    const printTest = vi.fn(async () => {
        if (opts.testFails === 'native') {
            throw new PrinterError('io', { cause: { code: 'IO', message: 'No se pudo conectar con la impresora (IOException: read failed)' } });
        }
        if (opts.testFails) throw new PrinterError('unavailable');
    });
    const run = async () => {
        if (opts.config) await api.sessions.savePrinterConfig(opts.config);
        if (opts.deviceType) await api.sessions.saveDeviceType(opts.deviceType);
        if (opts.branchId) await api.sessions.saveBranchId(opts.branchId);
    };
    const services = {
        http: api.http,
        sessions: api.sessions,
        deviceApi: createDeviceApi({ http: api.http, sessions: api.sessions }),
        printService: { config: () => api.sessions.printerConfig(), printBytes: vi.fn(), printTest },
    };
    const onBack = vi.fn();
    const mount = async (u = opts.user ?? waiter) => {
        await run();
        return render(<PrinterScreen services={services} user={u} onBack={onBack} plugin={plugin} />);
    };
    return { ...api, plugin, printTest, onBack, mount, services };
}

const enableCalls = (calls: InternalAxiosRequestConfig[]) => calls.filter((c) => c.url === '/orders/kitchen/print-settings/enable');

describe('PrinterScreen', () => {
    it('without permission shows status and test print but no change controls', async () => {
        const { mount, plugin } = setup({ config: cfgSalon });
        await mount();
        expect(await screen.findByText(/POS-80/)).toBeInTheDocument();
        expect(screen.getByRole('button', { name: 'Imprimir prueba' })).toBeInTheDocument();
        expect(screen.getByRole('button', { name: 'Cambiar (administrador)' })).toBeInTheDocument();
        expect(screen.queryByRole('button', { name: 'Guardar' })).not.toBeInTheDocument();
        expect(plugin.requestPermission).not.toHaveBeenCalled();
    });

    it('prints the test page and shows the error message of a failure', async () => {
        const { mount, printTest } = setup({ config: cfgSalon, testFails: true });
        await mount();
        fireEvent.click(await screen.findByRole('button', { name: 'Imprimir prueba' }));
        expect(await screen.findByRole('alert')).toHaveTextContent('Impresora apagada o fuera de alcance');
        expect(printTest).toHaveBeenCalled();
    });

    it('shows the native reason of a failed test print for on-site diagnosis', async () => {
        const { mount } = setup({ config: cfgSalon, testFails: 'native' });
        await mount();
        fireEvent.click(await screen.findByRole('button', { name: 'Imprimir prueba' }));
        expect(await screen.findByRole('alert')).toHaveTextContent(
            'Error al enviar a la impresora · No se pudo conectar con la impresora (IOException: read failed)',
        );
    });

    it('"Cambiar (administrador)" with a valid admin shows the controls and drops the admin token on exit', async () => {
        const { mount, calls, sessions, onBack } = setup({ config: cfgSalon });
        await sessions.save({ token: 'waiter-tok', issuedAt: 1, user: waiter });
        const { unmount } = await mount();
        fireEvent.click(await screen.findByRole('button', { name: 'Cambiar (administrador)' }));
        fireEvent.change(screen.getByLabelText('Usuario'), { target: { value: 'admin' } });
        fireEvent.change(screen.getByLabelText('Contraseña'), { target: { value: 'secret' } });
        fireEvent.click(screen.getByRole('button', { name: 'Continuar' }));
        expect(await screen.findByRole('button', { name: 'Guardar' })).toBeInTheDocument();
        // the waiter session survives the admin login
        expect((await sessions.load())?.token).toBe('waiter-tok');
        fireEvent.click(screen.getByRole('button', { name: 'Volver' }));
        expect(onBack).toHaveBeenCalled();
        await waitFor(() => expect(calls.some((c) => pathOf(c) === 'POST /auth/logout')).toBe(true));
        expect(calls.find((c) => pathOf(c) === 'POST /auth/logout')!.headers.get('Authorization')).toBe('Bearer admin-tok');
        unmount();
    });

    it('rejects an admin without printers.manage and drops its token', async () => {
        const { mount, calls } = setup({ config: cfgSalon, adminUser: { ...admin, role: { id: 1, name: 'MESERO' }, roles: ['MESERO'], permissions: ['orders.view'] } });
        await mount();
        fireEvent.click(await screen.findByRole('button', { name: 'Cambiar (administrador)' }));
        fireEvent.change(screen.getByLabelText('Usuario'), { target: { value: 'otro' } });
        fireEvent.change(screen.getByLabelText('Contraseña'), { target: { value: 'secret' } });
        fireEvent.click(screen.getByRole('button', { name: 'Continuar' }));
        expect(await screen.findByRole('alert')).toHaveTextContent('Este usuario no puede cambiar la impresora');
        expect(screen.queryByRole('button', { name: 'Guardar' })).not.toBeInTheDocument();
        await waitFor(() => expect(calls.some((c) => pathOf(c) === 'POST /auth/logout')).toBe(true));
    });

    it('saving with role COCINA calls enable with the admin token and the user branch (first enable)', async () => {
        const { mount, calls, sessions, plugin } = setup({ config: cfgSalon, deviceType: 'KITCHEN_TABLET' });
        await mount();
        fireEvent.click(await screen.findByRole('button', { name: 'Cambiar (administrador)' }));
        fireEvent.change(screen.getByLabelText('Usuario'), { target: { value: 'admin' } });
        fireEvent.change(screen.getByLabelText('Contraseña'), { target: { value: 'secret' } });
        fireEvent.click(screen.getByRole('button', { name: 'Continuar' }));
        await screen.findByRole('button', { name: 'Guardar' });
        fireEvent.change(screen.getByLabelText('Rol'), { target: { value: 'COCINA' } });
        fireEvent.click(await screen.findByRole('radio', { name: /POS-80/ }));
        fireEvent.click(screen.getByRole('button', { name: 'Guardar' }));
        await waitFor(async () => expect((await sessions.printerConfig())?.role).toBe('COCINA'));
        const enable = enableCalls(calls);
        expect(enable).toHaveLength(1);
        expect(enable[0].headers.get('Authorization')).toBe('Bearer admin-tok');
        expect(JSON.parse(String(enable[0].data))).toEqual({ branchId: 1 });
        expect(plugin.requestPermission).toHaveBeenCalled();
    });

    it('does not call enable when the config was already COCINA, unless "Reiniciar impresión automática"', async () => {
        const { mount, calls } = setup({ user: manager, config: cfgCocina });
        await mount();
        fireEvent.click(await screen.findByRole('radio', { name: /POS-80/ }));
        fireEvent.click(await screen.findByRole('button', { name: 'Guardar' }));
        await screen.findByText('Guardado');
        expect(enableCalls(calls)).toHaveLength(0);
        fireEvent.click(screen.getByRole('button', { name: 'Reiniciar impresión automática' }));
        expect(screen.getByText('Las comandas pendientes anteriores a este momento no se imprimirán.')).toBeInTheDocument();
        expect(enableCalls(calls)).toHaveLength(0);
        fireEvent.click(screen.getByRole('button', { name: 'Confirmar reinicio' }));
        await waitFor(() => expect(enableCalls(calls)).toHaveLength(1));
        expect(JSON.parse(String(enableCalls(calls)[0].data))).toEqual({ branchId: 1, reset: true });
    });

    it('falls back to the stored branch and refuses to enable when there is none', async () => {
        const noBranch = { ...manager, branchId: null };
        const a = setup({ user: noBranch, config: cfgSalon, branchId: 8 });
        await a.mount();
        fireEvent.change(await screen.findByLabelText('Rol'), { target: { value: 'COCINA' } });
        fireEvent.click(await screen.findByRole('radio', { name: /POS-80/ }));
        fireEvent.click(screen.getByRole('button', { name: 'Guardar' }));
        await waitFor(() => expect(enableCalls(a.calls)).toHaveLength(1));
        expect(JSON.parse(String(enableCalls(a.calls)[0].data))).toEqual({ branchId: 8 });
    });

    it('with no branch at all shows an error, does not enable and does not save', async () => {
        const noBranch = { ...manager, branchId: null };
        const a = setup({ user: noBranch, config: cfgSalon });
        await a.mount();
        fireEvent.change(await screen.findByLabelText('Rol'), { target: { value: 'COCINA' } });
        fireEvent.click(await screen.findByRole('radio', { name: /POS-80/ }));
        fireEvent.click(screen.getByRole('button', { name: 'Guardar' }));
        expect(await screen.findByRole('alert')).toBeInTheDocument();
        expect(enableCalls(a.calls)).toHaveLength(0);
        expect((await a.sessions.printerConfig())?.role).toBe('SALON');
    });

    it('denied Bluetooth permission: message and nothing saved', async () => {
        const a = setup({ user: manager, granted: false });
        await a.mount();
        expect(await screen.findByText('Sin permiso de Bluetooth')).toBeInTheDocument();
        expect(a.plugin.listBonded).not.toHaveBeenCalled();
        expect(await a.sessions.printerConfig()).toBeNull();
    });

    it('permission revoked at save time: message, nothing saved', async () => {
        const a = setup({ user: manager });
        vi.mocked(a.plugin.requestPermission).mockResolvedValueOnce({ granted: true }).mockResolvedValue({ granted: false });
        await a.mount();
        fireEvent.click(await screen.findByRole('radio', { name: /POS-80/ }));
        fireEvent.click(screen.getByRole('button', { name: 'Guardar' }));
        expect(await screen.findByText('Sin permiso de Bluetooth')).toBeInTheDocument();
        expect(await a.sessions.printerConfig()).toBeNull();
    });

    it('cancelling the reset confirmation sends nothing', async () => {
        const { mount, calls } = setup({ user: manager, config: cfgCocina });
        await mount();
        fireEvent.click(await screen.findByRole('button', { name: 'Reiniciar impresión automática' }));
        fireEvent.click(screen.getByRole('button', { name: 'Cancelar' }));
        expect(enableCalls(calls)).toHaveLength(0);
    });

    it('drops the admin authorization after a successful save', async () => {
        const { mount, calls } = setup({ config: cfgSalon });
        await mount();
        fireEvent.click(await screen.findByRole('button', { name: 'Cambiar (administrador)' }));
        fireEvent.change(screen.getByLabelText('Usuario'), { target: { value: 'admin' } });
        fireEvent.change(screen.getByLabelText('Contraseña'), { target: { value: 'secret' } });
        fireEvent.click(screen.getByRole('button', { name: 'Continuar' }));
        fireEvent.click(await screen.findByRole('radio', { name: /POS-80/ }));
        fireEvent.click(screen.getByRole('button', { name: 'Guardar' }));
        await screen.findByText('Guardado');
        expect(screen.queryByRole('button', { name: 'Guardar' })).not.toBeInTheDocument();
        await waitFor(() => expect(calls.some((c) => pathOf(c) === 'POST /auth/logout')).toBe(true));
    });
});
