// @vitest-environment jsdom
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { MemoryRouter, Route, Routes, useLocation } from 'react-router-dom';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { PropuestaVista } from '../../services/dotConnector';
import PropuestasAsistente from './PropuestasAsistente';
import PrivateRoute from '../../components/PrivateRoute';
import Login from '../Login';
import { rememberReturnPath, takeReturnPath } from '../../utils/returnPath';

const mocks = vi.hoisted(() => ({
  propuestas: vi.fn(),
  confirmar: vi.fn(),
  rechazar: vi.fn(),
  auth: { user: null as null | { id: number }, mustChangePassword: false, passwordExpired: false, isLoading: false, login: vi.fn() },
}));
const toast = vi.hoisted(() => ({ success: vi.fn(), error: vi.fn(), warning: vi.fn(), info: vi.fn() }));

vi.mock('../../services/dotConnector', () => ({
  dotConnectorAPI: {
    propuestas: () => mocks.propuestas(),
    confirmarPropuestas: (ids: number[], codigo: string) => mocks.confirmar(ids, codigo),
    rechazarPropuestas: (ids: number[], codigo: string) => mocks.rechazar(ids, codigo),
  },
}));
vi.mock('../../context/ToastContext', () => ({ useAppToast: () => toast }));
vi.mock('../../hooks/useAuth', () => ({ useAuth: () => mocks.auth }));

const base = { minutosAprobados: null, venceEn: '2026-12-11T15:00:00.000Z', cerradaEn: null, mensajeCierre: null };

function overtime(id: number, over: Partial<PropuestaVista> = {}, motivo = 'Cumplió el cierre'): PropuestaVista {
  return {
    ...base, id, estado: 'pendiente', tipo: 'HORAS_EXTRA', decision: 'APROBAR', minutosAprobados: 60,
    resumen: { empleado: 'Ana López', minutos: 60, dias: null },
    detalle: {
      motivoDecision: motivo,
      solicitud: {
        id: 100 + id, estadoActual: 'PENDING', empleado: 'Ana López', puesto: 'Mesera', sucursal: 'Centro',
        fecha: '2026-12-08', minutosSolicitados: 60, motivoEmpleado: 'Me quedé a cerrar',
      },
    },
    ...over,
  };
}

function permiso(id: number, over: Partial<PropuestaVista> = {}): PropuestaVista {
  return {
    ...base, id, estado: 'pendiente', tipo: 'PERMISO', decision: 'RECHAZAR',
    resumen: { empleado: 'Juan Pérez', minutos: null, dias: 3 },
    detalle: {
      motivoDecision: 'No hay cobertura',
      solicitud: {
        id: 200 + id, estadoActual: 'PENDING', empleado: 'Juan Pérez', puesto: 'Cocinero', sucursal: 'Centro',
        desde: '2026-12-20', hasta: '2026-12-22', cantidad: 3, unidad: 'DAYS', tipoPermiso: 'Vacaciones', motivoEmpleado: 'Viaje',
      },
    },
    ...over,
  };
}

const cerrada = (id: number, estado: PropuestaVista['estado'], mensajeCierre: string | null = null): PropuestaVista => ({
  ...base, id, estado, tipo: 'PERMISO', decision: 'APROBAR', cerradaEn: '2026-12-09T10:00:00.000Z', mensajeCierre,
  resumen: null, detalle: null,
});

const renderPage = (url = '/configuracion/asistente-ia/propuestas') => render(
  <MemoryRouter initialEntries={[url]}><PropuestasAsistente /></MemoryRouter>,
);

const apiError = (status: number, code: string, message: string) => Object.assign(new Error(message), { response: { status, data: { success: false, status, code, message } } });
const marcar = async (id: number) => fireEvent.click(await screen.findByRole('checkbox', { name: `Seleccionar propuesta ${id}` }));
const pie = (name: string | RegExp) => screen.getByRole('button', { name });
const dialogo = () => screen.getByRole('dialog');

