import express, { type Router } from 'express';
import { rateLimit } from 'express-rate-limit';
import { metadataHandler } from '@modelcontextprotocol/sdk/server/auth/handlers/metadata.js';
import { createOAuthMetadata, mcpAuthRouter } from '@modelcontextprotocol/sdk/server/auth/router.js';
import type { OAuthMetadata } from '@modelcontextprotocol/sdk/shared/auth.js';
import type { DotConfig } from './config';
import { consentCsp, handleConsentPost } from './consent';
import { READ_SCOPE } from './constants';
import { esc, sendMessagePage, setAuthorizeHeaders } from './pages';
import type { DotOAuthProvider } from './provider';

const CONSENT_WINDOW_MS = 15 * 60_000;
const CONSENT_LIMIT = 20;
const REGISTER_WINDOW_MS = 3_600_000;
const REGISTER_LIMIT = 10;

/**
 * Rutas del servidor de autorización del conector dot, montadas en la raíz:
 * metadatos propios, `POST /authorize/consent` y, después, `mcpAuthRouter`.
 */
export function buildOAuthRouter(provider: DotOAuthProvider, cfg: DotConfig): Router {
    const router = express.Router();
    const csp = consentCsp(cfg);
    const issuerUrl = new URL(cfg.publicBaseUrl);
    const scopesSupported = [READ_SCOPE];

    // Headers de toda respuesta de /authorize*, también las del SDK.
    router.use('/authorize', (_req, res, next) => {
        setAuthorizeHeaders(res, csp);
        next();
    });

    // 1. Metadatos propios, antes de los del SDK.
    const metadata: OAuthMetadata & { client_id_metadata_document_supported?: boolean } = {
        ...createOAuthMetadata({ provider, issuerUrl, scopesSupported }),
        token_endpoint_auth_methods_supported: ['none'],
        revocation_endpoint_auth_methods_supported: ['none'],
        scopes_supported: scopesSupported,
        ...(cfg.cimdHostAllowlist.length > 0 ? { client_id_metadata_document_supported: true } : {}),
    };
    router.use('/.well-known/oauth-authorization-server', metadataHandler(metadata));

    // 2. Envío del consentimiento.
    const consentLimiter = rateLimit({
        windowMs: CONSENT_WINDOW_MS,
        limit: CONSENT_LIMIT,
        standardHeaders: true,
        legacyHeaders: false,
        handler: (_req, res) => {
            sendMessagePage(res, 429, csp, 'Demasiados intentos', esc('Demasiados intentos. Espera unos minutos y vuelve a empezar desde ChatGPT.'));
        },
    });
    router.post(
        '/authorize/consent',
        consentLimiter,
        express.urlencoded({ extended: false, limit: '4kb' }),
        (req, res) => {
            void handleConsentPost(req, res, provider.consentDeps);
        },
    );

    // 3. SDK: /authorize, /token, /register, /revoke y metadatos del recurso.
    router.use(mcpAuthRouter({
        provider,
        issuerUrl,
        resourceServerUrl: new URL(cfg.resourceUrl),
        scopesSupported,
        clientRegistrationOptions: { rateLimit: { windowMs: REGISTER_WINDOW_MS, limit: REGISTER_LIMIT } },
    }));

    return router;
}
