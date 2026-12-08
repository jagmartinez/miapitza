import crypto from 'node:crypto';
import express from 'express';
import { mcpAuthRouter, createOAuthMetadata } from '@modelcontextprotocol/sdk/server/auth/router.js';
import { rateLimit } from 'express-rate-limit';
import { SpikeStore } from './store';
import { SpikeOAuthProvider } from './oauth-provider';
import { requestLogger, responseLogger, logEvent } from './request-log';
import { emit, countSubscriptions, EVENT_NAME } from './events';
import { mcpRouter } from './mcp';
import { confirmRouter } from './confirm';

export function createApp(opts: { store: SpikeStore; password: string; baseUrl: string; tz?: string; elicitTimeoutMs?: number; adminKey?: string; forzarEnlace?: boolean }): express.Express {
  const app = express();
  app.set('trust proxy', 1);
  const provider = new SpikeOAuthProvider(opts.store, { password: opts.password, baseUrl: opts.baseUrl });
  app.locals.provider = provider;

  // responseLogger va antes de los parsers (registra también los 400 por JSON malformado);
  // requestLogger va después para incluir el cuerpo ya parseado sin consumir el stream.
  app.use(responseLogger);
  app.use(express.json());
  app.use(express.urlencoded({ extended: false }));
  app.use(requestLogger);

  const issuerUrl = new URL(opts.baseUrl);
  const scopesSupported = ['dot:read', 'dot:hr.decide'];

  const consentLimiter = rateLimit({ windowMs: 15 * 60 * 1000, limit: 20, standardHeaders: true, legacyHeaders: false, message: 'Demasiados intentos. Espera unos minutos.' });
  app.post('/authorize/consent', consentLimiter, (req, res) => provider.consent(req.body, res));

  app.get('/.well-known/oauth-authorization-server', (_req, res) => {
    res.json({ ...createOAuthMetadata({ provider, issuerUrl, scopesSupported }), client_id_metadata_document_supported: true });
  });

  app.use(mcpAuthRouter({ provider, issuerUrl, resourceServerUrl: new URL(opts.baseUrl + '/mcp'), scopesSupported }));
  const mcp = mcpRouter({ store: opts.store, baseUrl: opts.baseUrl, verifier: provider, tz: opts.tz, elicitTimeoutMs: opts.elicitTimeoutMs, forzarEnlace: opts.forzarEnlace });
  app.locals.mcp = mcp;
  app.use(mcp.router);
  app.use(confirmRouter(opts.store));

  // Disparador manual de eventos para el spike; sin SPIKE_ADMIN_KEY la ruta no existe (404).
  if (opts.adminKey) {
    const keyHash = crypto.createHash('sha256').update(opts.adminKey).digest();
    app.post('/spike/emitir', async (req, res) => {
      const got = crypto.createHash('sha256').update(req.get('x-spike-key') ?? '').digest();
      if (!crypto.timingSafeEqual(got, keyHash)) {
        logEvent('spike_emitir_rechazado', {});
        res.status(401).json({ error: 'No autorizado' });
        return;
      }
      const parsed = Number.parseInt(String(req.query.n ?? '1'), 10);
      const n = Number.isFinite(parsed) ? Math.min(5, Math.max(1, parsed)) : 1;
      const { activas, expiradas } = countSubscriptions(opts.store);
      const entregas = [];
      for (let i = 1; i <= n; i++) {
        entregas.push(...await emit(opts.store, EVENT_NAME, { secuencia: i, emitidoEn: new Date().toISOString(), mensaje: 'Evento de prueba de MiaPitza' }));
      }
      logEvent('spike_emitir', { n, activas, expiradas, entregas: entregas.length });
      res.json({ n, activas, expiradas, entregas });
    });
  }

  return app;
}
