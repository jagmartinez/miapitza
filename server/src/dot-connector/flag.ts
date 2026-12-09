/**
 * Valor de `DOT_CONNECTOR_ENABLED`. Sin dependencias: lo leen `app.ts` (para
 * montar o no el conector) y la validación del entorno, con el mismo criterio.
 *
 * `true`/`1` → encendido; `false`/`0`/vacío/ausente → apagado (sin importar
 * mayúsculas ni espacios). Cualquier otro valor → `null` (configuración inválida).
 */
export function parseDotConnectorFlag(raw: string | undefined): boolean | null {
    const value = (raw ?? '').trim().toLowerCase();
    if (value === '' || value === 'false' || value === '0') return false;
    if (value === 'true' || value === '1') return true;
    return null;
}
