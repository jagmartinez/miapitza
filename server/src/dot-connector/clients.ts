import { randomUUID } from 'node:crypto';
import type { OAuthRegisteredClientsStore } from '@modelcontextprotocol/sdk/server/auth/clients.js';
import { InvalidClientMetadataError } from '@modelcontextprotocol/sdk/server/auth/errors.js';
import type { OAuthClientInformationFull } from '@modelcontextprotocol/sdk/shared/auth.js';
import type { DotRejectionKind, OAuthClient } from '@prisma/client';
import type { DotConfig } from './config';
import { CIMD_CACHE_MS, CIMD_MAX_BYTES, CIMD_TIMEOUT_MS } from './constants';
import { logDot } from './log';
import { safeFetchText } from './net/safe-fetch';
import { findClient, recordRejection, upsertClient } from './repo';

/**
 * Registro de clientes OAuth del conector dot.
 *
 * - DCR: solo `redirect_uris` presentes en `DOT_REDIRECT_URI_ALLOWLIST`; el
 *   cliente queda forzado a público (`none`, sin secreto) y con id generado aquí.
 * - CIMD: el `client_id` es la URL HTTPS de su documento de metadatos; solo
 *   hosts de `DOT_CIMD_HOST_ALLOWLIST`, descarga segura, caché de 10 min en
 *   `OAuthClient` y copia vieja si la red falla.
 * - Las `redirect_uris` se vuelven a filtrar con la allowlist vigente en cada
 *   lectura. Las listas vacías niegan todo. Cada rechazo va a log y a
 *   `DotRejectedAttempt`.
 */

const CLIENT_ID_MAX = 191;
const MAX_REJECTIONS_PER_REQUEST = 10;
const MAX_DOC_REDIRECT_URIS = 20;
const REDIRECT_URI_MAX = 2048;
const GRANT_TYPES = ['authorization_code', 'refresh_token'];
const RESPONSE_TYPES = ['code'];

type FetchDoc = (url: string) => Promise<string>;

export class DotClientsStore implements OAuthRegisteredClientsStore {
    private readonly fetchDoc: FetchDoc;
    private readonly now: () => Date;
    private readonly inflight = new Map<string, Promise<OAuthClient | null | 'invalid'>>();

    constructor(
        private readonly cfg: DotConfig,
        deps: { fetchDoc?: FetchDoc; now?: () => Date } = {},
    ) {
        this.fetchDoc = deps.fetchDoc
            ?? (url => safeFetchText(url, {
                allowHosts: cfg.cimdHostAllowlist,
                timeoutMs: CIMD_TIMEOUT_MS,
                maxBytes: CIMD_MAX_BYTES,
            }));
        this.now = deps.now ?? (() => new Date());
    }

    // ------------------------------------------------------------ Registro

    async registerClient(c: OAuthClientInformationFull): Promise<OAuthClientInformationFull> {
        const requested = Array.isArray(c.redirect_uris) ? c.redirect_uris.map(String) : [];
        const uris = [...new Set(requested)];
        const rejected = uris.filter(uri => !this.allowedRedirect(uri));
        if (uris.length === 0 || rejected.length > 0) {
            logDot('dcr_rechazado', {
                causa: uris.length === 0 ? 'sin_redirect_uris' : 'redirect_uri_no_permitida',
                redirect_uris: rejected.slice(0, MAX_REJECTIONS_PER_REQUEST),
            });
            for (const uri of rejected.slice(0, MAX_REJECTIONS_PER_REQUEST)) {
                await this.reject('REDIRECT_URI', uri);
            }
            throw new InvalidClientMetadataError('redirect_uri no permitida');
        }

        // El id lo genera siempre el servidor: nunca se acepta uno de afuera.
        const clientId = randomUUID();
        const now = this.now();
        const clientName = typeof c.client_name === 'string' ? c.client_name : null;
        await upsertClient({ clientId, kind: 'DCR', redirectUris: uris, clientName }, now);
        logDot('dcr_registrado', { client_id: clientId, client_name: clientName, redirect_uris: uris });
        return this.toClientInfo(clientId, uris, clientName, Math.floor(now.getTime() / 1000));
    }