describe('PropuestasAsistente', () => {
  beforeEach(() => {
    mocks.propuestas.mockReset().mockResolvedValue([overtime(1), overtime(2), permiso(3)]);
    mocks.confirmar.mockReset().mockResolvedValue([]);
    mocks.rechazar.mockReset().mockResolvedValue([]);
    Object.values(toast).forEach((f) => f.mockReset());
  });
  afterEach(() => { vi.restoreAllMocks(); vi.useRealTimers(); });

  it('?p=5 selecciona y abre el detalle, y replaceState quita p', async () => {
    mocks.propuestas.mockResolvedValue([overtime(5), overtime(6)]);
    const replace = vi.spyOn(window.history, 'replaceState');
    renderPage('/configuracion/asistente-ia/propuestas?p=5');
    expect(await screen.findByRole('checkbox', { name: 'Seleccionar propuesta 5' })).toBeChecked();
    expect(screen.getByRole('checkbox', { name: 'Seleccionar propuesta 6' })).not.toBeChecked();
    expect(within(screen.getByRole('dialog', { name: 'Detalle de la propuesta' })).getByText('Mesera')).toBeInTheDocument();
    expect(pie('Confirmar seleccionadas (1)')).toBeEnabled();
    expect(replace).toHaveBeenCalled();
    expect(String(replace.mock.calls[0][2])).not.toContain('p=');
  });

  it('?p= de una propuesta ajena o inexistente → aviso', async () => {
    renderPage('/configuracion/asistente-ia/propuestas?p=999');
    expect(await screen.findByText('Esa propuesta no existe o no es para tu usuario.')).toBeInTheDocument();
  });

  it("motivo '<script>x</script>' como texto", async () => {
    mocks.propuestas.mockResolvedValue([overtime(1, {}, '<script>x</script>')]);
    renderPage('/configuracion/asistente-ia/propuestas?p=1');
    const detalle = await screen.findByRole('dialog', { name: 'Detalle de la propuesta' });
    expect(within(detalle).getByText('<script>x</script>')).toBeInTheDocument();
    expect(document.querySelector('script')).toBeNull();
    expect(within(detalle).getByText(/se guardará con la marca \[Propuesto por el asistente\]/)).toBeInTheDocument();
    expect(within(detalle).getByText('Motivo del empleado (escrito por el empleado)')).toBeInTheDocument();
  });

  it('la tabla usa la frase exacta de cada propuesta', async () => {
    mocks.propuestas.mockResolvedValue([overtime(1), overtime(2, { decision: 'RECHAZAR', minutosAprobados: null }), permiso(3), permiso(4, { decision: 'APROBAR' })]);
    renderPage();
    expect(await screen.findByText('Aprobar 60 min de horas extra')).toBeInTheDocument();
    expect(screen.getByText('Rechazar horas extra')).toBeInTheDocument();
    expect(screen.getByText('Rechazar permiso «Vacaciones»')).toBeInTheDocument();
    expect(screen.getByText('Aprobar permiso «Vacaciones»')).toBeInTheDocument();
  });

  it('sin propuestas pendientes no se muestran las acciones del pie ni su nota', async () => {
    mocks.propuestas.mockResolvedValue([cerrada(9, 'confirmada')]);
    renderPage();
    expect(await screen.findByText('No hay propuestas pendientes.')).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /Confirmar seleccionadas/ })).toBeNull();
    expect(screen.queryByRole('button', { name: /Rechazar propuesta/ })).toBeNull();
    expect(screen.queryByText(/Rechazar propuesta no cambia la solicitud/)).toBeNull();
  });

  it('con n = 0 los botones del pie están deshabilitados; en el diálogo, sin código el botón de envío está deshabilitado', async () => {
    renderPage();
    await screen.findByRole('checkbox', { name: 'Seleccionar propuesta 1' });
    expect(pie('Confirmar seleccionadas (0)')).toBeDisabled();
    expect(pie('Rechazar propuesta')).toBeDisabled();
    expect(screen.getByText('Rechazar propuesta no cambia la solicitud: seguirá pendiente en MiaPitza.')).toBeInTheDocument();
    await marcar(1);
    fireEvent.click(pie('Confirmar seleccionadas (1)'));
    const d = dialogo();
    expect(within(d).getByRole('button', { name: 'Confirmar' })).toBeDisabled();
    fireEvent.change(within(d).getByLabelText(/Código de verificación/), { target: { value: '123456' } });
    expect(within(d).getByRole('button', { name: 'Confirmar' })).toBeEnabled();
  });

  it('el resumen lista solo lo seleccionado, con empleado, tipo, decisión y minutos o días', async () => {
    renderPage();
    await marcar(1);
    await marcar(3);
    fireEvent.click(pie('Confirmar seleccionadas (2)'));
    const d = dialogo();
    expect(within(d).getByText('Vas a confirmar 2 propuestas')).toBeInTheDocument();
    const lineas = within(within(d).getByRole('list', { name: 'Resumen de propuestas' })).getAllByRole('listitem').map((l) => l.textContent);
    expect(lineas).toEqual(['Ana López · Horas extra · Aprobar · 60 min', 'Juan Pérez · Permiso «Vacaciones» · Rechazar · 3 días']);
    expect(within(d).getByText('Código de verificación (usa uno nuevo, no el que usaste para entrar)')).toBeInTheDocument();
    expect(within(d).queryByText('Las solicitudes seguirán pendientes en MiaPitza.')).toBeNull();
  });

  it('recargar la tabla con el diálogo abierto no cambia los ids enviados', async () => {
    renderPage();
    await marcar(1);
    await marcar(2);
    fireEvent.click(pie('Confirmar seleccionadas (2)'));
    // La tabla se vuelve a cargar con otra lista mientras el diálogo sigue abierto.
    mocks.propuestas.mockResolvedValue([overtime(9)]);
    mocks.confirmar.mockResolvedValue([{ id: 1, resultado: 'confirmada', mensaje: null }, { id: 2, resultado: 'confirmada', mensaje: null }]);
    fireEvent.change(within(dialogo()).getByLabelText(/Código de verificación/), { target: { value: '123456' } });
    fireEvent.click(within(dialogo()).getByRole('button', { name: 'Confirmar' }));
    await waitFor(() => expect(mocks.confirmar).toHaveBeenCalledWith([1, 2], '123456'));
  });

  it('doble clic en el botón del diálogo → confirmarPropuestas([a,b], código) una sola vez; el código se borra', async () => {
    renderPage();
    await marcar(1);
    await marcar(2);
    fireEvent.click(pie('Confirmar seleccionadas (2)'));
    let resolver!: (v: unknown) => void;
    mocks.confirmar.mockReturnValue(new Promise((r) => { resolver = r; }));
    const campo = within(dialogo()).getByLabelText(/Código de verificación/) as HTMLInputElement;
    fireEvent.change(campo, { target: { value: '123456' } });
    const boton = within(dialogo()).getByRole('button', { name: 'Confirmar' });
    fireEvent.click(boton);
    fireEvent.click(boton);
    expect(mocks.confirmar).toHaveBeenCalledTimes(1);
    expect(mocks.confirmar).toHaveBeenCalledWith([1, 2], '123456');
    expect(campo.value).toBe('');
    await act(async () => { resolver([{ id: 1, resultado: 'confirmada', mensaje: null }, { id: 2, resultado: 'confirmada', mensaje: null }]); });
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    expect(toast.success).toHaveBeenCalledTimes(1);
    expect(mocks.propuestas.mock.calls.length).toBeGreaterThan(1);
  });

  it('Rechazar propuestas → diálogo con "seguirán pendientes" → rechazarPropuestas([a,b], código)', async () => {
    renderPage();
    await marcar(1);
    await marcar(2);
    fireEvent.click(pie('Rechazar propuestas (2)'));
    const d = dialogo();
    expect(within(d).getByText('Vas a rechazar 2 propuestas')).toBeInTheDocument();
    expect(within(d).getByText('Las solicitudes seguirán pendientes en MiaPitza.')).toBeInTheDocument();
    mocks.rechazar.mockResolvedValue([{ id: 1, resultado: 'descartada', mensaje: null }, { id: 2, resultado: 'descartada', mensaje: null }]);
    fireEvent.change(within(d).getByLabelText(/Código de verificación/), { target: { value: 'abc123def456' } });
    fireEvent.click(within(d).getByRole('button', { name: 'Rechazar' }));
    await waitFor(() => expect(mocks.rechazar).toHaveBeenCalledWith([1, 2], 'abc123def456'));
    expect(mocks.confirmar).not.toHaveBeenCalled();
  });

  it("propuesta RECHAZAR muestra 'Rechazar …' y el botón del pie sigue siendo 'Confirmar seleccionadas'", async () => {
    mocks.propuestas.mockResolvedValue([permiso(3)]);
    renderPage();
    expect(await screen.findByText('Rechazar permiso «Vacaciones»')).toBeInTheDocument();
    await marcar(3);
    expect(pie('Confirmar seleccionadas (1)')).toBeEnabled();
    expect(pie('Rechazar propuesta')).toBeEnabled();
  });

  it("401 → 'Código inválido o ya usado; espera el siguiente código' dentro del diálogo, que sigue abierto", async () => {
    renderPage();
    await marcar(1);
    fireEvent.click(pie('Confirmar seleccionadas (1)'));
    mocks.confirmar.mockRejectedValue(apiError(401, 'STEP_UP_INVALIDO', 'Código inválido o ya usado; espera el siguiente código'));
    fireEvent.change(within(dialogo()).getByLabelText(/Código de verificación/), { target: { value: '000000' } });
    fireEvent.click(within(dialogo()).getByRole('button', { name: 'Confirmar' }));
    expect(await within(dialogo()).findByText('Código inválido o ya usado; espera el siguiente código')).toBeInTheDocument();
    expect(dialogo()).toBeInTheDocument();
    expect((within(dialogo()).getByLabelText(/Código de verificación/) as HTMLInputElement).value).toBe('');
  });

  it('429 muestra el mensaje del servidor dentro del diálogo', async () => {
    renderPage();
    await marcar(1);
    fireEvent.click(pie('Confirmar seleccionadas (1)'));
    mocks.confirmar.mockRejectedValue(apiError(429, 'STEP_UP_BLOQUEADO', 'Demasiados intentos; espera unos minutos'));
    fireEvent.change(within(dialogo()).getByLabelText(/Código de verificación/), { target: { value: '000000' } });
    fireEvent.click(within(dialogo()).getByRole('button', { name: 'Confirmar' }));
    expect(await within(dialogo()).findByText('Demasiados intentos; espera unos minutos')).toBeInTheDocument();
  });

  it('403 REQUIERE_2FA → aviso de 2FA con enlace a /profile?tab=seguridad y sin acciones', async () => {
    mocks.propuestas.mockRejectedValue(apiError(403, 'REQUIERE_2FA', 'Activa la verificación en dos pasos para decidir propuestas del asistente'));
    renderPage();
    expect(await screen.findByText(/Activa la verificación en dos pasos para decidir propuestas del asistente/)).toBeInTheDocument();
    expect(screen.getByRole('link', { name: /seguridad/i })).toHaveAttribute('href', '/profile?tab=seguridad');
    expect(screen.queryByRole('button', { name: /Confirmar seleccionadas/ })).toBeNull();
    expect(screen.queryByLabelText(/Código de verificación/)).toBeNull();
  });

  it('resultado aplicando → vuelve a consultar y muestra Aplicada', async () => {
    renderPage();
    await marcar(1);
    fireEvent.click(pie('Confirmar seleccionadas (1)'));
    vi.useFakeTimers({ shouldAdvanceTime: true });
    mocks.confirmar.mockResolvedValue([{ id: 1, resultado: 'aplicando', mensaje: null }]);
    mocks.propuestas
      .mockResolvedValueOnce([cerrada(1, 'aplicando')])
      .mockResolvedValue([cerrada(1, 'confirmada')]);
    fireEvent.change(within(dialogo()).getByLabelText(/Código de verificación/), { target: { value: '123456' } });
    fireEvent.click(within(dialogo()).getByRole('button', { name: 'Confirmar' }));
    await waitFor(() => expect(mocks.confirmar).toHaveBeenCalled());
    await act(async () => { await vi.advanceTimersByTimeAsync(1100); });
    expect(await screen.findByText('Aplicada')).toBeInTheDocument();
  });

  it('muestra los textos de Recientes y el mensajeCierre del servidor en cancelada', async () => {
    mocks.propuestas.mockResolvedValue([
      cerrada(1, 'descartada'), cerrada(2, 'vencida'),
      cerrada(3, 'cancelada', 'Se canceló porque cambiaste tu contraseña o se revocó la conexión del asistente; pídele que la proponga de nuevo cuando lo reconectes.'),
      cerrada(4, 'fallida', 'El empleado no tiene saldo suficiente para aprobar este permiso.'),
    ]);
    renderPage();
    expect(await screen.findByText('Rechazaste esta propuesta; la solicitud sigue pendiente en MiaPitza.')).toBeInTheDocument();
    expect(screen.getByText('Venció; pide al asistente una nueva o decide en MiaPitza.')).toBeInTheDocument();
    expect(screen.getByText(/Se canceló porque cambiaste tu contraseña/)).toBeInTheDocument();
    expect(screen.getByText('El empleado no tiene saldo suficiente para aprobar este permiso.')).toBeInTheDocument();
    expect(screen.queryByRole('checkbox')).toBeNull();
  });

  it('dentro de un iframe no muestra acciones ni consulta', async () => {
    const real = Object.getOwnPropertyDescriptor(window, 'top');
    Object.defineProperty(window, 'top', { configurable: true, value: {} });
    try {
      renderPage();
      expect(await screen.findByText('Abre esta página directamente en MiaPitza')).toBeInTheDocument();
      expect(screen.queryByRole('button', { name: /Confirmar seleccionadas/ })).toBeNull();
      expect(mocks.propuestas).not.toHaveBeenCalled();
    } finally {
      if (real) Object.defineProperty(window, 'top', real); else delete (window as unknown as Record<string, unknown>).top;
    }
  });
});

