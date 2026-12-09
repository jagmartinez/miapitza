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

/**
 * Proveedor OAuth del conector dot para `mcpAuthRouter`. Esta fase solo
 * implementa `authorize`; canje, refresh, verificación y revocación llegan
 * después y, mientras tanto, fallan cerrados.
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

    async challengeForAuthorizationCode(_client: OAuthClientInformationFull, _code: string): Promise<string> {
        throw new Error('no implementado');
    }

    async exchangeAuthorizationCode(
        _client: OAuthClientInformationFull,
        _code: string,
        _codeVerifier?: string,
        _redirectUri?: string,
        _resource?: URL,
    ): Promise<OAuthTokens> {
        throw new Error('no implementado');
    }

    async exchangeRefreshToken(
        _client: OAuthClientInformationFull,
        _refreshToken: string,
        _scopes?: string[],
        _resource?: URL,
    ): Promise<OAuthTokens> {
        throw new Error('no implementado');
    }

    async verifyAccessToken(_token: string): Promise<AuthInfo> {
        throw new Error('no implementado');
    }

    async revokeToken(_client: OAuthClientInformationFull, _request: OAuthTokenRevocationRequest): Promise<void> {
        throw new Error('no implementado');
    }
}
