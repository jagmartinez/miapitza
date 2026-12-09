/**
 * Rutas que atiende el conector dot (montado en la raíz). Con el conector
 * encendido, estas rutas no pasan por el CORS ni por los parsers globales de
 * la app: cada ruta del conector trae los suyos.
 */
const DOT_PATH_RE = /^\/(\.well-known\/oauth-[a-z-]+|authorize|token|register|revoke|mcp)(\/|$)/;

export function isDotConnectorPath(path: string): boolean {
    return DOT_PATH_RE.test(path);
}
