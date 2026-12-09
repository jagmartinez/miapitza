import { UNTRUSTED_LABEL, UNTRUSTED_MAX } from '../constants';

/**
 * Texto escrito por terceros (empleados, clientes, productos): se normaliza,
 * se quitan controles y enlaces y se recorta. Nunca debe leerse como
 * instrucciones; por eso viaja en `textoNoConfiable` con una etiqueta fija.
 */

const LINK = '[enlace eliminado]';
const MARKDOWN_LINK_RE = /\[([^\]]*)\]\([^)]*\)/g;
/** Cualquier `esquema:valor` sin espacio tras los dos puntos (http:, mailto:, data:, javascript:…). "Nota: x" sobrevive. */
const SCHEME_RE = /(?<![\p{L}\p{N}])\p{L}[\p{L}\p{N}+.-]*:(?=\S)\S+/gu;
/** IPv4 con puerto y ruta opcionales. */
const IPV4_RE = /(?<![\p{L}\p{N}.])(?:\d{1,3}\.){3}\d{1,3}(?::\d+)?(?:[/?#]\S*)?/gu;
/**
 * Host `etiqueta(.etiqueta)+` con puerto y ruta opcionales. La última etiqueta
 * es solo letras (2 o más) o punycode `xn--…`, y la primera no es solo dígitos:
 * `3.50`, `10.30pm`, `2.5kg` y `Mesa 5.Luego` sobreviven; `bit.ly` y
 * `a.b.example.org` no. Prosa como `algo.es` se elimina (falso positivo
 * aceptado). Tras una primera etiqueta numérica el resto se sigue evaluando:
 * `1.evil.com` pierde `evil.com`. Tras la última etiqueta solo se rechaza una
 * letra (para que el retroceso no acorte la etiqueta, p. ej. `evil.co` de
 * `evil.com`); un dígito o guion pegado (`evil.com1`, `evil.com-x`) no salva el
 * host: se elimina y queda el sufijo (`[enlace eliminado]1`).
 */
const HOST_RE = /(?<![\p{L}\p{N}-])(?!\p{N}+\.)[\p{L}\p{N}-]+(?:\.[\p{L}\p{N}-]+)*\.(?:xn--[\p{L}\p{N}-]+|\p{L}{2,}(?!\p{L}))(?::\d+)?(?:[/?#]\S*)?/gu;
/** Puntos que un navegador acepta como separador de host y que NFKC no convierte en ".". */
const DOT_LIKE_RE = /[\u3002\uFF0E\uFF61\uFE52]/g;
/** Controles (Cc) y caracteres de formato (Cf): bidi, ancho cero, BOM y el bloque Tags (texto invisible). */
const CONTROL_RE = /[\p{Cc}\p{Cf}]/gu;

function collapse(s: string): string {
    return s.replace(/\s+/g, ' ').trim();
}

export function sanitizeUntrusted(s: string | null | undefined): string | null {
    if (s === null || s === undefined) return null;
    // Saltos y tabuladores pasan a espacio antes de quitar los controles.
    let out = collapse(String(s)).replace(CONTROL_RE, '');
    // NFKC: letras y puntos de ancho completo pasan a su forma básica; los puntos
    // ideográficos se tratan como "." para que no escondan un host.
    out = out.normalize('NFKC').replace(DOT_LIKE_RE, '.');
    out = out
        .replace(MARKDOWN_LINK_RE, (_m, text: string) => `${text} ${LINK}`)
        .replace(SCHEME_RE, LINK)
        .replace(IPV4_RE, LINK)
        .replace(HOST_RE, LINK);
    out = collapse(out);
    // Al final: las sustituciones pueden alargar el texto. Puntos de código, no UTF-16.
    const points = Array.from(out);
    if (points.length > UNTRUSTED_MAX) out = `${points.slice(0, UNTRUSTED_MAX - 1).join('')}…`;
    return out;
}

export function untrustedFields<K extends string>(
    f: Record<K, string | null | undefined>,
): { etiqueta: string } & Record<K, string | null> {
    const out = { etiqueta: UNTRUSTED_LABEL } as { etiqueta: string } & Record<K, string | null>;
    for (const key of Object.keys(f) as K[]) {
        (out as Record<K, string | null>)[key] = sanitizeUntrusted(f[key]);
    }
    // La etiqueta es fija aunque un campo se llame igual.
    out.etiqueta = UNTRUSTED_LABEL;
    return out;
}
