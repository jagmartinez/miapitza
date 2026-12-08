import express from 'express';
import { mcpAuthRouter, createOAuthMetadata } from '@modelcontextprotocol/sdk/server/auth/router.js';
import { rateLimit } from 'express-rate-limit';
import { SpikeStore } from './store';
import { SpikeOAuthProvider } from './oauth-provider';
import { requestLogger } from './request-log';
import { mcpRouter } from './mcp';
import { confirmRouter } from './confirm';

export function createApp(opts: { store: SpikeStore; password: string; baseUrl: string; tz?: string; elicitTimeoutMs?: number }): express.Express {
  const app = express();
  app.set('trust proxy', 1);
  const provider = new SpikeOAuthProvider(opts.store, { password: opts.password, baseUrl: opts.baseUrl });
  app.locals.provider = provider;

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
  const mcp = mcpRouter({ store: opts.store, baseUrl: opts.baseUrl, verifier: provider, tz: opts.tz, elicitTimeoutMs: opts.elicitTimeoutMs });
  app.locals.mcp = mcp;
  app.use(mcp.router);
  app.use(confirmRouter(opts.store));

  return app;
}
