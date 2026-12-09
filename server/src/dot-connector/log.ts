import type { NextFunction, Request, Response } from 'express';

/**
 * Logs del conector dot: una línea JSON por evento. Nunca registra contraseñas,
 * códigos, tokens ni secretos (se redactan por nombre de clave, en cualquier
 * profundidad), ni cuerpos de respuesta, `Location` o `Authorization`.
 */

const REDACT_KEYS = new Set([
    'password',
    'code',
    'code_verifier',
    'refresh_token',
    'access_token',
    'client_secret',
    'token',
    'csrf',
    'codigo',
    'secret',
    'authorization',
    'cookie',
]);
const REDACTED = '[REDACTED]';
const MAX_DEPTH = 6;
const MAX_STRING = 512;

function redactAt(v: unknown, depth: number, seen: WeakSet<object>): unknown {
    if (typeof v === 'string') return v.length > MAX_STRING ? `${v.slice(0, MAX_STRING)}…` : v;
    if (typeof v === 'bigint') return v.toString();
    if (!v || typeof v !== 'object') return v;
    if (depth > MAX_DEPTH || seen.has(v)) return '[...]';
    if (v instanceof Date) return v.toISOString();
    if (v instanceof Error) return { name: v.name, message: redactAt(v.message, depth + 1, seen) };
    // `seen` solo cubre la rama actual: corta ciclos sin ocultar objetos compartidos.
    seen.add(v);
    try {
        if (Array.isArray(v)) return v.map(x => redactAt(x, depth + 1, seen));
        const out: Record<string, unknown> = {};
        for (const [k, val] of Object.entries(v)) {
            out[k] = REDACT_KEYS.has(k.toLowerCase()) ? REDACTED : redactAt(val, depth + 1, seen);
        }
        return out;
    } finally {
        seen.delete(v);
    }
}

/** Copia `v` reemplazando por `[REDACTED]` el valor de las claves sensibles, a cualquier profundidad. */
export function redact(v: unknown): unknown {
    return redactAt(v, 0, new WeakSet());
}

/** Un evento del conector en una línea JSON. Nunca lanza. */
export function logDot(event: string, data: Record<string, unknown> = {}): void {
    try {
        const safe = redact(data) as Record<string, unknown>;
        console.log(JSON.stringify({ ...safe, ts: new Date().toISOString(), scope: 'dot', event }));
    } catch {
        console.log(JSON.stringify({ ts: new Date().toISOString(), scope: 'dot', event, logError: true }));
    }
}

/**
 * Registra cada respuesta: método, ruta sin query, estado, duración y
 * `WWW-Authenticate`. No registra cuerpos (de petición ni de respuesta),
 * cabeceras de petición, `Location` (lleva el código OAuth) ni `Authorization`.
 */
export function dotResponseLogger(req: Request, res: Response, next: NextFunction): void {
    const started = process.hrtime.bigint();
    // Se fija al entrar: los routers reescriben req.url.
    const path = String(req.originalUrl ?? req.url ?? '').split('?')[0];
    let done = false;
    const finish = (aborted: boolean) => {
        if (done) return;
        done = true;
        const www = res.getHeader('www-authenticate');
        logDot('respuesta', {
            method: req.method,
            path,
            status: res.statusCode,
            ms: Math.round(Number(process.hrtime.bigint() - started) / 1e6),
            wwwAuthenticate: www === undefined ? undefined : String(www),
            aborted: aborted || undefined,
        });
    };
    res.on('finish', () => finish(false));
    res.on('close', () => finish(!res.writableFinished));
    next();
}
