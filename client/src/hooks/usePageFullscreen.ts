import { useEffect } from 'react';

type FullscreenDoc = Pick<Document, 'fullscreenElement' | 'fullscreenEnabled' | 'exitFullscreen' | 'documentElement' | 'addEventListener' | 'removeEventListener'>;

/** El navegador permite pantalla completa de la página (Chrome/Android sí; Safari en iPad no). */
export function isFullscreenSupported(doc: Partial<FullscreenDoc> | undefined = typeof document !== 'undefined' ? document : undefined): boolean {
    return Boolean(doc?.fullscreenEnabled && typeof doc.documentElement?.requestFullscreen === 'function');
}

/**
 * Mientras `enabled`, pone la página en pantalla completa en el primer toque (el navegador no permite hacerlo sin un
 * gesto del usuario), la recupera en el siguiente toque si se salió y la quita al deshabilitarse. Es todo el documento, no un elemento: los
 * diálogos, montados en <body>, siguen visibles.
 */
export function useAutoFullscreen(enabled: boolean, doc: FullscreenDoc | undefined = typeof document !== 'undefined' ? document : undefined) {
    useEffect(() => {
        if (!enabled || !doc || !isFullscreenSupported(doc)) return;
        const enter = () => {
            if (doc.fullscreenElement) return;
            doc.documentElement.requestFullscreen({ navigationUI: 'hide' }).catch(() => undefined);
        };
        doc.addEventListener('click', enter, true);
        return () => {
            doc.removeEventListener('click', enter, true);
            // Al pasar a Mosaico/Lista o salir de Mesas vuelve la vista normal del navegador, como al salir en el KDS.
            if (doc.fullscreenElement) doc.exitFullscreen().catch(() => undefined);
        };
    }, [enabled, doc]);
}