describe('PrivateRoute + Login conservan la ruta de propuestas', () => {
  const Ubicacion = () => <div data-testid="ubicacion">{useLocation().pathname + useLocation().search}</div>;
  const rutas = (
    <Routes>
      <Route path="/login" element={<Login />} />
      <Route path="/change-password" element={<div>cambiar contraseña</div>} />
      <Route path="/dashboard" element={<PrivateRoute><Ubicacion /></PrivateRoute>} />
      <Route path="/configuracion/asistente-ia/propuestas" element={<PrivateRoute><Ubicacion /></PrivateRoute>} />
    </Routes>
  );
  const ingresar = async () => {
    fireEvent.change(await screen.findByLabelText('Usuario'), { target: { value: 'dueno' } });
    fireEvent.change(screen.getByLabelText('Contraseña'), { target: { value: 'x' } });
    fireEvent.click(screen.getByRole('button', { name: /Iniciar sesión|Ingresar|Entrar/i }));
  };

  beforeEach(() => {
    sessionStorage.clear();
    mocks.auth.user = null;
    mocks.auth.mustChangePassword = false;
    mocks.auth.login.mockReset().mockImplementation(async () => { mocks.auth.user = { id: 1 }; return {}; });
  });

  it('sin usuario en /configuracion/asistente-ia/propuestas?p=5 → login → regresa a esa ruta', async () => {
    render(<MemoryRouter initialEntries={['/configuracion/asistente-ia/propuestas?p=5']}>{rutas}</MemoryRouter>);
    await ingresar();
    expect((await screen.findByTestId('ubicacion')).textContent).toBe('/configuracion/asistente-ia/propuestas?p=5');
    expect(takeReturnPath()).toBeNull();
  });

  it('login → cambio de contraseña obligatorio → la ruta ya se consumió y se cae en /dashboard', async () => {
    mocks.auth.login.mockImplementation(async () => { mocks.auth.user = { id: 1 }; mocks.auth.mustChangePassword = true; return {}; });
    const { unmount } = render(<MemoryRouter initialEntries={['/configuracion/asistente-ia/propuestas?p=5']}>{rutas}</MemoryRouter>);
    await ingresar();
    expect(await screen.findByText('cambiar contraseña')).toBeInTheDocument();
    unmount();
    // El cambio revoca la conexión y cierra la sesión: el siguiente login ya no tiene ruta guardada.
    expect(takeReturnPath()).toBeNull();
    mocks.auth.user = null;
    mocks.auth.mustChangePassword = false;
    mocks.auth.login.mockImplementation(async () => { mocks.auth.user = { id: 1 }; return {}; });
    render(<MemoryRouter initialEntries={['/login']}>{rutas}</MemoryRouter>);
    await ingresar();
    expect((await screen.findByTestId('ubicacion')).textContent).toBe('/dashboard');
  });

  it('una ruta ajena no se recuerda', () => {
    rememberReturnPath('/dashboard');
    expect(takeReturnPath()).toBeNull();
  });
});
