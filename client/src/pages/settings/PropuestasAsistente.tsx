import { useCallback, useEffect, useRef, useState, type FormEvent } from 'react';
import { Link, useLocation } from 'react-router-dom';
import {
  Button, Checkbox, DataTable, Drawer, EmptyState, Field, FullScreenModal, Input, LoadErrorState, PageContent, PageHeader, Skeleton,
  type Column,
} from '@/ui';
import { dotConnectorAPI, type PropuestaVista, type ResultadoLote } from '../../services/dotConnector';
import { useAppToast } from '../../context/ToastContext';
import { getApiErrorMessage } from '../../utils/apiError';
import './propuestas-asistente.css';

const MSG_2FA = 'Activa la verificación en dos pasos para decidir propuestas del asistente';
const MSG_CODIGO = 'Código inválido o ya usado; espera el siguiente código';
const MSG_AJENA = 'Esa propuesta no existe o no es para tu usuario.';
const MSG_ENMARCADA = 'Abre esta página directamente en MiaPitza';
const NOTA_RECHAZO = 'Rechazar propuesta no cambia la solicitud: seguirá pendiente en MiaPitza.';
const POLL_MS = 1000;
const POLL_MAX = 5;

const TEXTO_RECIENTE: Record<string, string> = {
  confirmada: 'Aplicada',
  descartada: 'Rechazaste esta propuesta; la solicitud sigue pendiente en MiaPitza.',
  vencida: 'Venció; pide al asistente una nueva o decide en MiaPitza.',
  aplicando: 'Se está aplicando en MiaPitza.',
};

type Modo = 'confirmar' | 'rechazar';
interface Dialogo { modo: Modo; items: PropuestaVista[] }

const fmtFecha = (iso: string) => new Date(iso).toLocaleString('es-NI', { dateStyle: 'medium', timeStyle: 'short' });
const plural = (n: number, uno: string, varios: string) => (n === 1 ? uno : varios);

function tipoPermiso(p: PropuestaVista): string {
  return p.detalle?.solicitud.tipoPermiso ?? 'sin dato';
}

/** Frase de la tabla de pendientes. */
function frase(p: PropuestaVista): string {
  const aprobar = p.decision === 'APROBAR';
  if (p.tipo === 'HORAS_EXTRA') {
    const min = p.minutosAprobados ?? p.resumen?.minutos ?? null;
    return aprobar ? `Aprobar ${min ?? '?'} min de horas extra` : 'Rechazar horas extra';
  }
  return `${aprobar ? 'Aprobar' : 'Rechazar'} permiso «${tipoPermiso(p)}»`;
}

/** Una línea del diálogo de resumen: empleado, tipo, decisión y minutos o días. */
function lineaResumen(p: PropuestaVista): string {
  const tipo = p.tipo === 'HORAS_EXTRA' ? 'Horas extra' : `Permiso «${tipoPermiso(p)}»`;
  const partes = [p.resumen?.empleado ?? `Propuesta ${p.id}`, tipo, p.decision === 'APROBAR' ? 'Aprobar' : 'Rechazar'];
  if (p.resumen?.minutos != null) partes.push(`${p.resumen.minutos} min`);
  if (p.resumen?.dias != null) partes.push(`${p.resumen.dias} ${plural(p.resumen.dias, 'día', 'días')}`);
  return partes.join(' · ');
}

function fraseReciente(p: PropuestaVista): string {
  const accion = p.decision === 'APROBAR' ? 'Aprobar' : 'Rechazar';
  return `${accion} ${p.tipo === 'HORAS_EXTRA' ? 'horas extra' : 'permiso'}`;
}

function estadoReciente(p: PropuestaVista): string {
  return TEXTO_RECIENTE[p.estado] ?? p.mensajeCierre ?? '';
}

const errorInfo = (err: unknown) => {
  const res = (err as { response?: { status?: number; data?: { code?: string; message?: string } } })?.response;
  return { status: res?.status, code: res?.data?.code, message: res?.data?.message };
};

function leerP(search: string): number | null {
  const raw = new URLSearchParams(search).get('p');
  return raw !== null && /^\d{1,9}$/.test(raw) ? Number(raw) : null;
}

