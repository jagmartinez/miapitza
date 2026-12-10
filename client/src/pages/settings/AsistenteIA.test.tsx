// @vitest-environment jsdom
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import AsistenteIA from './AsistenteIA';

const mocks = vi.hoisted(() => ({
  status: vi.fn(),
  preAutorizar: vi.fn(),
  revocar: vi.fn(),
  intentosRechazados: vi.fn(),
  propuestas: vi.fn(),
  confirm: vi.fn(),
  user: { id: 1, role: 'ADMIN', roles: ['ADMIN'] } as { id: number; role: string; roles: string[] },
}));

vi.mock('../../services/dotConnector', () => ({
  dotConnectorAPI: {
    status: () => mocks.status(),
    preAutorizar: (r?: boolean) => mocks.preAutorizar(r),
    revocar: () => mocks.revocar(),
    intentosRechazados: () => mocks.intentosRechazados(),
    propuestas: () => mocks.propuestas(),
  },
  DOT_CONNECTOR_CHANGED: 'dot-connector:changed',
}));
vi.mock('../../hooks/useAuth', () => ({ useAuth: () => ({ user: mocks.user }) }));
vi.mock('../../context/ConfirmContext', () => ({ useConfirmDialog: () => ({ confirm: mocks.confirm }) }));
const toast = vi.hoisted(() => ({ success: vi.fn(), error: vi.fn(), warning: vi.fn(), info: vi.fn() }));
vi.mock('../../context/ToastContext', () => ({ useAppToast: () => toast }));

const MCP = 'https://pos.example.test/mcp';
const sinConexion = { habilitado: true, mcpUrl: MCP, conexion: null, ultimaRevocacion: null, avisos: [] };
const conConexion = {
  habilitado: true,
  mcpUrl: MCP,
  conexion: {
    conectadaEn: '2026-12-09T15:00:00.000Z',
    ultimaActividad: null,
    ultimaRevisionNovedades: null,
    permisos: ['Leer informes y pendientes'],
    usuario: null,
    cliente: 'ChatGPT',
    venceEn: null,
    requiere2fa: false,
  },
  ultimaRevocacion: { motivo: 'MANUAL', en: '2026-12-01T10:00:00.000Z' },
  avisos: [],
};
const pre = {
  mcpUrl: MCP,
  expiraEn: '2026-12-09T16:30:00.000Z',
  pasos: ['Abre ChatGPT.', `Pega esta URL: ${MCP}.`, 'Inicia sesión.'],
};

const renderPage = () => render(<MemoryRouter><AsistenteIA /></MemoryRouter>);

