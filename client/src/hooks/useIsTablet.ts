import { useEffect, useState } from 'react';

/** Tablet = pantalla táctil de más de 600 px de ancho y al menos 500 px de alto: un teléfono en horizontal (alto < 500) y las
 *  computadoras con mouse quedan fuera; el límite de 600 px pertenece al teléfono (reglas max-width: 600px). */
export const TABLET_MEDIA_QUERY = '(pointer: coarse) and (min-width: 601px) and (min-height: 500px)';

type MatchMedia = (query: string) => { matches: boolean };

export function isTabletEnvironment(
    matchMedia: MatchMedia | undefined = typeof window !== 'undefined' && typeof window.matchMedia === 'function'
        ? window.matchMedia.bind(window)
        : undefined,
): boolean {
    if (!matchMedia) return false;
    try {
        return matchMedia(TABLET_MEDIA_QUERY).matches;
    } catch {
        return false;
    }
}

export function useIsTablet(): boolean {
    const [isTablet, setIsTablet] = useState(() => isTabletEnvironment());
    useEffect(() => {
        if (typeof window === 'undefined' || typeof window.matchMedia !== 'function') return;
        const query = window.matchMedia(TABLET_MEDIA_QUERY);
        const update = () => setIsTablet(query.matches);
        update();
        query.addEventListener?.('change', update);
        return () => query.removeEventListener?.('change', update);
    }, []);
    return isTablet;
}
