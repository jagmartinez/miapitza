import { useEffect, useState } from 'react';
import { Link, useLocation } from 'react-router-dom';
import { ShieldAlert } from 'lucide-react';
import { useAuth } from '../hooks/useAuth';
import { getUserRoleNames } from '../utils/authz';
import { DOT_CONNECTOR_CHANGED, dotConnectorAPI, type DotAviso } from '../services/dotConnector';
import { dotApagadoEnSesion } from './dotConnectorSession';
import './DotConnectorBanner.css';

const RUTA = '/configuracion/asistente-ia';
const ROLES_VISIBLES = ['ADMIN', 'SUPERADMIN'];

/**
 * Aviso del asistente IA (desconexión por seguridad, intentos rechazados, conexión reciente).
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

    return (
        <div className="dot-banner" role="status">
            <p className="dot-banner__msg">
                <ShieldAlert size={16} aria-hidden="true" />
                <span>{aviso.mensaje}</span>
            </p>
            {pathname !== RUTA && <Link className="dot-banner__link" to={RUTA}>Ir a Asistente IA</Link>}
        </div>
    );
}
