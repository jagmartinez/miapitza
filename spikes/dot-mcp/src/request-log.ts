import type { Request, Response, NextFunction } from 'express';

const REDACT = new Set(['password', 'code', 'code_verifier', 'refresh_token', 'client_secret', 'secret']);
const DROP_HEADERS = new Set(['authorization', 'x-spike-key', 'cookie']);
const MAX_BODY = 2048;

function redact(v: unknown, depth = 0): unknown {
  if (Array.isArray(v)) return depth > 6 ? '[...]' : v.map(x => redact(x, depth + 1));
  if (v && typeof v === 'object') {
    if (depth > 6) return '[...]';
    const out: Record<string, unknown> = {};
    for (const [k, val] of Object.entries(v)) out[k] = REDACT.has(k.toLowerCase()) ? '[REDACTED]' : redact(val, depth + 1);
    return out;
  }
  return v;
}

function trim(v: unknown): unknown {
  if (v === undefined) return undefined;
  const s = JSON.stringify(v);
  return s.length > MAX_BODY ? s.slice(0, MAX_BODY) + '…' : v;
}

/** Evento suelto (una línea JSON); útil para hallazgos del proveedor OAuth. */
export function logEvent(event: string, data: Record<string, unknown> = {}): void {
  console.log(JSON.stringify({ ts: new Date().toISOString(), event, ...data }));
}

/** Una línea JSON por petición entrante. Debe correr después de express.json(). */
export function logRequest(req: Request): void {
  const headers: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(req.headers)) if (!DROP_HEADERS.has(k.toLowerCase())) headers[k] = v;
  const body = req.body && typeof req.body === 'object' && Object.keys(req.body).length ? redact(req.body) : undefined;
  const line: Record<string, unknown> = {
    ts: new Date().toISOString(),
    event: 'request',
    method: req.method,
    path: req.path,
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

export function requestLogger(req: Request, _res: Response, next: NextFunction): void {
  try {
    logRequest(req);
  } catch (e) {
    console.error(JSON.stringify({ event: 'log_error', error: String(e) }));
  }
  next();
}