    // ------------------------------------------------------------- Lectura

    async getClient(clientId: string): Promise<OAuthClientInformationFull | undefined> {
        if (typeof clientId !== 'string' || clientId.length === 0) return undefined;
        if (/^https?:\/\//i.test(clientId)) return this.getCimdClient(clientId);
        return this.getDcrClient(clientId);
    }

    private async getDcrClient(clientId: string): Promise<OAuthClientInformationFull | undefined> {
        const row = clientId.length <= CLIENT_ID_MAX ? await findClient(clientId) : null;
        if (!row || row.kind !== 'DCR' || row.clientId !== clientId) {
            logDot('cliente_rechazado', { causa: 'desconocido', client_id: clientId });
            await this.reject('CLIENTE', clientId);
            return undefined;
        }
        const uris = storedUris(row).filter(uri => this.allowedRedirect(uri));
        if (uris.length === 0) {
            logDot('cliente_rechazado', { causa: 'sin_redirect_uri_permitida', client_id: clientId });
            await this.reject('CLIENTE', clientId);
            return undefined;
        }
        return this.toClientInfo(clientId, uris, row.clientName, Math.floor(row.createdAt.getTime() / 1000));
    }

    private async getCimdClient(clientId: string): Promise<OAuthClientInformationFull | undefined> {
        const url = parseCimdUrl(clientId);
        if (!url) {
            logDot('cimd_rechazado', { causa: 'url_invalida', client_id: clientId });
            await this.reject('CLIENTE', clientId);
            return undefined;
        }
        // El host se revisa antes de la caché y de la red: un host que sale de
        // la lista deja de servirse de inmediato.
        if (!this.cfg.cimdHostAllowlist.includes(url.hostname)) {
            logDot('cimd_rechazado', { causa: 'host_no_permitido', host: url.hostname });
            await this.reject('CIMD_HOST', url.hostname);
            return undefined;
        }

        const now = this.now();
        const existing = await findClient(clientId);
        if (existing && (existing.kind !== 'CIMD' || existing.clientId !== clientId)) {
            logDot('cimd_rechazado', { causa: 'id_en_conflicto', client_id: clientId });
            await this.reject('CLIENTE', clientId);
            return undefined;
        }
        const cached = existing;
        const fresh = cached?.metadataFetchedAt
            && now.getTime() - cached.metadataFetchedAt.getTime() < CIMD_CACHE_MS;

        let row: OAuthClient | null = cached;
        if (!fresh) {
            const outcome = await this.refreshCimd(clientId, cached, now);
            if (outcome === 'invalid') {
                await this.reject('CLIENTE', clientId);
                return undefined;
            }
            row = outcome;
        }
        if (!row) {
            await this.reject('CLIENTE', clientId);
            return undefined;
        }

        const all = storedUris(row);
        const uris = all.filter(uri => this.allowedRedirect(uri));
        if (uris.length === 0) {
            logDot('cimd_rechazado', { causa: 'sin_redirect_uri_permitida', client_id: clientId });
            for (const uri of all.slice(0, MAX_REJECTIONS_PER_REQUEST)) await this.reject('REDIRECT_URI', uri);
            return undefined;
        }
        const issuedAt = Math.floor(row.createdAt.getTime() / 1000);
        return this.toClientInfo(clientId, uris, row.clientName, issuedAt);
    }

    /** Agrupa las descargas simultáneas de la misma URL en una sola. */
    private refreshCimd(clientId: string, cached: OAuthClient | null, now: Date): Promise<OAuthClient | null | 'invalid'> {
        const pending = this.inflight.get(clientId);
        if (pending) return pending;
        const work = this.fetchAndStoreCimd(clientId, cached, now).finally(() => this.inflight.delete(clientId));
        this.inflight.set(clientId, work);
        return work;
    }

    /**
     * Descarga y valida el documento. Devuelve la fila guardada, la copia vieja
     * (o `null`) si la descarga falló, o `'invalid'` si el documento llegó pero
     * no es válido (en ese caso no se usa la copia vieja).
     */
    private async fetchAndStoreCimd(clientId: string, cached: OAuthClient | null, now: Date): Promise<OAuthClient | null | 'invalid'> {
        let text: string;
        try {
            text = await this.fetchDoc(clientId);
        } catch (error) {
            const codigoError = error instanceof Error ? error.message.slice(0, 64) : 'desconocido';
            logDot(cached ? 'cimd_copia_vieja' : 'cimd_error', { client_id: clientId, error: codigoError });
            return cached;
        }

        const parsed = parseCimdDocument(text, clientId);
        if ('error' in parsed) {
            logDot('cimd_rechazado', { causa: parsed.error, client_id: clientId });
            return 'invalid';
        }
        return upsertClient(
            { clientId, kind: 'CIMD', redirectUris: parsed.redirectUris, clientName: parsed.clientName, metadataFetchedAt: now },
            now,
        );
    }

    // ----------------------------------------------------------- Auxiliares

    private allowedRedirect(uri: string): boolean {
        return this.cfg.redirectUriAllowlist.includes(uri);
    }

    /** Registra el rechazo; si la BD falla, el resultado no cambia. */
    private async reject(kind: DotRejectionKind, value: string): Promise<void> {
        try {
            await recordRejection(kind, value, this.now());
        } catch (error) {
            console.error(JSON.stringify({
                scope: 'dot',
                event: 'rechazo_no_guardado',
                kind,
                error: error instanceof Error ? error.message.slice(0, 120) : 'desconocido',
            }));
        }
    }

    private toClientInfo(
        clientId: string,
        redirectUris: string[],
        clientName: string | null,
        issuedAt: number,
    ): OAuthClientInformationFull {
        return {
            client_id: clientId,
            client_id_issued_at: issuedAt,
            redirect_uris: redirectUris,
            token_endpoint_auth_method: 'none',
            grant_types: [...GRANT_TYPES],
            response_types: [...RESPONSE_TYPES],
            ...(clientName ? { client_name: clientName } : {}),
        };
    }
}

/** `https://`, sin puerto o con 443, sin credenciales ni fragmento, con ruta, ≤191 caracteres. */
function parseCimdUrl(clientId: string): URL | null {
    if (clientId.length > CLIENT_ID_MAX || clientId.includes('#')) return null;
    let url: URL;
    try {
        url = new URL(clientId);
    } catch {
        return null;
    }
    if (url.protocol !== 'https:') return null;
    if (url.port !== '' && url.port !== '443') return null;
    if (url.username || url.password) return null;
    if (url.pathname === '/' || url.pathname === '') return null;
    return url;
}

function parseCimdDocument(
    text: string,
    clientId: string,
): { redirectUris: string[]; clientName: string | null } | { error: string } {
    let doc: unknown;
    try {
        doc = JSON.parse(text);
    } catch {
        return { error: 'json_invalido' };
    }
    if (!doc || typeof doc !== 'object' || Array.isArray(doc)) return { error: 'no_es_objeto' };
    const d = doc as Record<string, unknown>;
    if (d.client_id !== clientId) return { error: 'client_id_distinto' };
    if (!Array.isArray(d.redirect_uris) || d.redirect_uris.length === 0) return { error: 'sin_redirect_uris' };
    if (d.redirect_uris.length > MAX_DOC_REDIRECT_URIS) return { error: 'demasiadas_redirect_uris' };
    if (!d.redirect_uris.every(u => typeof u === 'string' && u.length > 0 && u.length <= REDIRECT_URI_MAX)) {
        return { error: 'redirect_uris_invalidas' };
    }
    const clientName = typeof d.client_name === 'string' ? d.client_name : null;
    return { redirectUris: [...new Set(d.redirect_uris as string[])], clientName };
}

/** `redirectUris` es JSON: solo se aceptan cadenas. */
function storedUris(row: OAuthClient): string[] {
    const value = row.redirectUris as unknown;
    return Array.isArray(value) ? value.filter((u): u is string => typeof u === 'string') : [];
}
