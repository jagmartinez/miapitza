import type { NextFunction, Request, Response } from 'express';

/**
 * CORS del conector: `/mcp`, `/token`, `/register`, `/revoke` y
 * `/.well-known/*` aceptan cualquier origen y nunca llevan credenciales (los
 * tokens viajan en `Authorization`, no en cookies). `/authorize*` no lleva CORS.
 */
const CORS_PATH_RE = /^\/(?:\.well-known\/.+|(?:mcp|token|register|revoke)(?:\/.*)?)$/;
const ALLOW_HEADERS = 'authorization, content-type, mcp-protocol-version, last-event-id';
const ALLOW_METHODS = 'GET, POST, DELETE, OPTIONS';

export function dotCors(req: Request, res: Response, next: NextFunction): void {
    if (!CORS_PATH_RE.test(req.path)) {
        next();
        return;
    }
    res.set('Access-Control-Allow-Origin', '*');
    res.set('Access-Control-Expose-Headers', 'www-authenticate');
    if (req.method === 'OPTIONS') {
        res.set('Access-Control-Allow-Methods', ALLOW_METHODS);
        res.set('Access-Control-Allow-Headers', ALLOW_HEADERS);
        res.set('Access-Control-Max-Age', '600');
        res.status(204).end();
        return;
    }
    next();
}
