import { useEffect, useState } from 'react';
import { Link, useLocation } from 'react-router-dom';
import { ShieldAlert } from 'lucide-react';
import { useAuth } from '../hooks/useAuth';
import { getUserRoleNames } from '../utils/authz';
import { DOT_CONNECTOR_CHANGED, dotConnectorAPI, type DotAviso, type DotTipoAviso } from '../services/dotConnector';
import { dotApagadoEnSesion } from './dotConnectorSession';
import './DotConnectorBanner.css';

const RUTA = '/configuracion/asistente-ia';
const ROLES_VISIBLES = ['ADMIN', 'SUPERADMIN'];
/** Texto corto del indicador del encabezado; el mensaje completo va en el tooltip y para lectores de pantalla. */
const ETIQUETA: Record<DotTipoAviso, string> = {
    REVOCADO_POR_SEGURIDAD: 'Asistente IA desconectado',
    CONEXION_VENCIDA: 'Asistente IA vencido',
    CANAL_CAIDO: 'Asistente IA sin revisar',
    INTENTOS_RECHAZADOS: 'Intentos rechazados',
    CONECTADO: 'ChatGPT conectado',
};

/**
 * Indicador del asistente IA en el encabezado (desconexión por seguridad, intentos rechazados, conexión reciente).
 * Solo para ADMIN y SUPERADMIN: para otros roles no consulta el servidor; con el
 * conector apagado consulta una sola vez por sesión. Muestra el primer
 * aviso, que el servidor ya entrega ordenado por prioridad. Cualquier error se ignora.
 */
export default function DotConnectorBanner() {
    const { user } = useAuth();
    const { pathname } = useLocation();
    const permitido = getUserRoleNames(user).some((r) => ROLES_VISIBLES.includes(r));
    const [aviso, setAviso] = useState<DotAviso | null>(null);
    const [version, setVersion] = useState(0);

    useEffect(() => {
        if (!permitido) return undefined;
        const refrescar = () => setVersion((v) => v + 1);
        window.addEventListener(DOT_CONNECTOR_CHANGED, refrescar);
        return () => window.removeEventListener(DOT_CONNECTOR_CHANGED, refrescar);
    }, [permitido]);

    useEffect(() => {
        if (!permitido || dotApagadoEnSesion.get()) {
            setAviso(null);
            return undefined;
        }
        let vivo = true;
        dotConnectorAPI.status()
            .then((s) => {
                if (!s.habilitado) dotApagadoEnSesion.recordar();
                if (vivo) setAviso(s.habilitado ? s.avisos?.[0] ?? null : null);
            })
            .catch(() => { if (vivo) setAviso(null); });
        return () => { vivo = false; };
    }, [permitido, pathname, version]);

    if (!permitido || !aviso) return null;

    const contenido = (
        <>
            <ShieldAlert size={16} aria-hidden="true" />
            <span className="dot-banner__label" aria-hidden="true">{ETIQUETA[aviso.tipo] ?? 'Asistente IA'}</span>
            <span className="sr-only">{aviso.mensaje}</span>
        </>
    );

    return (
        <div className="dot-banner" role="status" title={aviso.mensaje} data-tipo={aviso.tipo}>
            {pathname !== RUTA
                ? <Link className="dot-banner__chip" to={RUTA} aria-label={`${aviso.mensaje} Ir a Asistente IA`}>{contenido}</Link>
                : <span className="dot-banner__chip">{contenido}</span>}
        </div>
    );
}
