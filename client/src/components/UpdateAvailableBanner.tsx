import { useEffect, useState } from 'react';
import { RefreshCw, X } from 'lucide-react';
import { CURRENT_BUILD, fetchPublishedBuild, isNewerBuild } from '../utils/appVersion';
import './UpdateAvailableBanner.css';

const CHECK_EVERY_MS = 5 * 60 * 1000;

/**
 * Aviso de versión nueva. Una tablet que deja el plano abierto todo el día nunca recarga sola: cada 5 minutos y
 * al volver a la pantalla se consulta /version.json y, si hay otra compilación, se ofrece "Actualizar".
 * No recarga por su cuenta para no perder un pedido a medio tomar.
 */
export default function UpdateAvailableBanner() {
    const [available, setAvailable] = useState(false);

    useEffect(() => {
        if (!CURRENT_BUILD) return undefined;
        let alive = true;
        const check = () => {
            if (document.visibilityState === 'hidden') return;
            fetchPublishedBuild()
                .then((remote) => { if (alive && isNewerBuild(CURRENT_BUILD, remote)) setAvailable(true); })
                .catch(() => undefined);
        };
        const timer = window.setInterval(check, CHECK_EVERY_MS);
        document.addEventListener('visibilitychange', check);
        window.addEventListener('focus', check);
        check();
        return () => {
            alive = false;
            window.clearInterval(timer);
            document.removeEventListener('visibilitychange', check);
            window.removeEventListener('focus', check);
        };
    }, []);

    if (!available) return null;
    return (
        <div className="update-banner" role="status">
            <span>Hay una versión nueva del sistema.</span>
            <button type="button" className="update-banner__action" onClick={() => window.location.reload()}>
                <RefreshCw size={16} aria-hidden="true" /> Actualizar
            </button>
            <button type="button" className="update-banner__close" aria-label="Recordar más tarde" onClick={() => setAvailable(false)}>
                <X size={16} aria-hidden="true" />
            </button>
        </div>
    );
}
