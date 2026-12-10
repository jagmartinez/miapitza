import express, { type NextFunction, type Request, type Response, type Router } from 'express';
import { MemoryStore, rateLimit } from 'express-rate-limit';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import { requireBearerAuth } from '@modelcontextprotocol/sdk/server/auth/middleware/bearerAuth.js';
import { getOAuthProtectedResourceMetadataUrl } from '@modelcontextprotocol/sdk/server/auth/router.js';
import type { OAuthTokenVerifier } from '@modelcontextprotocol/sdk/server/auth/provider.js';
import type { AuthInfo } from '@modelcontextprotocol/sdk/server/auth/types.js';
import { ErrorCode, McpError } from '@modelcontextprotocol/sdk/types.js';
import type { DotConfig } from './config';
import { MCP_RATE_PER_MIN, READ_SCOPE } from './constants';
import { sha256Hex } from './crypto';
import { MCP_INSTRUCTIONS } from './instructions';
import { logDot } from './log';
import { registerDecisionTools, registerReadTools, willRegisterDecisionTools, type DecisionDeps, type DecisionToolDef, type ReadToolDef } from './tools/registry';

export const DOT_MCP_NAME = 'miapitza';
export const DOT_MCP_VERSION = '1.0.0';
/** Cuerpo máximo de un POST a /mcp (JSON-RPC de lectura: argumentos pequeños). */
export const MCP_BODY_LIMIT = '256kb';

function rpcError(res: Response, status: number, code: number, message: string): void {
    res.status(status).json({ jsonrpc: '2.0', error: { code, message }, id: null });
}

/** Un `McpServer` por petición: sus tools salen de los scopes del token de esa petición. */
export function buildMcpServer(
    authInfo: AuthInfo,
    tools: ReadToolDef<any>[],
    decisionTools: DecisionToolDef<any>[] = [],
    deps?: DecisionDeps,
): McpServer {
    const server = new McpServer({ name: DOT_MCP_NAME, version: DOT_MCP_VERSION }, { instructions: MCP_INSTRUCTIONS });
    const withDecisions = deps !== undefined && willRegisterDecisionTools(decisionTools, authInfo);
    registerReadTools(server, tools, authInfo, !withDecisions);
    if (withDecisions) registerDecisionTools(server, decisionTools, authInfo, deps);
    server.server.fallbackRequestHandler = async request => {
        logDot('mcp_metodo_desconocido', { method: String(request.method).slice(0, 100), clientId: authInfo.clientId });
        throw new McpError(ErrorCode.MethodNotFound, 'Método no soportado');
    };
    return server;
}

export interface McpRouterOptions {
    verifier: OAuthTokenVerifier;
    cfg: DotConfig;
    tools: ReadToolDef<any>[];
    decisionTools?: DecisionToolDef<any>[];
    now?: () => Date;
}

export interface McpRouterHandle {
    router: Router;
    stop(): void;
}

/**
 * `/mcp` sin estado (sin `mcp-session-id`): cada POST verifica el Bearer,
 * cuenta en el limitador del token y crea su propio servidor y transporte,
 * que se cierran al cerrar la respuesta. GET y DELETE responden 405.
 */
export function buildMcpRouter(opts: McpRouterOptions): McpRouterHandle {
    const router = express.Router();
    const resourceUrl = new URL(opts.cfg.resourceUrl);
    const auth = requireBearerAuth({
        verifier: opts.verifier,
        requiredScopes: [READ_SCOPE],
        resourceMetadataUrl: getOAuthProtectedResourceMetadataUrl(resourceUrl),
        expectedResource: resourceUrl,
    });
    const store = new MemoryStore();
    const limiter = rateLimit({
        windowMs: 60_000,
        limit: MCP_RATE_PER_MIN,
        standardHeaders: true,
        legacyHeaders: false,
        store,
        // Después de `auth`: el token ya es válido. Solo su hash identifica la cuota.
        keyGenerator: req => sha256Hex(req.auth?.token ?? '').slice(0, 16),
        handler: (_req, res) => rpcError(res, 429, -32000, 'Demasiadas solicitudes; espera un minuto.'),
    });

    const methodNotAllowed = (_req: Request, res: Response) => {
        res.set('Allow', 'POST');
        rpcError(res, 405, -32000, 'Método no permitido');
    };
    router.get('/mcp', methodNotAllowed);
    router.delete('/mcp', methodNotAllowed);

    router.post('/mcp', auth, limiter, express.json({ limit: MCP_BODY_LIMIT }), async (req: Request, res: Response) => {
        const authInfo = req.auth!;
        const server = buildMcpServer(authInfo, opts.tools, opts.decisionTools ?? [], { cfg: opts.cfg, now: opts.now ?? (() => new Date()) });
        const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined, enableJsonResponse: false });
        res.on('close', () => {
            transport.close().catch(() => undefined);
            server.close().catch(() => undefined);
        });
        try {
            await server.connect(transport);
            await transport.handleRequest(req, res, req.body);
        } catch (error) {
            logDot('mcp_error', { clientId: authInfo.clientId, error: error instanceof Error ? error.name : 'desconocido' });
            if (!res.headersSent) rpcError(res, 500, ErrorCode.InternalError, 'Error interno');
        }
    });

    // JSON mal formado o demasiado grande: respuesta fija, sin la pila.
    router.use('/mcp', (err: unknown, _req: Request, res: Response, next: NextFunction) => {
        if (res.headersSent) {
            next(err);
            return;
        }
        const status = (err as { status?: unknown })?.status;
        if (status === 413) rpcError(res, 413, ErrorCode.InvalidRequest, 'Cuerpo demasiado grande');
        else if (status === 400) rpcError(res, 400, ErrorCode.ParseError, 'JSON no válido');
        else rpcError(res, 500, ErrorCode.InternalError, 'Error interno');
    });

    return {
        router,
        stop: () => {
            store.shutdown();
        },
    };
}
