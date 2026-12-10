// @vitest-environment jsdom
import { act, render, screen, waitFor } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import DotConnectorBanner from './DotConnectorBanner';
import { dotApagadoEnSesion } from './dotConnectorSession';

const mocks = vi.hoisted(() => ({
  status: vi.fn(),
  user: { id: 1, role: 'ADMIN', roles: ['ADMIN'] } as { id: number; role: string; roles: string[] },
}));

vi.mock('../services/dotConnector', () => ({
  dotConnectorAPI: { status: () => mocks.status() },
  DOT_CONNECTOR_CHANGED: 'dot-connector:changed',
}));
vi.mock('../hooks/useAuth', () => ({ useAuth: () => ({ user: mocks.user }) }));

const MENSAJE = 'El asistente IA se desconectó por seguridad. Conéctalo de nuevo si fuiste tú.';

const renderBanner = (path = '/dashboard') => render(
  <MemoryRouter initialEntries={[path]}><DotConnectorBanner /></MemoryRouter>,
);

describe('DotConnectorBanner', () => {
  beforeEach(() => {
    dotApagadoEnSesion.olvidar();
    mocks.user = { id: 1, role: 'ADMIN', roles: ['ADMIN'] };
    mocks.status.mockReset().mockResolvedValue({
      habilitado: true,
      mcpUrl: 'https://pos.example.test/mcp',
      conexion: null,
      ultimaRevocacion: { motivo: 'SEGURIDAD', en: '2026-12-09T10:00:00.000Z' },
      avisos: [
        { tipo: 'REVOCADO_POR_SEGURIDAD', mensaje: MENSAJE, en: '2026-12-09T10:00:00.000Z' },
        { tipo: 'INTENTOS_RECHAZADOS', mensaje: 'Otro aviso', en: '2026-12-09T09:00:00.000Z' },
      ],
    });
  });

  it('muestra REVOCADO_POR_SEGURIDAD', async () => {
    renderBanner();
    expect(await screen.findByText(MENSAJE)).toBeInTheDocument();
    expect(screen.queryByText('Otro aviso')).not.toBeInTheDocument();
    expect(screen.getByRole('link', { name: `${MENSAJE} Ir a Asistente IA` })).toHaveAttribute('href', '/configuracion/asistente-ia');
    expect(screen.getByText('Asistente IA desconectado')).toBeInTheDocument();
  });

  it('no se muestra para MESERO', async () => {
    mocks.user = { id: 3, role: 'MESERO', roles: ['MESERO'] };
    const { container } = renderBanner();
    await act(async () => { await Promise.resolve(); });
    expect(mocks.status).not.toHaveBeenCalled();
    expect(container).toBeEmptyDOMElement();
  });

  it('no muestra nada sin avisos, con el conector apagado o si falla la consulta', async () => {
    mocks.status.mockRejectedValueOnce(new Error('red'));
    const err = renderBanner();
    await waitFor(() => expect(mocks.status).toHaveBeenCalledTimes(1));
    expect(err.container).toBeEmptyDOMElement();
    err.unmount();

    mocks.status.mockResolvedValueOnce({ habilitado: false });
    const off = renderBanner();
    await waitFor(() => expect(mocks.status).toHaveBeenCalledTimes(2));
    expect(off.container).toBeEmptyDOMElement();
  });

  it('con el conector apagado no vuelve a consultar en la sesión (ni al navegar ni al montar de nuevo)', async () => {
    mocks.status.mockResolvedValue({ habilitado: false });
    const first = renderBanner('/dashboard');
    await waitFor(() => expect(mocks.status).toHaveBeenCalledTimes(1));
    first.unmount();
    const again = renderBanner('/ventas');
    await act(async () => { await Promise.resolve(); });
    act(() => { window.dispatchEvent(new Event('dot-connector:changed')); });
    await act(async () => { await Promise.resolve(); });
    expect(mocks.status).toHaveBeenCalledTimes(1);
    expect(again.container).toBeEmptyDOMElement();
  });

  it('un error de red no se recuerda como apagado', async () => {
    mocks.status.mockRejectedValueOnce(new Error('red'));
    const first = renderBanner();
    await waitFor(() => expect(mocks.status).toHaveBeenCalledTimes(1));
    first.unmount();
    renderBanner();
    expect(await screen.findByText(MENSAJE)).toBeInTheDocument();
    expect(mocks.status).toHaveBeenCalledTimes(2);
  });

  it('vuelve a consultar cuando la pantalla avisa un cambio', async () => {
    renderBanner();
    await screen.findByText(MENSAJE);
    mocks.status.mockResolvedValueOnce({ habilitado: true, mcpUrl: 'x', conexion: null, ultimaRevocacion: null, avisos: [] });
    act(() => { window.dispatchEvent(new Event('dot-connector:changed')); });
    await waitFor(() => expect(screen.queryByText(MENSAJE)).not.toBeInTheDocument());
  });
});
