import crypto from 'node:crypto';
import type { Request, Response, Router } from 'express';
import express from 'express';
import { z } from 'zod';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import { requireBearerAuth } from '@modelcontextprotocol/sdk/server/auth/middleware/bearerAuth.js';
import { getOAuthProtectedResourceMetadataUrl } from '@modelcontextprotocol/sdk/server/auth/router.js';
import type { OAuthTokenVerifier } from '@modelcontextprotocol/sdk/server/auth/provider.js';
import type { AuthInfo } from '@modelcontextprotocol/sdk/server/auth/types.js';
import { ErrorCode, McpError, isInitializeRequest } from '@modelcontextprotocol/sdk/types.js';
import { SpikeStore } from './store';
import { createConfirmation } from './confirm';
import { logEvent, redact } from './request-log';
import { registerEventHandlers } from './events';

export const INSTRUCTIONS = 'Servidor de prueba de MiaPitza. Responde en español. Nunca decidas sin que el dueño confirme.';
const DECIDE_SCOPE = 'dot:hr.decide';
export const DEFAULT_TZ = 'America/Managua';
export const ELICIT_TIMEOUT_MS = 5 * 60_000;
export const SESSION_IDLE_MS = 60 * 60_000;
export const SWEEP_EVERY_MS = 10 * 60_000;

const horaLocal = (d: Date, tz: string) =>
  new Intl.DateTimeFormat('es-MX', { timeZone: tz, hour: '2-digit', minute: '2-digit', hourCycle: 'h23' }).format(d);

const result = (data: Record<string, unknown>) => ({
  content: [{ type: 'text' as const, text: JSON.stringify(data) }],
  structuredContent: data,
});

/** Un McpServer por sesión: la lista de tools depende de los scopes del token con que se inicializó. */
export interface McpCtx { store: SpikeStore; baseUrl: string; authInfo: AuthInfo; tz?: string; elicitTimeoutMs?: number; forzarEnlace?: boolean }

export function buildMcpServer(ctx: McpCtx): McpServer {
  const server = new McpServer({ name: 'miapitza-spike', version: '0.0.1' }, { instructions: INSTRUCTIONS });

  server.registerTool('hora_servidor', {
    title: 'Hora del servidor',
    description: 'Devuelve la hora actual del servidor de prueba (ISO) y la hora local (HH:MM) de los datos.',
    annotations: { readOnlyHint: true, openWorldHint: false },
  }, async () => {
    const now = new Date();
    return result({ ahora: now.toISOString(), datosA: horaLocal(now, ctx.tz ?? DEFAULT_TZ) });
  });

  if (ctx.authInfo.scopes.includes(DECIDE_SCOPE)) {
    server.registerTool('decision_falsa', {
      title: 'Decisión de prueba',
      description: 'Propone aprobar o rechazar una solicitud de prueba. Siempre pide confirmación al dueño; no aplica nada real.',
      inputSchema: { id: z.number().int(), decision: z.enum(['APROBAR', 'RECHAZAR']) },
      annotations: { destructiveHint: true, openWorldHint: false },
    }, async ({ id, decision }, extra) => {
      if (!extra.authInfo?.scopes.includes(DECIDE_SCOPE)) {
        logEvent('decision_falsa', { id, decision, via: 'ninguna', resultado: 'sin_permiso' });
        return { content: [{ type: 'text' as const, text: 'Falta el permiso para proponer decisiones (dot:hr.decide).' }], isError: true };
      }
      const verbo = decision === 'APROBAR' ? 'Aprobar' : 'Rechazar';
      const link = (motivo: string, error?: string) => {
        const c = createConfirmation(ctx.store, `${verbo} 90 min de horas extra a Persona de Prueba (solicitud ${id})`, ctx.baseUrl);
        logEvent('decision_falsa', { id, decision, via: 'enlace', motivo, error });
        return result({ estado: 'pendiente_confirmacion', id, decision, confirmUrl: c.url, mensaje: `Para confirmar, el dueño debe abrir este enlace: ${c.url}` });
      };
      if (ctx.forzarEnlace) return link('forzado');
      if (!server.server.getClientCapabilities()?.elicitation?.form) return link('sin_capability_form');
      const timeoutMs = ctx.elicitTimeoutMs ?? ELICIT_TIMEOUT_MS;
      try {
        logEvent('elicitation_enviada', { id, decision, timeoutMs });
        const r = await server.server.elicitInput({
          message: `¿${verbo} 90 min de horas extra a Persona de Prueba?`,
          requestedSchema: { type: 'object', properties: { confirmar: { type: 'boolean' } }, required: ['confirmar'] },
        }, { relatedRequestId: extra.requestId, timeout: timeoutMs });
        const ok = r.action === 'accept' && r.content?.confirmar === true;
        logEvent('decision_falsa', { id, decision, via: 'elicitation', action: r.action, content: r.content, resultado: ok ? 'confirmado' : 'cancelado' });
        return result(ok ? { estado: 'confirmado', id, decision } : { estado: 'cancelado', id, decision });
      } catch (e) {
        const timeout = e instanceof McpError && e.code === ErrorCode.RequestTimeout;
        return link(timeout ? 'timeout' : 'error_elicitation', String(e));
      }
    });
  }

  registerEventHandlers(server, ctx.store);
  // Métodos no manejados (p. ej. un nombre de eventos distinto al documentado): se registran y se responde -32601.
  server.server.fallbackRequestHandler = async (req) => {
    logEvent('jsonrpc_metodo_desconocido', { method: req.method, params: redact(req.params), clientId: ctx.authInfo.clientId });
    throw new McpError(ErrorCode.MethodNotFound, `Método no soportado: ${req.method}`);
  };
  return server;
}