describe('AsistenteIA', () => {
  beforeEach(() => {
    mocks.user = { id: 1, role: 'ADMIN', roles: ['ADMIN'] };
    mocks.status.mockReset().mockResolvedValue(sinConexion);
    mocks.preAutorizar.mockReset().mockResolvedValue(pre);
    mocks.revocar.mockReset().mockResolvedValue({ revocadas: 1 });
    mocks.intentosRechazados.mockReset().mockResolvedValue([]);
    mocks.propuestas.mockReset().mockResolvedValue([{ estado: 'pendiente' }, { estado: 'pendiente' }, { estado: 'confirmada' }]);
    mocks.confirm.mockReset().mockResolvedValue(true);
  });

  it('sin conexión: Conectar muestra la URL /mcp y los pasos', async () => {
    renderPage();
    fireEvent.click(await screen.findByRole('button', { name: 'Conectar' }));
    await waitFor(() => expect(mocks.preAutorizar).toHaveBeenCalledWith(false));
    expect(mocks.confirm).not.toHaveBeenCalled();
    expect(await screen.findByText(MCP, { selector: 'code' })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Copiar URL' })).toBeInTheDocument();
    const pasos = screen.getByRole('list', { name: 'Pasos para conectar' });
    expect(within(pasos).getAllByRole('listitem')).toHaveLength(3);
    expect(pasos).toHaveTextContent('Abre ChatGPT.');
    expect(screen.getByText(/Vale 30 minutos/)).toBeInTheDocument();
  });

  it('con conexión activa pide confirmación antes de preAutorizar(true)', async () => {
    mocks.status.mockResolvedValue(conConexion);
    mocks.confirm.mockResolvedValueOnce(false);
    renderPage();
    const conectar = await screen.findByRole('button', { name: 'Reconectar' });
    fireEvent.click(conectar);
    await waitFor(() => expect(mocks.confirm).toHaveBeenCalledWith(
      'Ya hay un asistente conectado. Si conectas otro, el anterior se desconectará.',
      expect.anything(),
    ));
    expect(mocks.preAutorizar).not.toHaveBeenCalled();

    fireEvent.click(conectar);
    await waitFor(() => expect(mocks.preAutorizar).toHaveBeenCalledWith(true));
    expect(await screen.findByText(MCP, { selector: 'code' })).toBeInTheDocument();
  });

  it('muestra la conexión aunque no se conozca el usuario', async () => {
    mocks.status.mockResolvedValue(conConexion);
    renderPage();
    expect(await screen.findByText('Conectado')).toBeInTheDocument();
    expect(screen.getByText('ChatGPT')).toBeInTheDocument();
    expect(screen.getByText('Leer informes y pendientes')).toBeInTheDocument();
    expect(screen.getByText('Sin actividad todavía')).toBeInTheDocument();
    expect(screen.getByText(/Usuario no disponible/)).toBeInTheDocument();
  });

  it('si el servidor responde DOT_CONEXION_ACTIVA, confirma y reintenta con reemplazar', async () => {
    mocks.preAutorizar.mockImplementation((r?: boolean) => (r
      ? Promise.resolve(pre)
      : Promise.reject({ response: { status: 409, data: { code: 'DOT_CONEXION_ACTIVA' } } })));
    renderPage();
    fireEvent.click(await screen.findByRole('button', { name: 'Conectar' }));
    await waitFor(() => expect(mocks.preAutorizar).toHaveBeenLastCalledWith(true));
    expect(mocks.confirm).toHaveBeenCalledTimes(1);
    expect(mocks.status).toHaveBeenCalledTimes(2);
  });

  it('vuelve a consultar el estado al regresar a la pestaña', async () => {
    renderPage();
    await screen.findByRole('button', { name: 'Conectar' });
    document.dispatchEvent(new Event('visibilitychange'));
    await waitFor(() => expect(mocks.status).toHaveBeenCalledTimes(2));
  });

  it('Revocar confirma y llama revocar', async () => {
    mocks.status.mockResolvedValue(conConexion);
    renderPage();
    fireEvent.click(await screen.findByRole('button', { name: 'Revocar' }));
    await waitFor(() => expect(mocks.confirm).toHaveBeenCalled());
    await waitFor(() => expect(mocks.revocar).toHaveBeenCalledTimes(1));
    await waitFor(() => expect(mocks.status).toHaveBeenCalledTimes(2));
  });

  it('Revocar cancelado no llama revocar', async () => {
    mocks.status.mockResolvedValue(conConexion);
    mocks.confirm.mockResolvedValue(false);
    renderPage();
    fireEvent.click(await screen.findByRole('button', { name: 'Revocar' }));
    await waitFor(() => expect(mocks.confirm).toHaveBeenCalled());
    expect(mocks.revocar).not.toHaveBeenCalled();
  });

  it('habilitado false oculta Conectar', async () => {
    mocks.status.mockResolvedValue({ habilitado: false });
    mocks.user = { id: 1, role: 'SUPERADMIN', roles: ['SUPERADMIN'] };
    renderPage();
    expect(await screen.findByText('El asistente IA no está habilitado en este servidor')).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Conectar' })).not.toBeInTheDocument();
    expect(mocks.intentosRechazados).not.toHaveBeenCalled();
  });

  it('intentos rechazados según puedeVerRechazos del servidor, no según el rol', async () => {
    const valor = 'https://chatgpt.com/connector/oauth/otra';
    const malo = 'https://evil.example/cb?x=<b>hola</b>';
    mocks.intentosRechazados.mockResolvedValue([
      { tipo: 'REDIRECT_URI', valor, en: '2026-12-09T12:00:00.000Z', lineaEnv: `DOT_REDIRECT_URI_ALLOWLIST=${valor}`, sospechoso: false },
      { tipo: 'REDIRECT_URI', valor: malo, en: '2026-12-09T11:30:00.000Z', lineaEnv: null, sospechoso: true },
      { tipo: 'CLIENTE', valor: 'cliente-x', en: '2026-12-09T11:00:00.000Z', lineaEnv: null, sospechoso: false },
    ]);

    // SUPERADMIN de una empresa cliente: el servidor dice que no.
    mocks.user = { id: 2, role: 'SUPERADMIN', roles: ['SUPERADMIN'] };
    mocks.status.mockResolvedValue({ ...sinConexion, puedeVerRechazos: false });
    const tenant = renderPage();
    await screen.findByRole('button', { name: 'Conectar' });
    expect(screen.queryByText('Intentos rechazados')).not.toBeInTheDocument();
    expect(mocks.intentosRechazados).not.toHaveBeenCalled();
    tenant.unmount();

    mocks.status.mockResolvedValue({ ...sinConexion, puedeVerRechazos: true });
    renderPage();
    expect(await screen.findByRole('heading', { name: 'Intentos rechazados' })).toBeInTheDocument();
    const table = await screen.findByRole('table', { name: 'Intentos rechazados' });
    expect(within(table).getByText(malo)).toBeInTheDocument();
    expect(table.querySelector('a')).toBeNull();
    expect(table.querySelector('b')).toBeNull();
    // Solo la de chatgpt.com se ofrece; la otra se marca sospechosa y sin botón.
    expect(within(table).getAllByRole('button', { name: 'Copiar valor' })).toHaveLength(1);
    expect(within(table).getByText('Sospechoso — no lo agregues')).toBeInTheDocument();
    expect(within(table).getByText(/agrega este valor a la lista \(separado por coma\)/i)).toBeInTheDocument();

    const writeText = vi.fn().mockResolvedValue(undefined);
    Object.defineProperty(navigator, 'clipboard', { value: { writeText }, configurable: true });
    fireEvent.click(within(table).getByRole('button', { name: 'Copiar valor' }));
    await waitFor(() => expect(writeText).toHaveBeenCalledWith(valor));
  });

  it('antes de Conectar indica que primero se pulsa Conectar (vale 30 min)', async () => {
    renderPage();
    await screen.findByRole('button', { name: 'Conectar' });
    expect(screen.getByText(/Primero pulsa Conectar aquí \(vale 30 min\)/)).toBeInTheDocument();
  });

  it('avisa al banner tras conectar y tras el refresco al volver a la pestaña', async () => {
    const escucha = vi.fn();
    window.addEventListener('dot-connector:changed', escucha);
    renderPage();
    fireEvent.click(await screen.findByRole('button', { name: 'Conectar' }));
    await waitFor(() => expect(escucha).toHaveBeenCalledTimes(1));
    document.dispatchEvent(new Event('visibilitychange'));
    await waitFor(() => expect(escucha).toHaveBeenCalledTimes(2));
    window.removeEventListener('dot-connector:changed', escucha);
  });

  it('un refresco en segundo plano fallido conserva la pantalla', async () => {
    renderPage();
    await screen.findByRole('button', { name: 'Conectar' });
    toast.error.mockClear();
    mocks.status.mockRejectedValueOnce(new Error('red'));
    document.dispatchEvent(new Event('visibilitychange'));
    await waitFor(() => expect(mocks.status).toHaveBeenCalledTimes(2));
    await act(async () => { await Promise.resolve(); });
    expect(screen.getByRole('button', { name: 'Conectar' })).toBeInTheDocument();
    expect(screen.queryByRole('alert')).not.toBeInTheDocument();
    expect(toast.error).not.toHaveBeenCalled();
  });

  it('una respuesta atrasada no pisa una más reciente', async () => {
    renderPage();
    await screen.findByText('Sin conexión');
    let resolverViejo: (v: unknown) => void = () => undefined;
    mocks.status
      .mockReturnValueOnce(new Promise((r) => { resolverViejo = r; }))
      .mockResolvedValueOnce(sinConexion);
    document.dispatchEvent(new Event('visibilitychange'));
    document.dispatchEvent(new Event('visibilitychange'));
    await waitFor(() => expect(mocks.status).toHaveBeenCalledTimes(3));
    await act(async () => { resolverViejo(conConexion); await Promise.resolve(); });
    expect(screen.getByText('Sin conexión')).toBeInTheDocument();
    expect(screen.queryByText('Conectado')).not.toBeInTheDocument();
  });

  it('si el reintento con reemplazar también responde 409, avisa con un toast', async () => {
    mocks.preAutorizar.mockRejectedValue({ response: { status: 409, data: { code: 'DOT_CONEXION_ACTIVA' } } });
    toast.error.mockClear();
    renderPage();
    fireEvent.click(await screen.findByRole('button', { name: 'Conectar' }));
    await waitFor(() => expect(mocks.preAutorizar).toHaveBeenLastCalledWith(true));
    await waitFor(() => expect(toast.error).toHaveBeenCalledWith('No se pudo reemplazar la conexión activa. Vuelve a intentarlo.'));
  });

  it('si se cancela la confirmación tras el 409, no reintenta ni muestra error', async () => {
    mocks.preAutorizar.mockRejectedValue({ response: { status: 409, data: { code: 'DOT_CONEXION_ACTIVA' } } });
    mocks.confirm.mockResolvedValue(false);
    toast.error.mockClear();
    renderPage();
    fireEvent.click(await screen.findByRole('button', { name: 'Conectar' }));
    await waitFor(() => expect(mocks.confirm).toHaveBeenCalled());
    await act(async () => { await Promise.resolve(); });
    expect(mocks.preAutorizar).toHaveBeenCalledTimes(1);
    expect(toast.error).not.toHaveBeenCalled();
  });

  it('la última desconexión solo se muestra sin conexión activa', async () => {
    mocks.status.mockResolvedValue(conConexion);
    const activa = renderPage();
    await screen.findByText('Conectado');
    expect(screen.queryByText(/Última desconexión/)).not.toBeInTheDocument();
    activa.unmount();

    mocks.status.mockResolvedValue({ ...sinConexion, ultimaRevocacion: { motivo: 'SEGURIDAD', en: '2026-12-01T10:00:00.000Z' } });
    renderPage();
    expect(await screen.findByText(/Última desconexión: .*\(por seguridad\)/)).toBeInTheDocument();
  });

  it('enlaza a la bitácora', async () => {
    renderPage();
    const link = await screen.findByRole('link', { name: 'Ver bitácora' });
    expect(link).toHaveAttribute('href', '/reporteria/audit');
  });
  it('enlace a Propuestas con el número de pendientes', async () => {
    renderPage();
    const enlace = await screen.findByRole('link', { name: 'Propuestas del asistente (2)' });
    expect(enlace).toHaveAttribute('href', '/configuracion/asistente-ia/propuestas');
  });

  it('si no se pueden leer las propuestas (p. ej. sin 2FA) el enlace sale sin número', async () => {
    mocks.propuestas.mockRejectedValue(new Error('403'));
    renderPage();
    expect(await screen.findByRole('link', { name: 'Propuestas del asistente' })).toBeInTheDocument();
  });

  it('aviso de dominio visible', async () => {
    renderPage();
    expect(await screen.findByText(`Al autorizar, solo inicia sesión si la dirección empieza con ${new URL(MCP).origin}`)).toBeInTheDocument();
  });

  it('conexion.requiere2fa true → aviso de 2FA con enlace a seguridad; false → no', async () => {
    mocks.status.mockResolvedValue({ ...conConexion, conexion: { ...conConexion.conexion, requiere2fa: true } });
    const { unmount } = renderPage();
    expect(await screen.findByText(/Activa la verificación en dos pasos para decidir propuestas del asistente/)).toBeInTheDocument();
    expect(screen.getByRole('link', { name: 'Ir a seguridad de la cuenta' })).toHaveAttribute('href', '/profile?tab=seguridad');
    unmount();
    mocks.status.mockResolvedValue(conConexion);
    renderPage();
    await screen.findByText('Conectado');
    expect(screen.queryByText(/Activa la verificación en dos pasos/)).toBeNull();
  });

  it('VENCIDA traducido', async () => {
    mocks.status.mockResolvedValue({ ...sinConexion, ultimaRevocacion: { motivo: 'VENCIDA', en: '2026-12-01T10:00:00.000Z' } });
    renderPage();
    expect(await screen.findByText(/vencida a los 30 días/)).toBeInTheDocument();
  });

  it("muestra 'vence el' y el enlace a Topes del asistente", async () => {
    mocks.status.mockResolvedValue({ ...conConexion, conexion: { ...conConexion.conexion, venceEn: '2027-01-08T15:00:00.000Z' } });
    renderPage();
    expect(await screen.findByText(/El permiso para proponer decisiones vence el/)).toBeInTheDocument();
    expect(screen.getByRole('link', { name: 'Topes del asistente' })).toHaveAttribute('href', '/settings?seccion=asistente-ia');
  });

  it("muestra 'Sin revisiones todavía' si el asistente nunca leyó novedades", async () => {
    mocks.status.mockResolvedValue(conConexion);
    renderPage();
    expect(await screen.findByText('Última revisión de novedades')).toBeInTheDocument();
    expect(screen.getByText('Sin revisiones todavía')).toBeInTheDocument();
  });

  it('muestra la fecha de la última revisión de novedades', async () => {
    mocks.status.mockResolvedValue({ ...conConexion, conexion: { ...conConexion.conexion, ultimaRevisionNovedades: '2026-12-10T14:30:00.000Z' } });
    renderPage();
    expect(await screen.findByText('Última revisión de novedades')).toBeInTheDocument();
    expect(screen.queryByText('Sin revisiones todavía')).not.toBeInTheDocument();
    const dd = screen.getByText('Última revisión de novedades').nextElementSibling as HTMLElement;
    expect(dd.textContent).toMatch(/2026/);
  });

  it('enlace Configurar avisos a /settings (y solo con conexión no hay revisión que mostrar)', async () => {
    mocks.status.mockResolvedValue(conConexion);
    renderPage();
    expect(await screen.findByRole('link', { name: 'Configurar avisos' })).toHaveAttribute('href', '/settings?seccion=asistente-ia');
  });

  it('sin conexión no hay fila de revisión de novedades', async () => {
    renderPage();
    expect(await screen.findByText('No hay ningún asistente conectado a esta empresa.')).toBeInTheDocument();
    expect(screen.queryByText('Última revisión de novedades')).not.toBeInTheDocument();
  });
});
