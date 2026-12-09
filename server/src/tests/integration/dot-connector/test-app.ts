import express, { type Express } from 'express';
import type { DotConfig } from '../../../dot-connector/config';
import { DotClientsStore } from '../../../dot-connector/clients';
import type { ConsentDeps } from '../../../dot-connector/consent';
import { buildOAuthRouter, type OAuthRouterOptions } from '../../../dot-connector/oauth-routes';
import { DotOAuthProvider } from '../../../dot-connector/provider';
import { buildAuthContext } from '../../../services/auth-context.service';
import { LoginAttemptService } from '../../../services/login-attempt.service';
import { TwoFactorService } from '../../../services/twoFactor.service';

/**
 * App mínima para las pruebas de integración del servidor OAuth del conector
 * dot: express + `json`/`urlencoded` + `buildOAuthRouter` sobre la BD de
 * integración. No es un archivo de prueba. Se crea una por prueba para que el
 * limitador de `/authorize/consent` (en memoria) empiece en cero.
 */

// URL de prueba inventada (fixture); no se copia a producción.
export const REDIRECT = 'https://chatgpt.com/connector/oauth/cb';
export const LOOPBACK = 'http://localhost:6274/cb';

export function makeTestCfg(over: Partial<DotConfig> = {}): DotConfig {
    return {
        publicBaseUrl: 'https://dot.test',
        resourceUrl: 'https://dot.test/mcp',
        publicOrigin: 'https://dot.test',
        webAppUrl: 'https://app.dot.test',
        redirectUriAllowlist: [REDIRECT, LOOPBACK],
        cimdHostAllowlist: [],
        encKey: Buffer.alloc(32, 7),
        encKeyVersion: 1,
        refreshGraceMs: 60_000,
        ...over,
    };
}

export interface TestApp {
    app: Express;
    cfg: DotConfig;
    deps: ConsentDeps;
    provider: DotOAuthProvider;
}

export function makeTestApp(
    opts: { cfg?: Partial<DotConfig>; now?: () => Date; router?: OAuthRouterOptions } = {},
): TestApp {
    const cfg = makeTestCfg(opts.cfg);
    const now = opts.now ?? (() => new Date());
    const deps: ConsentDeps = {
        cfg,
        now,
        buildAuthContext,
        loginAttempts: new LoginAttemptService(),
        twoFactor: TwoFactorService,
    };
    const provider = new DotOAuthProvider({ ...deps, clients: new DotClientsStore(cfg, { now }) });
    const app = express();
    app.use(express.json());
    app.use(express.urlencoded({ extended: true }));
    app.use(buildOAuthRouter(provider, cfg, opts.router));
    return { app, cfg, deps, provider };
}
