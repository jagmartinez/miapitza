/** Compilación que está corriendo en esta pestaña ('' en desarrollo y pruebas). */
export const CURRENT_BUILD: string = typeof __APP_BUILD__ === 'string' && import.meta.env.PROD ? __APP_BUILD__ : '';

/** true si /version.json anuncia una compilación distinta a la que corre. */
export function isNewerBuild(current: string, remote: unknown): boolean {
    if (!current || !remote || typeof remote !== 'object') return false;
    const build = (remote as { build?: unknown }).build;
    return typeof build === 'string' && build.length > 0 && build !== current;
}

/** Consulta la versión publicada sin pasar por ninguna caché. */
export async function fetchPublishedBuild(): Promise<unknown> {
    const response = await fetch(`/version.json?t=${Date.now()}`, { cache: 'no-store' });
    if (!response.ok) return null;
    return response.json().catch(() => null);
}
