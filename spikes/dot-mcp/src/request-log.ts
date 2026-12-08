import crypto from 'node:crypto';
import type { Request, Response, NextFunction } from 'express';

const REDACT = new Set(['password', 'code', 'code_verifier', 'refresh_token', 'client_secret', 'secret', 'token', 'access_token']);
const DROP_HEADERS = new Set(['authorization', 'x-spike-key', 'cookie']);
const MAX_BODY = 2048;

export function redact(v: unknown, depth = 0): unknown {
  if (Array.isArray(v)) return depth > 6 ? '[...]' : v.map(x => redact(x, depth + 1));
  if (v && typeof v === 'object') {
    if (depth > 6) return '[...]';
    const out: Record<string, unknown> = {};
    for (const [k, val] of Object.entries(v)) out[k] = REDACT.has(k.toLowerCase()) ? '[REDACTED]' : redact(val, depth + 1);
    return out;
  }
  return v;
}

const safeDecode = (s: string) => { try { return decodeURIComponent(s); } catch { return s; } };

function trim(v: unknown): unknown {
  if (v === undefined) return undefined;
  const s = JSON.stringify(v);
  return s.length > MAX_BODY ? s.slice(0, MAX_BODY) + '…' : v;
}

/** Evento suelto (una línea JSON); útil para hallazgos del proveedor OAuth. */
export function logEvent(event: string, data: Record<string, unknown> = {}): void {
  console.log(JSON.stringify({ ts: new Date().toISOString(), event, ...data }));
}

// El token de /confirmar/<token> es una credencial: se registra solo un ref (sha256, 12 hex).
function safePath(req: Request): { path: string; ref?: string } {
  const m = /^\/confirmar\/([^/]+)\/?$/i.exec(req.path);
  return m ? { path: '/confirmar/:token', ref: crypto.createHash('sha256').update(safeDecode(m[1])).digest('hex').slice(0, 12) } : { path: req.path };
}

const LOGGED = Symbol('spikeRequestLogged');

/** Una línea JSON por petición entrante (con cuerpo si ya lo parseó express.json/urlencoded). */
export function logRequest(req: Request): void {
  (req as any)[LOGGED] = true;
  const headers: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(req.headers)) if (!DROP_HEADERS.has(k.toLowerCase())) headers[k] = v;
  const body = req.body && typeof req.body === 'object' && Object.keys(req.body).length ? redact(req.body) : undefined;
  const { path, ref } = safePath(req);
  const line: Record<string, unknown> = {
    ts: new Date().toISOString(),
    event: 'request',
    method: req.method,
    path,
    ref,
    query: Object.keys(req.query ?? {}).length ? redact(req.query) : undefined,
    headers,
    body: trim(body),
  };
  const b = body as any;
  if (b && typeof b === 'object' && typeof b.method === 'string') {
    line.jsonrpc = { method: b.method, params_meta: b.params?._meta };
  }
  console.log(JSON.stringify(line));
}

const safely = (fn: () => void) => {
  try { fn(); } catch (e) { console.error(JSON.stringify({ event: 'log_error', error: String(e) })); }
};

/**
 * Se monta ANTES de express.json(): mide el tiempo y registra la respuesta (status, ms, WWW-Authenticate)
 * al terminar. Nunca registra cuerpos de respuesta ni `Location` (lleva el código OAuth).
 * Si la línea de petición no se registró (p. ej. JSON malformado → 400 del parser), se registra aquí sin cuerpo.
 */
export function responseLogger(req: Request, res: Response, next: NextFunction): void {
  const t0 = performance.now();
  const path = safePath(req).path; // se fija al entrar: los routers reescriben req.url
  let done = false;
  const finish = (aborted: boolean) => {
    if (done) return;
    done = true;
    safely(() => {
      if (!(req as any)[LOGGED]) logRequest(req);
      const www = res.getHeader('www-authenticate');
      console.log(JSON.stringify({
        ts: new Date().toISOString(),
        event: 'response',
        method: req.method,
        path,
        status: res.statusCode,
        ms: Math.round(performance.now() - t0),
        wwwAuthenticate: www === undefined ? undefined : String(www),
        aborted: aborted || undefined,
      }));
    });
  };
  res.on('finish', () => finish(false));
  res.on('close', () => finish(!res.writableFinished));
  next();
}

/** Se monta después de los parsers: registra la petición con su cuerpo (no consume el stream). */
export function requestLogger(req: Request, _res: Response, next: NextFunction): void {
  safely(() => logRequest(req));
  next();
}
