import { useCallback, useEffect, useRef, useState } from 'react';
import { Link } from 'react-router-dom';
import { Copy, Link2, Settings2, Unplug } from 'lucide-react';
import { Badge, Button, DataTable, EmptyState, LoadErrorState, PageContent, PageHeader, Skeleton, type Column } from '@/ui';
import {
  DOT_CONNECTOR_CHANGED, dotConnectorAPI,
  type DotMotivoRevocacion, type DotPreAutorizacion, type DotRejected, type DotStatus,
} from '../../services/dotConnector';
import { useAuth } from '../../hooks/useAuth';
import { hasPermission } from '../../utils/authz';
import { useConfirmDialog } from '../../context/ConfirmContext';
import { useAppToast } from '../../context/ToastContext';
import { getApiErrorMessage } from '../../utils/apiError';
import './asistente-ia.css';

const CONFIRMAR_REEMPLAZO = 'Ya hay un asistente conectado. Si conectas otro, el anterior se desconectará.';

const MOTIVOS: Record<DotMotivoRevocacion, string> = {
  MANUAL: 'revocada desde esta pantalla',
  SEGURIDAD: 'por seguridad',
  REUSO: 'por uso indebido del token',
  REEMPLAZADA: 'reemplazada por otra conexión',
  VENCIDA: 'vencida a los 30 días',
};

const TIPOS: Record<DotRejected['tipo'], string> = {
  REDIRECT_URI: 'URI de retorno',
  CIMD_HOST: 'Host del cliente',
  CLIENTE: 'Cliente',
};

const fmtFecha = (iso: string) => new Date(iso).toLocaleString('es-NI', { dateStyle: 'medium', timeStyle: 'short' });
const fmtHora = (iso: string) => new Date(iso).toLocaleTimeString('es-NI', { hour: '2-digit', minute: '2-digit' });

const esConexionActiva = (err: unknown) => {
  const res = (err as { response?: { status?: number; data?: { code?: string } } })?.response;
  return res?.status === 409 && res.data?.code === 'DOT_CONEXION_ACTIVA';
};

const AJUSTES = '/settings?seccion=asistente-ia';

const avisarCambio = () => window.dispatchEvent(new Event(DOT_CONNECTOR_CHANGED));

