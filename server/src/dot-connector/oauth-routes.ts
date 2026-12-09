import express, { type Router } from 'express';
import { rateLimit } from 'express-rate-limit';
import { metadataHandler } from '@modelcontextprotocol/sdk/server/auth/handlers/metadata.js';
import { createOAuthMetadata, mcpAuthRouter } from '@modelcontextprotocol/sdk/server/auth/router.js';
import type { OAuthMetadata } from '@modelcontextprotocol/sdk/shared/auth.js';
import type { DotConfig } from './config';
import { consentCsp, handleConsentCancel, handleConsentPost, renderRedirectRejected } from './consent';
import { GRANTABLE_SCOPES } from './constants';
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

const STATE_MAX = 2048;

/**
 * Agrega `iss` a una redirección de respuesta de autorización (con `code` o
 * `error`). Las de error del SDK no traen `state` cuando falla la validación
 * de parámetros (lo lee solo si todos son válidos): se copia el de la
 * solicitud original si es texto acotado (RFC 6749 §4.1.2.1).
 */
export function withAuthorizationResponseParams(url: string, issuer: string, req: { method: string; query: unknown; body: unknown }): string {
    let parsed: URL;
    try {
        parsed = new URL(url);
    } catch {
        return url;
    }
    const isError = parsed.searchParams.has('error');
    if (!isError && !parsed.searchParams.has('code')) return url;
    parsed.searchParams.set('iss', issuer);
    if (isError && !parsed.searchParams.has('state')) {
        const source = req.method === 'POST' ? req.body : req.query;
        const state = source && typeof source === 'object' ? (source as Record<string, unknown>).state : undefined;
        if (typeof state === 'string' && state.length > 0 && state.length <= STATE_MAX) parsed.searchParams.set('state', state);
    }
    return parsed.toString();
}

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
    const scopesSupported = [...GRANTABLE_SCOPES];

    // Metadatos propios (se sirven en el paso 1); su `issuer` es el `iss` de RFC 9207.
    const metadata: OAuthMetadata & {
        client_id_metadata_document_supported?: boolean;
        authorization_response_iss_parameter_supported: boolean;
    } = {
        ...createOAuthMetadata({ provider, issuerUrl, scopesSupported }),
        token_endpoint_auth_methods_supported: ['none'],
        revocation_endpoint_auth_methods_supported: ['none'],
        scopes_supported: scopesSupported,
        authorization_response_iss_parameter_supported: true,
        ...(cfg.cimdHostAllowlist.length > 0 ? { client_id_metadata_document_supported: true } : {}),
    };
    const issuer = metadata.issuer;

    // Headers de toda respuesta de /authorize*, también las del SDK. Toda
    // redirección de /authorize* es una respuesta de autorización: lleva `iss`
    // (RFC 9207), también las de error que el SDK arma por su cuenta.
    router.use('/authorize', (req, res, next) => {
        setAuthorizeHeaders(res, csp);
        const redirect = res.redirect.bind(res) as (status: number, url: string) => void;
        res.redirect = ((a: unknown, b?: unknown) => {
            const status = typeof a === 'number' ? a : typeof b === 'number' ? b : 302;
            const url = typeof a === 'string' ? a : String(b);
            redirect(status, withAuthorizationResponseParams(url, issuer, req));
        }) as typeof res.redirect;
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

    // Botón Cancelar del consentimiento: redirige con access_denied (e iss).
    router.post(
        '/authorize/cancel',
        consentLimiter,
        express.urlencoded({ extended: false, limit: '4kb' }),
        (req, res) => {
            void handleConsentCancel(req, res, provider.consentDeps);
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
