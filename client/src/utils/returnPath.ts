/**
 * Regreso tras el login a la pantalla de propuestas del asistente. Solo se
 * recuerda esa ruta (lista blanca) y se valida al guardar y otra vez al leer,
 * porque sessionStorage puede estar manipulado.
 */
const KEY = 'miapitza:returnPath';
const ALLOWED_PREFIX = '/configuracion/asistente-ia/propuestas';

function isAllowed(path: unknown): path is string {
    if (typeof path !== 'string' || !path.startsWith(ALLOWED_PREFIX)) return false;
    if (path.startsWith('//') || path.includes(String.fromCharCode(92)) || /[\u0000-\u001f\u007f]/.test(path)) return false;
    const rest = path.slice(ALLOWED_PREFIX.length);
    return rest === '' || rest.startsWith('?');
}

export function rememberReturnPath(path: string): void {
    if (!isAllowed(path)) return;
    try {
        sessionStorage.setItem(KEY, path);
    } catch {
        // sessionStorage no disponible: sin regreso, se cae en el inicio.
    }
}

/** Lee, borra y vuelve a validar. */
export function takeReturnPath(): string | null {
    try {
        const value = sessionStorage.getItem(KEY);
        sessionStorage.removeItem(KEY);
        return isAllowed(value) ? value : null;
    } catch {
        return null;
    }
}
