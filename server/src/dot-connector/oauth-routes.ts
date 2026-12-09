import express, { type Router } from 'express';
import { rateLimit } from 'express-rate-limit';
import { metadataHandler } from '@modelcontextprotocol/sdk/server/auth/handlers/metadata.js';
import { createOAuthMetadata, mcpAuthRouter } from '@modelcontextprotocol/sdk/server/auth/router.js';
import type { OAuthMetadata } from '@modelcontextprotocol/sdk/shared/auth.js';
import type { DotConfig } from './config';
import { consentCsp, handleConsentPost, renderRedirectRejected } from './consent';
import { READ_SCOPE } from './constants';
import { logDot } from './log';
import { esc, sendMessagePage, setAuthorizeHeaders } from './pages';
import type { DotOAuthProvider } from './provider';

const CONSENT_WINDOW_MS = 15 * 60_000;
const CONSENT_LIMIT = 20;
const REGISTER_WINDOW_MS = 3_600_000;
const REGISTER_LIMIT = 10;
/** No más laxo que el limitador de autorización del SDK (100 cada 15 min). */
const AUTHORIZE_WINDOW_MS = 15 * 60_000;
const AUTHORIZE_LIMIT = 100;

export interface OAuthRouterOptions {
    /** Limitador por IP de todo `/authorize*` (GET y POST, incluido el consentimiento). */
    authorizeRateLimit?: { windowMs: number; limit: number };
}

/**
 * Rutas del servidor de autorización del conector dot, montadas en la raíz:
 * metadatos propios, `POST /authorize/consent` y, después, `mcpAuthRouter`.
 */
export function buildOAuthRouter(provider: DotOAuthProvider, cfg: DotConfig, opts: OAuthRouterOptions = {}): Router {
    const router = express.Router();
    const csp = consentCsp(cfg);
    const issuerUrl = new URL(cfg.publicBaseUrl);
    const scopesSupported = [READ_SCOPE];

    // Headers de toda respuesta de /authorize*, también las del SDK.
    router.use('/authorize', (_req, res, next) => {
        setAuthorizeHeaders(res, csp);
        next();
    });

    // Limitador por IP de todo /authorize*, antes de la guardia de redirect_uri
    // (que escribe rechazos) y del consentimiento: al pasarse responde 429 sin
    // tocar la BD.
    const authorizeLimit = opts.authorizeRateLimit ?? { windowMs: AUTHORIZE_WINDOW_MS, limit: AUTHORIZE_LIMIT };
    router.use('/authorize', rateLimit({
        windowMs: authorizeLimit.windowMs,
        limit: authorizeLimit.limit,
        standardHeaders: true,
        legacyHeaders: false,
        handler: (_req, res) => {
            sendMessagePage(res, 429, csp, 'Demasiadas solicitudes', esc('Demasiadas solicitudes. Espera unos minutos y vuelve a empezar desde ChatGPT.'));
        },
    }));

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

    // Guardia de /authorize: el SDK compara redirect_uri relajando el puerto en
    // loopback y, si otro parámetro falla, redirige ahí antes de llamar a
    // `authorize`. Aquí, antes del SDK, la comparación con la allowlist es exacta.
    router.all(
        '/authorize',
        express.urlencoded({ extended: false, limit: '16kb' }),
        (req, res, next) => {
            const source: unknown = req.method === 'POST' ? req.body : req.query;
            const uri = source && typeof source === 'object' ? (source as Record<string, unknown>).redirect_uri : undefined;
            if (uri === undefined || (typeof uri === 'string' && cfg.redirectUriAllowlist.includes(uri))) {
                next();
                return;
            }
            const now = provider.consentDeps.now();
            const shown = typeof uri === 'string' ? uri : '[no es texto]';
            renderRedirectRejected(res, cfg, shown, now).catch(error => {
                logDot('authorize_error', { error: error instanceof Error ? error.message.slice(0, 120) : 'desconocido' });
                sendMessagePage(res, 400, csp, 'No se puede conectar', esc('La dirección de regreso no está permitida.'));
            });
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