export default function AsistenteIA() {
  const { confirm } = useConfirmDialog();
  const toast = useAppToast();
  const { user } = useAuth();
  const puedeDecidir = hasPermission(user, 'hr.workforce.approve', ['SUPERADMIN', 'ADMIN']);
  const puedeDecidirRef = useRef(puedeDecidir);
  puedeDecidirRef.current = puedeDecidir;

  const [status, setStatus] = useState<DotStatus | null>(null);
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [instrucciones, setInstrucciones] = useState<DotPreAutorizacion | null>(null);
  const [conectando, setConectando] = useState(false);
  const [revocando, setRevocando] = useState(false);
  const [rechazos, setRechazos] = useState<DotRejected[]>([]);
  const [rechazosError, setRechazosError] = useState<string | null>(null);
  const [rechazosLoading, setRechazosLoading] = useState(false);
  const [pendientes, setPendientes] = useState<number | null>(null);

  const cargarRechazos = useCallback(async () => {
    setRechazosLoading(true);
    setRechazosError(null);
    try {
      setRechazos(await dotConnectorAPI.intentosRechazados());
    } catch (err) {
      setRechazosError(getApiErrorMessage(err, 'No se pudieron cargar los intentos rechazados'));
    } finally {
      setRechazosLoading(false);
    }
  }, []);

  // El número de pendientes es un dato accesorio: sin permiso o sin 2FA el enlace simplemente no lo muestra.
  const cargarPendientes = useCallback(async () => {
    try {
      const lista = await dotConnectorAPI.propuestas();
      setPendientes(lista.filter((p) => p.estado === 'pendiente').length);
    } catch {
      setPendientes(null);
    }
  }, []);

  // Solo la respuesta de la consulta más reciente puede pintar la pantalla.
  const consultaRef = useRef(0);
  const statusRef = useRef<DotStatus | null>(null);

  /** `segundoPlano`: refresco al volver a la pestaña; si falla, se conserva lo que ya se ve sin avisar. */
  const cargar = useCallback(async (opts: { segundoPlano?: boolean } = {}) => {
    const consulta = ++consultaRef.current;
    try {
      const s = await dotConnectorAPI.status();
      if (consulta !== consultaRef.current) return;
      statusRef.current = s;
      setStatus(s);
      setLoadError(null);
      if (s.habilitado && s.puedeVerRechazos) void cargarRechazos();
      // Solo quien puede decidir y tiene 2FA (según /status) consulta el número; el resto no hace una llamada que fallaría.
      if (s.habilitado && puedeDecidirRef.current && !s.conexion?.requiere2fa) void cargarPendientes();
      else setPendientes(null);
      if (opts.segundoPlano) avisarCambio();
    } catch (err) {
      if (consulta !== consultaRef.current) return;
      const mensaje = getApiErrorMessage(err, 'No se pudo cargar el estado del asistente IA');
      // Con un estado ya cargado no se reemplaza la pantalla por el error.
      if (!statusRef.current) setLoadError(mensaje);
      else if (!opts.segundoPlano) toast.error(mensaje);
    } finally {
      if (consulta === consultaRef.current) setLoading(false);
    }
  }, [cargarRechazos, cargarPendientes, toast]);

  useEffect(() => { void cargar(); }, [cargar]);

  // Al volver de ChatGPT tras conectar, la pantalla (y el banner) reflejan la nueva conexión sin recargar.
  useEffect(() => {
    const alVolver = () => { if (document.visibilityState === 'visible') void cargar({ segundoPlano: true }); };
    document.addEventListener('visibilitychange', alVolver);
    return () => document.removeEventListener('visibilitychange', alVolver);
  }, [cargar]);

  const copiar = async (texto: string, ok: string) => {
    try {
      if (!navigator.clipboard?.writeText) throw new Error('sin portapapeles');
      await navigator.clipboard.writeText(texto);
      toast.success(ok);
    } catch {
      toast.error('No se pudo copiar. Selecciona el texto y cópialo a mano.');
    }
  };

  const confirmarReemplazo = () => confirm(CONFIRMAR_REEMPLAZO, {
    title: 'Conectar otro asistente', confirmText: 'Conectar', variant: 'warning',
  });

  const conectar = async () => {
    if (!status?.habilitado) return;
    let reemplazar = false;
    if (status.conexion) {
      if (!(await confirmarReemplazo())) return;
      reemplazar = true;
    }
    setConectando(true);
    try {
      let pre: DotPreAutorizacion;
      try {
        pre = await dotConnectorAPI.preAutorizar(reemplazar);
      } catch (err) {
        // Otra persona conectó entre la carga y el clic: se pide la misma confirmación.
        if (reemplazar || !esConexionActiva(err)) throw err;
        void cargar();
        if (!(await confirmarReemplazo())) return;
        pre = await dotConnectorAPI.preAutorizar(true);
      }
      setInstrucciones(pre);
      avisarCambio();
    } catch (err) {
      if (esConexionActiva(err)) {
        toast.error('No se pudo reemplazar la conexión activa. Vuelve a intentarlo.');
        void cargar();
      } else {
        toast.error(getApiErrorMessage(err, 'No se pudo preparar la conexión'));
      }
    } finally {
      setConectando(false);
    }
  };

  const revocar = async () => {
    const ok = await confirm('ChatGPT dejará de poder leer los datos de la empresa hasta que lo conectes de nuevo.', {
      title: 'Revocar el acceso del asistente IA', confirmText: 'Revocar', variant: 'danger',
    });
    if (!ok) return;
    setRevocando(true);
    try {
      await dotConnectorAPI.revocar();
      setInstrucciones(null);
      toast.success('Se revocó el acceso del asistente IA.');
      avisarCambio();
      await cargar();
    } catch (err) {
      toast.error(getApiErrorMessage(err, 'No se pudo revocar el acceso'));
    } finally {
      setRevocando(false);
    }
  };

  const columnas: Column<DotRejected>[] = [
    { key: 'tipo', header: 'Tipo', render: (r) => TIPOS[r.tipo] ?? r.tipo },
    { key: 'valor', header: 'Valor', render: (r) => <span className="asistente-ia__raw asistente-ia__cell" title={r.valor}>{r.valor}</span> },
    { key: 'en', header: 'Fecha', render: (r) => fmtFecha(r.en) },
    {
      key: 'lineaEnv',
      header: 'Línea para la lista blanca',
      render: (r) => {
        if (r.lineaEnv != null) {
          return (
            <span className="asistente-ia__envline asistente-ia__cell">
              <code className="asistente-ia__raw" title={r.lineaEnv}>{r.lineaEnv}</code>
              <span className="asistente-ia__muted">Agrega este valor a la lista (separado por coma); no reemplaces la lista.</span>
              <Button size="sm" variant="ghost" icon={Copy} onClick={() => void copiar(r.valor, 'Valor copiado. Agrégalo a la lista, separado por coma.')}>Copiar valor</Button>
            </span>
          );
        }
        if (r.sospechoso) return <span className="asistente-ia__sospechoso">Sospechoso — no lo agregues</span>;
        return <span className="asistente-ia__muted">—</span>;
      },
    },
  ];

  const origenConector = (() => {
    try { return status?.habilitado && status.mcpUrl ? new URL(status.mcpUrl).origin : window.location.origin; } catch { return window.location.origin; }
  })();

  const bitacora = (
    <>
      <Link to="/configuracion/asistente-ia/propuestas" className="ui-button ui-button--secondary ui-button--md asistente-ia__link">
        {pendientes !== null ? `Propuestas del asistente (${pendientes})` : 'Propuestas del asistente'}
      </Link>
      <Link to="/reporteria/audit" className="ui-button ui-button--ghost ui-button--md asistente-ia__link">Ver bitácora</Link>
    </>
  );

  return (
    <PageContent>
      <PageHeader
        title="Asistente IA"
        description="Conecta ChatGPT para consultar informes y pendientes. Si lo permites al conectar, también propone decisiones de RH; nada se aplica sin tu código de confirmación."
        actions={bitacora}
      />

      {loading ? <Skeleton height={160} />
        : loadError ? <LoadErrorState message={loadError} onRetry={() => { setLoading(true); void cargar(); }} />
          : !status?.habilitado ? <EmptyState title="El asistente IA no está habilitado en este servidor" />
            : (
              <div className="asistente-ia">
                <section className="asistente-ia__section" aria-labelledby="asistente-ia-conexion">
                  <div className="asistente-ia__head">
                    <div className="asistente-ia__head-title">
                      <h2 id="asistente-ia-conexion" className="asistente-ia__title">Conexión</h2>
                      {status.conexion ? <Badge tone="success" dot>Conectado</Badge> : <Badge tone="neutral">Sin conexión</Badge>}
                    </div>
                    <div className="asistente-ia__actions">
                      <Button variant={status.conexion ? 'secondary' : 'primary'} icon={Link2} loading={conectando} onClick={() => void conectar()}>
                        {status.conexion ? 'Reconectar' : 'Conectar'}
                      </Button>
                      {status.conexion && (
                        <Button variant="danger" icon={Unplug} loading={revocando} onClick={() => void revocar()}>Revocar</Button>
                      )}
                    </div>
                  </div>
                  {status.conexion ? (
                    <dl className="asistente-ia__facts">
                      <dt>Cliente</dt><dd>{status.conexion.cliente}</dd>
                      <dt>Conectado por</dt><dd>{`${status.conexion.usuario?.nombre ?? 'Usuario no disponible'} · ${fmtFecha(status.conexion.conectadaEn)}`}</dd>
                      <dt>Última actividad</dt>
                      <dd>{status.conexion.ultimaActividad ? fmtFecha(status.conexion.ultimaActividad) : 'Sin actividad todavía'}</dd>
                      <dt>Última revisión de novedades</dt>
                      <dd>{status.conexion.ultimaRevisionNovedades ? fmtFecha(status.conexion.ultimaRevisionNovedades) : 'Sin revisiones todavía'}</dd>
                      <dt>Permisos</dt>
                      <dd>
                        <ul className="asistente-ia__permisos">
                          {status.conexion.permisos.map((p) => <li key={p}><Badge tone="neutral">{p}</Badge></li>)}
                        </ul>
                        {status.conexion.venceEn && (
                          <span className="asistente-ia__muted">{`El permiso para proponer decisiones vence el ${fmtFecha(status.conexion.venceEn)}`}</span>
                        )}
                      </dd>
                    </dl>
                  ) : (
                    <p className="asistente-ia__muted">No hay ningún asistente conectado a esta empresa.</p>
                  )}
                  {status.conexion?.requiere2fa && (
                    <p className="asistente-ia__aviso" role="alert">
                      Activa la verificación en dos pasos para decidir propuestas del asistente.{' '}
                      <Link to="/profile?tab=seguridad">Ir a seguridad de la cuenta</Link>
                    </p>
                  )}
                  {!status.conexion && status.ultimaRevocacion && (
                    <p className="asistente-ia__muted">
                      {`Última desconexión: ${fmtFecha(status.ultimaRevocacion.en)} (${MOTIVOS[status.ultimaRevocacion.motivo] ?? status.ultimaRevocacion.motivo}).`}
                    </p>
                  )}
                  {!instrucciones && (
                    <p className="asistente-ia__muted">
                      {status.conexion
                        ? 'Reconectar solo hace falta para cambiar los permisos o conectar otra cuenta de ChatGPT.'
                        : 'Primero pulsa Conectar aquí (vale 30 min); después sigue los pasos en ChatGPT.'}
                    </p>
                  )}
                  <p className="asistente-ia__muted">{`Al autorizar, solo inicia sesión si la dirección empieza con ${origenConector}`}</p>
                </section>

                <section className="asistente-ia__section" aria-labelledby="asistente-ia-ajustes">
                  <h2 id="asistente-ia-ajustes" className="asistente-ia__title">Ajustes</h2>
                  <div className="asistente-ia__row">
                    <div>
                      <strong>Topes del asistente</strong>
                      <p className="asistente-ia__muted">Límites de horas extra, días y propuestas por hora y por día.</p>
                    </div>
                    <Link to={AJUSTES} aria-label="Topes del asistente" className="ui-button ui-button--ghost ui-button--md asistente-ia__link">
                      <Settings2 size={16} aria-hidden="true" /> Configurar
                    </Link>
                  </div>
                  <div className="asistente-ia__row">
                    <div>
                      <strong>Avisos</strong>
                      <p className="asistente-ia__muted">Qué novedades recibe el asistente, su horario de silencio y cuántas por tipo.</p>
                    </div>
                    <Link to={AJUSTES} aria-label="Configurar avisos" className="ui-button ui-button--ghost ui-button--md asistente-ia__link">
                      <Settings2 size={16} aria-hidden="true" /> Configurar
                    </Link>
                  </div>
                </section>

                {instrucciones && (
                  <section className="asistente-ia__section" aria-labelledby="asistente-ia-pasos">
                    <h2 id="asistente-ia-pasos" className="asistente-ia__title">Cómo conectar ChatGPT</h2>
                    <div className="asistente-ia__url">
                      <code>{instrucciones.mcpUrl}</code>
                      <Button size="sm" icon={Copy} onClick={() => void copiar(instrucciones.mcpUrl, 'URL copiada.')}>Copiar URL</Button>
                    </div>
                    <ol className="asistente-ia__pasos" aria-label="Pasos para conectar">
                      {instrucciones.pasos.map((p) => <li key={p}>{p}</li>)}
                    </ol>
                    <p className="asistente-ia__muted">{`Vale 30 minutos (hasta las ${fmtHora(instrucciones.expiraEn)}).`}</p>
                  </section>
                )}

                {status.puedeVerRechazos && (
                  <section className="asistente-ia__section" aria-labelledby="asistente-ia-rechazos">
                    <h2 id="asistente-ia-rechazos" className="asistente-ia__title">Intentos rechazados</h2>
                    <p className="asistente-ia__muted">
                      Conexiones que no estaban en la lista blanca. Los valores los escribió quien intentó conectarse; agrégalos solo si reconoces el origen.
                    </p>
                    {!rechazosLoading && !rechazosError && rechazos.length === 0 ? (
                      <p className="asistente-ia__muted">No hay intentos rechazados recientes.</p>
                    ) : (
                    <DataTable
                      ariaLabel="Intentos rechazados"
                      columns={columnas}
                      rows={rechazos}
                      rowKey={(r) => `${r.tipo}|${r.valor}|${r.en}`}
                      loading={rechazosLoading}
                      error={rechazosError}
                      onRetry={() => void cargarRechazos()}
                      empty="No hay intentos rechazados recientes."
                      hidePaginationIfSinglePage
                      stackOnMobile
                    />
                    )}
                  </section>
                )}
              </div>
            )}
    </PageContent>
  );
}
