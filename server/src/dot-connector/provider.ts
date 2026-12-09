import type { Response } from 'express';
import type { AuthorizationParams, OAuthServerProvider } from '@modelcontextprotocol/sdk/server/auth/provider.js';
import type { AuthInfo } from '@modelcontextprotocol/sdk/server/auth/types.js';
import type {
    OAuthClientInformationFull,
    OAuthTokenRevocationRequest,
    OAuthTokens,
} from '@modelcontextprotocol/sdk/shared/auth.js';
import type { DotClientsStore } from './clients';
import { startAuthorization, type ConsentDeps } from './consent';
import * as tokens from './tokens';

/**
 * Proveedor OAuth del conector dot para `mcpAuthRouter`: `authorize` muestra
 * el consentimiento y el resto delega en `tokens.ts`.
 */
export class DotOAuthProvider implements OAuthServerProvider {
    readonly clientsStore: DotClientsStore;
    readonly consentDeps: ConsentDeps;

    constructor(deps: ConsentDeps & { clients: DotClientsStore }) {
        const { clients, ...consentDeps } = deps;
        this.clientsStore = clients;
        this.consentDeps = consentDeps;
    }

    authorize(client: OAuthClientInformationFull, params: AuthorizationParams, res: Response): Promise<void> {
        return startAuthorization(client, params, res, this.consentDeps);
    }

    challengeForAuthorizationCode(client: OAuthClientInformationFull, code: string): Promise<string> {
        return tokens.challengeForAuthorizationCode(this.consentDeps, client, code);
    }

    /** El verifier lo comprueba el SDK antes de llamar aquí (PKCE local). */
    exchangeAuthorizationCode(
        client: OAuthClientInformationFull,
        code: string,
        _codeVerifier?: string,
        redirectUri?: string,
        resource?: URL,
    ): Promise<OAuthTokens> {
        return tokens.exchangeAuthorizationCode(this.consentDeps, client, code, redirectUri, resource);
    }

    exchangeRefreshToken(
        client: OAuthClientInformationFull,
        refreshToken: string,
        scopes?: string[],
        resource?: URL,
    ): Promise<OAuthTokens> {
        return tokens.exchangeRefreshToken(this.consentDeps, client, refreshToken, scopes, resource);
    }

    verifyAccessToken(token: string): Promise<AuthInfo> {
        return tokens.verifyAccessToken(this.consentDeps, token);
    }

    revokeToken(client: OAuthClientInformationFull, request: OAuthTokenRevocationRequest): Promise<void> {
        return tokens.revokeToken(this.consentDeps, client, request.token);
    }
}