interface Session { transport: StreamableHTTPServerTransport; clientId: string; lastSeen: number }

export interface McpHandle {
  router: Router;
  size(): number;
  /** Cierra sesiones sin actividad por más de 1 h y registra cuántas quedan vivas. */
  sweep(now?: number): void;
  stop(): void;
}

export function mcpRouter(opts: { store: SpikeStore; baseUrl: string; verifier: OAuthTokenVerifier; tz?: string; elicitTimeoutMs?: number; forzarEnlace?: boolean }): McpHandle {
  const r = express.Router();
  const sessions = new Map<string, Session>();

  const sweep = (now = Date.now()) => {
    let cerradas = 0;
    for (const [id, s] of sessions) {
      if (now - s.lastSeen > SESSION_IDLE_MS) {
        sessions.delete(id);
        cerradas++;
        s.transport.close().catch(e => logEvent('mcp_close_error', { sessionId: id, error: String(e) }));
      }
    }
    logEvent('mcp_sweep', { cerradas, vivas: sessions.size });
  };
  const timer = setInterval(sweep, SWEEP_EVERY_MS);
  timer.unref();
  const resourceUrl = new URL(opts.baseUrl + '/mcp');
  const auth = requireBearerAuth({
    verifier: opts.verifier,
    resourceMetadataUrl: getOAuthProtectedResourceMetadataUrl(resourceUrl),
    expectedResource: resourceUrl,
  });

  const notFound = (res: Response, why: string) =>
    res.status(404).json({ jsonrpc: '2.0', error: { code: -32001, message: `Sesión no encontrada (${why})` }, id: null });

  r.all('/mcp', auth, async (req: Request, res: Response) => {
    const authInfo = req.auth!;
    const sid = req.get('mcp-session-id');

    if (sid) {
      const s = sessions.get(sid);
      if (!s) { logEvent('mcp_session_unknown', { sessionId: sid }); notFound(res, 'desconocida'); return; }
      if (s.clientId !== authInfo.clientId) { logEvent('mcp_session_client_mismatch', { sessionId: sid, clientId: authInfo.clientId }); notFound(res, 'otro cliente'); return; }
      s.lastSeen = Date.now();
      await s.transport.handleRequest(req, res, req.body);
      return;
    }

    if (req.method !== 'POST' || !isInitializeRequest(req.body)) {
      res.status(400).json({ jsonrpc: '2.0', error: { code: -32000, message: 'Falta mcp-session-id o no es initialize' }, id: null });
      return;
    }

    const params = req.body.params;
    logEvent('mcp_initialize', {
      protocolVersion: params.protocolVersion,
      clientInfo: params.clientInfo,
      capabilities: params.capabilities,
      clientId: authInfo.clientId,
      scopes: authInfo.scopes,
    });
    const transport = new StreamableHTTPServerTransport({
      sessionIdGenerator: () => crypto.randomUUID(),
      enableJsonResponse: false,
      onsessioninitialized: id => { sessions.set(id, { transport, clientId: authInfo.clientId, lastSeen: Date.now() }); },
    });
    transport.onclose = () => { if (transport.sessionId) sessions.delete(transport.sessionId); };
    const server = buildMcpServer({ store: opts.store, baseUrl: opts.baseUrl, authInfo, tz: opts.tz, elicitTimeoutMs: opts.elicitTimeoutMs, forzarEnlace: opts.forzarEnlace });
    await server.connect(transport);
    await transport.handleRequest(req, res, req.body);
    if (!transport.sessionId || !sessions.has(transport.sessionId)) {
      logEvent('mcp_initialize_sin_sesion', { status: res.statusCode, clientId: authInfo.clientId });
      await transport.close().catch(() => {});
      await server.close().catch(() => {});
    }
  });
  return { router: r, size: () => sessions.size, sweep, stop: () => clearInterval(timer) };
}
