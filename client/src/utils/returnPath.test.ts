// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('../services/db', () => ({ db: {} }));
vi.mock('../services/offlineManager', () => ({
  offlineManager: { enqueueRequest: vi.fn(), isOnline: vi.fn(() => true), getStatus: vi.fn(() => false), getCachedData: vi.fn() },
}));

import api from '../services/api';
import { rememberReturnPath, takeReturnPath } from './returnPath';

const RUTA = '/configuracion/asistente-ia/propuestas?p=5';

describe('returnPath', () => {
  beforeEach(() => sessionStorage.clear());
  afterEach(() => vi.unstubAllGlobals());

  it('guarda la ruta de propuestas y takeReturnPath la devuelve una vez y luego null', () => {
    rememberReturnPath(RUTA);
    expect(takeReturnPath()).toBe(RUTA);
    expect(takeReturnPath()).toBeNull();
  });

  it('acepta la ruta sin consulta', () => {
    rememberReturnPath('/configuracion/asistente-ia/propuestas');
    expect(takeReturnPath()).toBe('/configuracion/asistente-ia/propuestas');
  });

  it.each([
    '//evil.com',
    '/\\evil.com',
    'https://evil.com',
    '/dashboard',
    '/login',
    '/configuracion/asistente-ia/propuestas/../../x',
    '/configuracion/asistente-iaX',
    '/configuracion/asistente-ia/propuestas?p=1\\evil',
  ])('no guarda %s', (ruta) => {
    rememberReturnPath(ruta);
    expect(sessionStorage.getItem('miapitza:returnPath')).toBeNull();
    expect(takeReturnPath()).toBeNull();
  });

  it('un valor manipulado en sessionStorage → null (y se borra)', () => {
    sessionStorage.setItem('miapitza:returnPath', 'https://evil.com');
    expect(takeReturnPath()).toBeNull();
    sessionStorage.setItem('miapitza:returnPath', '//evil.com');
    expect(takeReturnPath()).toBeNull();
    expect(sessionStorage.getItem('miapitza:returnPath')).toBeNull();
  });

  it('sesión vencida: el interceptor de 401 guarda la ruta', async () => {
    const location = { pathname: '/configuracion/asistente-ia/propuestas', search: '?p=5', href: '' };
    vi.stubGlobal('location', location);
    const adapter = (config: unknown) => Promise.reject(Object.assign(new Error('401'), {
      isAxiosError: true,
      config,
      response: { status: 401, data: { message: 'Token inválido o expirado' }, headers: {}, config },
    }));
    await expect(api.get('/algo', { adapter, skipOfflineCache: true } as never)).rejects.toBeTruthy();
    expect(location.href).toBe('/login');
    expect(takeReturnPath()).toBe(RUTA);
  });

  it('un 401 de código 2FA inválido del step-up no cierra la sesión ni guarda la ruta', async () => {
    const location = { pathname: '/configuracion/asistente-ia/propuestas', search: '', href: '' };
    vi.stubGlobal('location', location);
    const adapter = (config: unknown) => Promise.reject(Object.assign(new Error('401'), {
      isAxiosError: true,
      config,
      response: { status: 401, data: { code: 'STEP_UP_INVALIDO', message: 'Código inválido' }, headers: {}, config },
    }));
    await expect(api.get('/dot-connector/proposals', { adapter, skipOfflineCache: true } as never)).rejects.toBeTruthy();
    expect(location.href).toBe('');
    expect(takeReturnPath()).toBeNull();
  });
});
