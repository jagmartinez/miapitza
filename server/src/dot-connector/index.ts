import express, { type NextFunction, type Request, type Response, type Router } from 'express';
import { buildAuthContext } from '../services/auth-context.service';
import { LoginAttemptService } from '../services/login-attempt.service';
import { TwoFactorService } from '../services/twoFactor.service';
import { DotClientsStore } from './clients';
import type { DotConfig } from './config';
import { consentCsp, type ConsentDeps } from './consent';
import { dotCors } from './cors';
import { dotResponseLogger, logDot } from './log';
import { buildMcpRouter } from './mcp-server';
import { buildOAuthRouter } from './oauth-routes';
import { esc, sendMessagePage } from './pages';
import { isDotConnectorPath } from './paths';
import { DotOAuthProvider } from './provider';
import type { DecisionToolDef, ReadToolDef } from './tools/registry';
import { DECISION_TOOLS, READ_TOOLS } from './tools';
import { crearToolsNovedades } from './tools/novedades';

export { isDotConnectorPath } from './paths';
export { MCP_INSTRUCTIONS } from './instructions';

export interface DotConnectorHandle {
    router: Router;
    cfg: DotConfig;
    stop(): void;
}

/** Errores de los parsers del conector (cuerpo grande o mal formado): mensaje fijo, sin la pila. */
function dotErrorHandler(cfg: DotConfig) {
    const csp = consentCsp(cfg);
    return (err: unknown, req: Request, res: Response, next: NextFunction) => {
        if (res.headersSent) {
            next(err);
            return;
        }
        const raw = (err as { status?: unknown })?.status;
        const status = typeof raw === 'number' && raw >= 400 && raw < 500 ? raw : 500;
        logDot('error_http', { path: req.path, status, type: (err as { type?: unknown })?.type });
        const texto = status === 413 ? 'La solicitud es demasiado grande.' : status === 500 ? 'Error interno.' : 'La solicitud no es válida.';
        if (req.path.startsWith('/authorize')) {
            sendMessagePage(res, status, csp, 'Solicitud no válida', esc(texto));
            return;
        }
        res.status(status).json({ error: status === 500 ? 'server_error' : 'invalid_request', error_description: texto });
    };
}

/**
 * Conector dot montado en la raíz de la app: servidor de autorización OAuth
 * y `/mcp`. Solo atiende `isDotConnectorPath`; cualquier otra ruta sale del
 * router sin tocar headers ni logs.
 */
export function createDotConnector(
    cfg: DotConfig,
    deps: Partial<{ now: () => Date; tools: ReadToolDef<any>[]; decisionTools: DecisionToolDef<any>[] }> = {},
): DotConnectorHandle {
    const now = deps.now ?? (() => new Date());
    const consentDeps: ConsentDeps = {
        cfg,
        now,
        buildAuthContext,
        loginAttempts: new LoginAttemptService(),
        twoFactor: TwoFactorService,
    };
    const provider = new DotOAuthProvider({ ...consentDeps, clients: new DotClientsStore(cfg, { now }) });
    const mcp = buildMcpRouter({ verifier: provider, cfg, tools: deps.tools ?? [...READ_TOOLS, ...crearToolsNovedades(cfg)], decisionTools: deps.decisionTools ?? DECISION_TOOLS, now });

    const router = express.Router();
    router.use((req, _res, next) => (isDotConnectorPath(req.path) ? next() : next('router')));
    router.use(dotResponseLogger);
    router.use(dotCors);
    router.use(mcp.router);
    router.use(buildOAuthRouter(provider, cfg));
    router.use(dotErrorHandler(cfg));

    return { router, cfg, stop: mcp.stop };
}