export default function PropuestasAsistente() {
  const toast = useAppToast();
  const location = useLocation();
  const enmarcada = typeof window !== 'undefined' && window.top !== window.self;

  const [propuestaUrl] = useState(() => leerP(location.search));
  const [propuestas, setPropuestas] = useState<PropuestaVista[] | null>(null);
  const [loading, setLoading] = useState(!enmarcada);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [sin2fa, setSin2fa] = useState(false);
  const [seleccion, setSeleccion] = useState<Set<number>>(new Set());
  const [detalleId, setDetalleId] = useState<number | null>(null);
  const [ajena, setAjena] = useState(false);
  const [dialogo, setDialogo] = useState<Dialogo | null>(null);
  const [codigo, setCodigo] = useState('');
  const [dialogoError, setDialogoError] = useState<string | null>(null);
  const [enviando, setEnviando] = useState(false);
  const enviandoRef = useRef(false);
  const montada = useRef(true);
  const consultaRef = useRef(0);
  const preseleccionada = useRef(false);

  useEffect(() => { montada.current = true; return () => { montada.current = false; }; }, []);

  // El id de la URL se guarda en estado y se quita de la barra de direcciones.
  useEffect(() => {
    if (propuestaUrl === null) return;
    const params = new URLSearchParams(window.location.search);
    params.delete('p');
    const query = params.toString();
    window.history.replaceState(window.history.state, '', window.location.pathname + (query ? `?${query}` : '') + window.location.hash);
  }, [propuestaUrl]);

  const cargar = useCallback(async (opts: { silencioso?: boolean } = {}): Promise<PropuestaVista[] | null> => {
    const consulta = ++consultaRef.current;
    if (!opts.silencioso) setLoading(true);
    try {
      const lista = await dotConnectorAPI.propuestas();
      if (!montada.current || consulta !== consultaRef.current) return null;
      setPropuestas(lista);
      setLoadError(null);
      setSin2fa(false);
      // Quita de la selección lo que ya no está pendiente.
      const pendientes = new Set(lista.filter((p) => p.estado === 'pendiente').map((p) => p.id));
      setSeleccion((prev) => new Set([...prev].filter((id) => pendientes.has(id))));
      return lista;
    } catch (err) {
      if (!montada.current || consulta !== consultaRef.current) return null;
      const info = errorInfo(err);
      if (info.status === 403 && info.code === 'REQUIERE_2FA') setSin2fa(true);
      else setLoadError(getApiErrorMessage(err, 'No se pudieron cargar las propuestas'));
      return null;
    } finally {
      if (montada.current && consulta === consultaRef.current) setLoading(false);
    }
  }, []);

  useEffect(() => { if (!enmarcada) void cargar(); }, [cargar, enmarcada]);

  // Con el id de la URL: se selecciona y se abre el detalle (una sola vez); si no existe, se avisa.
  useEffect(() => {
    if (propuestas === null || propuestaUrl === null || preseleccionada.current) return;
    preseleccionada.current = true;
    const p = propuestas.find((x) => x.id === propuestaUrl);
    if (!p) { setAjena(true); return; }
    if (p.estado === 'pendiente') {
      setSeleccion(new Set([p.id]));
      setDetalleId(p.id);
    }
  }, [propuestas, propuestaUrl]);

  const pendientes = (propuestas ?? []).filter((p) => p.estado === 'pendiente');
  const recientes = (propuestas ?? []).filter((p) => p.estado !== 'pendiente');
  const n = seleccion.size;
  const detalle = detalleId !== null ? pendientes.find((p) => p.id === detalleId) ?? null : null;

  const alternar = (id: number, marcada: boolean) => setSeleccion((prev) => {
    const next = new Set(prev);
    if (marcada) next.add(id); else next.delete(id);
    return next;
  });

  const abrirDialogo = (modo: Modo) => {
    // Congela lo seleccionado en este momento: la tabla puede recargarse con el diálogo abierto.
    const items = pendientes.filter((p) => seleccion.has(p.id));
    if (items.length === 0) return;
    setCodigo('');
    setDialogoError(null);
    setDialogo({ modo, items });
  };

  const cerrarDialogo = () => {
    if (enviandoRef.current) return;
    setDialogo(null);
    setCodigo('');
    setDialogoError(null);
  };

  const avisarLote = (modo: Modo, resultados: ResultadoLote[]) => {
    const ok = resultados.filter((r) => r.resultado === (modo === 'confirmar' ? 'confirmada' : 'descartada')).length;
    const aplicando = resultados.filter((r) => r.resultado === 'aplicando').length;
    const otros = resultados.filter((r) => !['confirmada', 'descartada', 'aplicando'].includes(r.resultado));
    const partes: string[] = [];
    if (ok > 0) partes.push(modo === 'confirmar'
      ? `${ok} ${plural(ok, 'propuesta aplicada', 'propuestas aplicadas')}`
      : `${ok} ${plural(ok, 'propuesta rechazada', 'propuestas rechazadas')}`);
    if (aplicando > 0) partes.push(`${aplicando} ${plural(aplicando, 'se está aplicando', 'se están aplicando')}`);
    const mensajes = [...new Set(otros.map((r) => r.mensaje).filter((m): m is string => !!m))];
    if (otros.length > 0 && mensajes.length === 0) partes.push(`${otros.length} sin aplicar`);
    const texto = [...partes, ...mensajes].join('. ');
    if (otros.length === 0) toast.success(texto);
    else toast.warning(texto);
  };

  // Una propuesta que sigue en `aplicando` se vuelve a consultar cada segundo, hasta 5 veces.
  const esperarAplicando = async (ids: number[]) => {
    for (let i = 0; i < POLL_MAX; i += 1) {
      await new Promise((r) => setTimeout(r, POLL_MS));
      if (!montada.current) return;
      const lista = await cargar({ silencioso: true });
      if (lista && !lista.some((p) => ids.includes(p.id) && p.estado === 'aplicando')) return;
    }
  };

  const enviar = async () => {
    if (!dialogo || enviandoRef.current || codigo.trim() === '') return;
    enviandoRef.current = true;
    setEnviando(true);
    setDialogoError(null);
    const ids = dialogo.items.map((p) => p.id);
    const enviado = codigo.trim();
    setCodigo(''); // el código sirve una sola vez
    try {
      const resultados = dialogo.modo === 'confirmar'
        ? await dotConnectorAPI.confirmarPropuestas(ids, enviado)
        : await dotConnectorAPI.rechazarPropuestas(ids, enviado);
      if (!montada.current) return;
      setDialogo(null);
      setSeleccion(new Set());
      setDetalleId(null);
      avisarLote(dialogo.modo, resultados);
      await cargar({ silencioso: true });
      // Libera la guarda antes de sondear: un diálogo nuevo puede enviarse mientras se espera.
      enviandoRef.current = false;
      setEnviando(false);
      const aplicando = resultados.filter((r) => r.resultado === 'aplicando').map((r) => r.id);
      if (aplicando.length > 0) await esperarAplicando(aplicando);
    } catch (err) {
      if (!montada.current) return;
      const info = errorInfo(err);
      if (info.status === 403 && info.code === 'REQUIERE_2FA') {
        setDialogo(null);
        setSin2fa(true);
      } else if (info.status === 401 || info.status === 429) {
        setDialogoError(info.message ?? (info.status === 401 ? MSG_CODIGO : 'Demasiados intentos; espera unos minutos'));
      } else {
        setDialogoError(getApiErrorMessage(err, 'No se pudo completar la acción'));
      }
    } finally {
      enviandoRef.current = false;
      if (montada.current) setEnviando(false);
    }
  };

  const alEnviar = (e: FormEvent) => { e.preventDefault(); void enviar(); };

  const columnas: Column<PropuestaVista>[] = [
    {
      key: 'sel',
      header: '',
      width: '44px',
      render: (p) => (
        <span onClick={(e) => e.stopPropagation()}>
          <Checkbox
            label={<span className="propuestas__sr">{`Seleccionar propuesta ${p.id}`}</span>}
            checked={seleccion.has(p.id)}
            onChange={(e) => alternar(p.id, e.target.checked)}
          />
        </span>
      ),
    },
    { key: 'propuesta', header: 'Propuesta', render: (p) => <span className="propuestas__frase">{frase(p)}</span> },
    { key: 'empleado', header: 'Empleado', render: (p) => p.resumen?.empleado ?? '—' },
    { key: 'fecha', header: 'Fecha', render: (p) => p.detalle?.solicitud.fecha ?? (p.detalle?.solicitud.desde ? `${p.detalle.solicitud.desde} a ${p.detalle.solicitud.hasta ?? ''}` : '—') },
    { key: 'vence', header: 'Vence', render: (p) => fmtFecha(p.venceEn) },
  ];

  const columnasRecientes: Column<PropuestaVista>[] = [
    { key: 'propuesta', header: 'Propuesta', render: fraseReciente },
    { key: 'cerrada', header: 'Fecha', render: (p) => (p.cerradaEn ? fmtFecha(p.cerradaEn) : '—') },
    { key: 'estado', header: 'Estado', render: estadoReciente },
  ];

  const encabezado = <PageHeader title="Propuestas del asistente" description="Decisiones de RH que el asistente propuso; solo se aplican cuando las confirmas aquí." />;

  if (enmarcada) {
    return <PageContent>{encabezado}<EmptyState title={MSG_ENMARCADA} /></PageContent>;
  }

  const aviso2fa = (
    <p className="propuestas__error" role="alert">
      {MSG_2FA}. <Link to="/profile?tab=seguridad">Ir a seguridad de la cuenta</Link>
    </p>
  );

  const sol = detalle?.detalle?.solicitud;
  const modo = dialogo?.modo;
  const nd = dialogo?.items.length ?? 0;

  return (
    <PageContent>
      {encabezado}
      {loading && propuestas === null ? <Skeleton height={160} />
        : sin2fa ? aviso2fa
          : loadError && propuestas === null ? <LoadErrorState message={loadError} onRetry={() => void cargar()} />
            : (
              <div className="propuestas">
                {ajena && <p className="propuestas__error" role="alert">{MSG_AJENA}</p>}

                <section className="propuestas__section" aria-labelledby="propuestas-pendientes">
                  <h2 id="propuestas-pendientes" className="propuestas__title">Pendientes</h2>
                  <DataTable
                    ariaLabel="Propuestas pendientes"
                    columns={columnas}
                    rows={pendientes}
                    rowKey={(p) => p.id}
                    onRowClick={(p) => setDetalleId(p.id)}
                    empty="No hay propuestas pendientes."
                    hidePaginationIfSinglePage
                    stackOnMobile
                  />
                  {pendientes.length > 0 && (
                    <div className="propuestas__footer">
                      <div className="propuestas__actions">
                        <Button variant="primary" disabled={n === 0} onClick={() => abrirDialogo('confirmar')}>{`Confirmar seleccionadas (${n})`}</Button>
                        <Button variant="secondary" disabled={n === 0} onClick={() => abrirDialogo('rechazar')}>
                          {n > 1 ? `Rechazar propuestas (${n})` : 'Rechazar propuesta'}
                        </Button>
                      </div>
                      <p className="propuestas__muted">{NOTA_RECHAZO}</p>
                    </div>
                  )}
                </section>

                {recientes.length > 0 && (
                  <section className="propuestas__section" aria-labelledby="propuestas-recientes">
                    <h2 id="propuestas-recientes" className="propuestas__title">Recientes</h2>
                    <DataTable
                      ariaLabel="Propuestas recientes"
                      columns={columnasRecientes}
                      rows={recientes}
                      rowKey={(p) => p.id}
                      hidePaginationIfSinglePage
                      stackOnMobile
                    />
                  </section>
                )}
              </div>
            )}

      <Drawer isOpen={detalle !== null} onClose={() => setDetalleId(null)} title="Detalle de la propuesta">
        {detalle && sol && (
          <dl className="propuestas__facts">
            <dt>Propuesta</dt><dd>{frase(detalle)}</dd>
            <dt>Empleado</dt><dd>{sol.empleado}</dd>
            <dt>Puesto</dt><dd>{sol.puesto ?? '—'}</dd>
            <dt>Sucursal</dt><dd>{sol.sucursal ?? '—'}</dd>
            {sol.fecha && (<><dt>Fecha</dt><dd>{sol.fecha}</dd></>)}
            {sol.desde && (<><dt>Del – Al</dt><dd>{`${sol.desde} – ${sol.hasta ?? sol.desde}`}</dd></>)}
            {sol.cantidad != null && (<><dt>Cantidad</dt><dd>{`${sol.cantidad}${sol.unidad ? ` ${sol.unidad}` : ''}`}</dd></>)}
            {sol.minutosSolicitados != null && (<><dt>Minutos solicitados</dt><dd>{sol.minutosSolicitados}</dd></>)}
            <dt>Motivo del empleado (escrito por el empleado)</dt><dd>{sol.motivoEmpleado}</dd>
            <dt>Motivo propuesto (escrito por el asistente; se guardará con la marca [Propuesto por el asistente])</dt>
            <dd>{detalle.detalle?.motivoDecision}</dd>
          </dl>
        )}
      </Drawer>

      <FullScreenModal
        isOpen={dialogo !== null}
        onClose={cerrarDialogo}
        size="compact"
        title={`Vas a ${modo === 'rechazar' ? 'rechazar' : 'confirmar'} ${nd} ${plural(nd, 'propuesta', 'propuestas')}`}
        footer={(
          <>
            <Button variant="secondary" onClick={cerrarDialogo} disabled={enviando}>Cancelar</Button>
            <Button
              variant={modo === 'rechazar' ? 'secondary' : 'primary'}
              onClick={() => void enviar()}
              loading={enviando}
              disabled={enviando || codigo.trim() === ''}
            >
              {modo === 'rechazar' ? 'Rechazar' : 'Confirmar'}
            </Button>
          </>
        )}
      >
        <form className="propuestas__dialog" onSubmit={alEnviar}>
          <ul className="propuestas__resumen" aria-label="Resumen de propuestas">
            {dialogo?.items.map((p) => <li key={p.id}>{lineaResumen(p)}</li>)}
          </ul>
          {modo === 'rechazar' && <p className="propuestas__muted">Las solicitudes seguirán pendientes en MiaPitza.</p>}
          <Field label="Código de verificación (usa uno nuevo, no el que usaste para entrar)" htmlFor="propuestas-codigo">
            <Input
              id="propuestas-codigo"
              value={codigo}
              onChange={(e) => setCodigo(e.target.value)}
              autoComplete="one-time-code"
              autoCapitalize="none"
              spellCheck={false}
            />
          </Field>
          {dialogoError && <p className="propuestas__error" role="alert">{dialogoError}</p>}
        </form>
      </FullScreenModal>
    </PageContent>
  );
}
