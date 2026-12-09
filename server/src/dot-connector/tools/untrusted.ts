import { UNTRUSTED_LABEL, UNTRUSTED_MAX } from '../constants';

/**
 * Texto escrito por terceros (empleados, clientes, productos): se normaliza,
 * se quitan controles y enlaces y se recorta. Nunca debe leerse como
 * instrucciones; por eso viaja en `textoNoConfiable` con una etiqueta fija.
 */

const LINK = '[enlace eliminado]';
const MARKDOWN_LINK_RE = /\[([^\]]*)\]\([^)]*\)/g;
const URL_RE = /\b(?:https?|ftp):\/\/\S+/gi;
const WWW_RE = /\bwww\.\S+/gi;
const DOMAIN_RE = /\b[a-z0-9-]+(?:\.[a-z0-9-]+)*\.(?:com|net|org|io|ai|app|dev|xyz|me|co|ni|mx|es)\b\S*/gi;
/** Controles C0/C1, más los de formato que reordenan u ocultan texto (bidi, ancho cero, BOM). */
// eslint-disable-next-line no-control-regex -- quitar controles es el propósito
const CONTROL_RE = /[\u0000-\u001F\u007F-\u009F\u00AD\u061C\u180E\u200B-\u200F\u202A-\u202E\u2060-\u2064\u2066-\u206F\uFEFF]/g;

function collapse(s: string): string {
    return s.replace(/\s+/g, ' ').trim();
}

export function sanitizeUntrusted(s: string | null | undefined): string | null {
    if (s === null || s === undefined) return null;
    // Saltos y tabuladores pasan a espacio antes de quitar los controles.
    let out = collapse(String(s).normalize('NFC')).replace(CONTROL_RE, '');
    out = out
        .replace(MARKDOWN_LINK_RE, (_m, text: string) => `${text} ${LINK}`)
        .replace(URL_RE, LINK)
        .replace(WWW_RE, LINK)
        .replace(DOMAIN_RE, LINK);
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
