import type { OAuthClientInformationFull, OAuthTokens } from '@modelcontextprotocol/sdk/shared/auth.js';
import type { AuthInfo } from '@modelcontextprotocol/sdk/server/auth/types.js';
import { InvalidGrantError, InvalidScopeError, InvalidTokenError } from '@modelcontextprotocol/sdk/server/auth/errors.js';
import type { DotRevocationReason, OAuthAuthorizationCode } from '@prisma/client';
import { AuditLogService } from '../services/audit-log.service';
import type { AuthContext, AuthContextResult } from '../services/auth-context.service';
import type { DotConfig } from './config';
import {
    ACCESS_TTL_S, DECIDE_FAMILY_MAX_MS, DECIDE_REFRESH_GRACE_MS, DECIDE_SCOPE, GRANTABLE_SCOPES, REFRESH_TTL_S,
} from './constants';
import { decryptSecret, encryptSecret, newOpaqueToken, sha256Hex } from './crypto';
import { assertDotEligible } from './eligibility';
import { logDot } from './log';
import {
    exchangeCodeAtomically,
    findCode,
    findGrant,
    findToken,
    revokeGrant,
    rotateRefresh,
    touchGrant,
    type NewToken,
    type TokenWithGrant,
} from './repo';

/**
 * Emisión y uso de tokens del conector dot: canje del código (PKCE lo valida el
 * SDK con `challengeForAuthorizationCode`), refresh rotativo con gracia,
 * verificación por petición y revocación. Los tokens se guardan solo como
 * SHA-256; el par sucesor de la gracia, cifrado. Nunca se registran tokens,
 * códigos ni verifiers.
 */

export interface TokenDeps {
    cfg: DotConfig;
    now: () => Date;
    buildAuthContext: (userId: number) => Promise<AuthContextResult>;
}

export interface DotAuthExtra {
    ctx: AuthContext;
    familyId: string;
    clientId: string;
    /** Scopes del token (informativos; un refresh con `scope=dot:read` los reduce). */
    scopes: string[];
    /** Autoridad de la familia (`OAuthGrant.scopes`, fijada al consentir y nunca reescrita). */
    familyScopes: string[];
}

/** ¿La familia tiene la autoridad de proponer decisiones de RH? Depende de la familia, no del `scope` del token. */
export function familyCanDecide(extra: DotAuthExtra): boolean {
    return extra.familyScopes.includes(DECIDE_SCOPE);
}

/** Gracia de reúso del refresh: con decisión, a lo sumo 10 s; sin ella, la configurada. */
export function refreshGraceFor(familyScopes: string[], cfg: DotConfig): number {
    return familyScopes.includes(DECIDE_SCOPE) ? Math.min(cfg.refreshGraceMs, DECIDE_REFRESH_GRACE_MS) : cfg.refreshGraceMs;
}

const TOUCH_INTERVAL_MS = 60_000;
const INVALID_CODE = 'Código inválido o vencido';
const INVALID_REFRESH = 'refresh_token inválido o vencido';

interface GracePair {
    access: string;
    refresh: string;
    scopes: string[];
}

type FamilyRef = { familyId: string; companyId: number; userId: number };

// ------------------------------------------------------------- Auxiliares

function asScopes(value: unknown): string[] {
    return Array.isArray(value) ? value.filter((s): s is string => typeof s === 'string') : [];
}

/** Solo los otorgables, sin duplicados y en orden estable. */
function grantable(scopes: string[]): string[] {
    return GRANTABLE_SCOPES.filter(s => scopes.includes(s));
}

function errorText(error: unknown): string {
    return error instanceof Error ? error.message.slice(0, 120) : 'desconocido';
}

/** El refresh vence en `min(REFRESH_TTL, familyExpiresAt)`: nunca sobrevive a la familia. */
function tokensFor(scopes: string[], resource: string, now: Date, familyExpiresAt: Date | null) {
    const access = newOpaqueToken();
    const refresh = newOpaqueToken();
    const refreshExpires = Math.min(now.getTime() + REFRESH_TTL_S * 1000, familyExpiresAt?.getTime() ?? Number.POSITIVE_INFINITY);
    const rows: NewToken[] = [
        { tokenHash: sha256Hex(access), type: 'ACCESS', scopes, resource, expiresAt: new Date(now.getTime() + ACCESS_TTL_S * 1000) },
        { tokenHash: sha256Hex(refresh), type: 'REFRESH', scopes, resource, expiresAt: new Date(refreshExpires) },
    ];
    return { access, refresh, rows };
}

function response(access: string, refresh: string, scopes: string[], expiresIn = ACCESS_TTL_S): OAuthTokens {
    return { access_token: access, token_type: 'Bearer', expires_in: expiresIn, refresh_token: refresh, scope: scopes.join(' ') };
}

/**
 * Revoca la familia y, solo si esta llamada la revocó, escribe `DOT_REVOKED`.
 * Si la familia no existe (p. ej. código sin canjear tras una revocación de
 * empresa), no hace nada.
 */
async function revokeFamily(ref: FamilyRef, reason: DotRevocationReason, now: Date, causa: string): Promise<void> {
    const revoked = await revokeGrant(ref.familyId, reason, now);
    logDot('familia_revocada', { familyId: ref.familyId, motivo: reason, causa, efectiva: revoked });
    if (!revoked) return;
    const grant = await findGrant(ref.familyId);
    if (!grant) return;
    await AuditLogService.log({
        companyId: grant.companyId,
        userId: grant.userId,
        entityType: 'OAuthGrant',
        entityId: grant.id,
        action: 'DOT_REVOKED',
        details: {
            via: 'dot', motivo: reason, causa, familyId: grant.familyId,
            ...(reason === 'VENCIDA' ? { detalle: 'VENCIDA_30_DIAS' } : {}),
        },
    });
}

/** ¿La familia de decisión ya llegó a su vencimiento (`familyExpiresAt <= now`)? */
function familyExpired(grant: { familyExpiresAt: Date | null }, now: Date): boolean {
    return grant.familyExpiresAt !== null && grant.familyExpiresAt.getTime() <= now.getTime();
}

/** Auditoría de las familias que `exchangeCodeAtomically` revocó por vencimiento; nunca lanza. */
async function auditExpired(familyIds: string[], companyId: number): Promise<void> {
    for (const familyId of familyIds) {
        try {
            const grant = await findGrant(familyId);
            if (!grant || grant.companyId !== companyId) continue;
            logDot('familia_revocada', { familyId, motivo: 'VENCIDA', causa: 'vencida_al_canjear', efectiva: true });
            await AuditLogService.log({
                companyId: grant.companyId,
                userId: grant.userId,
                entityType: 'OAuthGrant',
                entityId: grant.id,
                action: 'DOT_REVOKED',
                details: { via: 'dot', motivo: 'VENCIDA', causa: 'vencida_al_canjear', familyId, detalle: 'VENCIDA_30_DIAS' },
            });
        } catch (error) {
            logDot('auditoria_no_guardada', { accion: 'DOT_REVOKED', familyId, error: errorText(error) });
        }
    }
}

function rejectGrant(grantType: string, causa: string, clientId: string, message: string): InvalidGrantError {
    logDot('token_rechazado', { grant_type: grantType, causa, client_id: clientId });
    return new InvalidGrantError(message);
}

/** Contexto vigente y elegible del dueño de la familia, o el motivo para revocarla. */
async function revalidate(
    deps: TokenDeps,
    family: { userId: number; companyId: number; authStamp?: string },
): Promise<{ ok: true; ctx: AuthContext } | { ok: false; causa: string }> {
    const eligibility = assertDotEligible(await deps.buildAuthContext(family.userId));
    if (!eligibility.ok) return { ok: false, causa: `no_elegible:${eligibility.motivo}` };
    if (eligibility.ctx.companyId !== family.companyId) return { ok: false, causa: 'cambio_empresa' };
    if (family.authStamp !== undefined && eligibility.ctx.authStamp !== family.authStamp) {
        return { ok: false, causa: 'cambio_auth_stamp' };
    }
    return { ok: true, ctx: eligibility.ctx };
}

// ----------------------------------------------------------------- Código

/** Código vigente, sin usar y del cliente. Un código ya usado revoca su familia (REUSO). */
async function loadCode(deps: TokenDeps, client: OAuthClientInformationFull, code: string): Promise<OAuthAuthorizationCode> {
    const now = deps.now();
    const row = typeof code === 'string' && code.length > 0 ? await findCode(sha256Hex(code)) : null;
    if (!row || row.clientId !== client.client_id) {
        throw rejectGrant('authorization_code', 'codigo_invalido', client.client_id, INVALID_CODE);
    }
    if (row.usedAt) {
        await revokeFamily(row, 'REUSO', now, 'codigo_reusado');
        throw rejectGrant('authorization_code', 'codigo_reusado', client.client_id, INVALID_CODE);
    }
    if (row.expiresAt.getTime() <= now.getTime()) {
        throw rejectGrant('authorization_code', 'codigo_vencido', client.client_id, INVALID_CODE);
    }
    return row;
}

export async function challengeForAuthorizationCode(
    deps: TokenDeps,
    client: OAuthClientInformationFull,
    code: string,
): Promise<string> {
    return (await loadCode(deps, client, code)).codeChallenge;
}

/**
 * Canje del código (PKCE ya verificado por el SDK). Todas las comprobaciones
 * van antes de `exchangeCodeAtomically`; su `build` solo devuelve datos ya
 * preparados porque corre con la fila `Company` bloqueada.
 */
export async function exchangeAuthorizationCode(
    deps: TokenDeps,
    client: OAuthClientInformationFull,
    code: string,
    redirectUri?: string,
    resource?: URL,
): Promise<OAuthTokens> {
    const grantType = 'authorization_code';
    const clientId = client.client_id;
    const row = await loadCode(deps, client, code);
    const now = deps.now();

    if (redirectUri === undefined || redirectUri !== row.redirectUri) {
        throw rejectGrant(grantType, 'redirect_uri_distinta', clientId, 'redirect_uri no coincide');
    }
    if (resource !== undefined && resource.href !== row.resource) {
        throw rejectGrant(grantType, 'resource_distinto', clientId, 'resource no coincide');
    }
    if (row.resource !== deps.cfg.resourceUrl) {
        throw rejectGrant(grantType, 'resource_ajeno', clientId, 'resource no coincide');
    }
    const scopes = grantable(asScopes(row.scopes));
    if (scopes.length === 0) throw rejectGrant(grantType, 'sin_scopes', clientId, INVALID_CODE);

    const valid = await revalidate(deps, { userId: row.userId, companyId: row.companyId });
    if (!valid.ok) throw rejectGrant(grantType, valid.causa, clientId, 'El usuario ya no puede conectar dot');

    // Con decisión la familia vence a los 30 días; sin ella no vence.
    const familyExpiresAt = scopes.includes(DECIDE_SCOPE) ? new Date(now.getTime() + DECIDE_FAMILY_MAX_MS) : null;
    const issued = tokensFor(scopes, row.resource, now, familyExpiresAt);
    const authStamp = valid.ctx.authStamp;
    const result = await exchangeCodeAtomically(sha256Hex(code), now, locked => {
        // Corre con la empresa bloqueada: síncrono y sin E/S.
        if (locked.clientId !== clientId || locked.familyId !== row.familyId) throw new Error('código inconsistente');
        return {
            grant: { scopes, resource: row.resource, authStamp, familyExpiresAt },
            tokens: issued.rows,
            revokeOthers: locked.replaceExisting,
        };
    });

    switch (result.status) {
        case 'ok':
            break;
        case 'reuse':
            await revokeFamily({ familyId: result.familyId, companyId: row.companyId, userId: row.userId }, 'REUSO', now, 'codigo_reusado');
            throw rejectGrant(grantType, 'codigo_reusado', clientId, INVALID_CODE);
        case 'conflict':
            await auditExpired(result.expiredFamilyIds, row.companyId);
            throw rejectGrant(grantType, 'otra_conexion_activa', clientId, 'La empresa ya tiene otra conexión activa');
        default:
            throw rejectGrant(grantType, 'codigo_invalido', clientId, INVALID_CODE);
    }

    await auditExpired(result.expiredFamilyIds, row.companyId);

    // La familia ya está confirmada: si la auditoría falla, se registra en el log
    // y la respuesta de tokens no cambia (un 500 aquí dejaría una familia sin tokens entregados).
    try {
        const grant = await findGrant(row.familyId);
        if (grant) {
            await AuditLogService.log({
                companyId: grant.companyId,
                userId: grant.userId,
                entityType: 'OAuthGrant',
                entityId: grant.id,
                action: 'DOT_CONNECTED',
                details: { via: 'dot', clientId, familyId: grant.familyId, reemplazadas: result.revokedFamilyIds },
            });
        }
    } catch (error) {
        logDot('auditoria_no_guardada', { accion: 'DOT_CONNECTED', familyId: row.familyId, error: errorText(error) });
    }
    logDot('token_ok', {
        grant_type: grantType,
        client_id: clientId,
        familyId: row.familyId,
        scopes,
        reemplazadas: result.revokedFamilyIds.length,
    });
    return response(issued.access, issued.refresh, scopes);
}

// ---------------------------------------------------------------- Refresh

/**
 * Ventana de gracia, por tiempo. Simétrica: `usedAt` lo escribe solo el
 * servidor, y una petición que tomó `now` antes que la que rotó ve un delta
 * negativo (orden o desfase de reloj).
 */
function withinGrace(deps: TokenDeps, usedAt: Date | null, now: Date, familyScopes: string[]): boolean {
    const graceMs = refreshGraceFor(familyScopes, deps.cfg);
    return usedAt !== null && graceMs > 0 && Math.abs(now.getTime() - usedAt.getTime()) <= graceMs;
}

/**
 * Refresh ya usado: dentro de la gracia (por tiempo, nunca por `graceEnc`)
 * devuelve el mismo par sucesor; fuera de ella, o sin par legible, revoca la
 * familia (REUSO).
 */
async function replayOrRevoke(deps: TokenDeps, row: TokenWithGrant, clientId: string, now: Date): Promise<OAuthTokens> {
    const grantType = 'refresh_token';
    const usedAt = row.usedAt?.getTime();
    const deltaMs = usedAt === undefined ? Number.POSITIVE_INFINITY : now.getTime() - usedAt;
    const inGrace = withinGrace(deps, row.usedAt, now, asScopes(row.grant.scopes));
    if (inGrace && row.clientId === clientId && !row.grant.revokedAt && row.graceEnc) {
        let pair: GracePair | null = null;
        try {
            const parsed = JSON.parse(decryptSecret(row.graceEnc, deps.cfg)) as Partial<GracePair>;
            if (typeof parsed.access === 'string' && typeof parsed.refresh === 'string' && Array.isArray(parsed.scopes)) {
                pair = { access: parsed.access, refresh: parsed.refresh, scopes: asScopes(parsed.scopes) };
            }
        } catch (error) {
            logDot('gracia_ilegible', { familyId: row.familyId, error: errorText(error) });
        }
        if (pair) {
            logDot('dot_refresh_gracia', { client_id: clientId, familyId: row.familyId, deltaMs });
            const expiresIn = Math.min(ACCESS_TTL_S, Math.max(0, ACCESS_TTL_S - Math.floor(deltaMs / 1000)));
            return response(pair.access, pair.refresh, pair.scopes, expiresIn);
        }
    }
    if (row.grant.revokedAt) throw rejectGrant(grantType, 'familia_revocada', clientId, INVALID_REFRESH);
    await revokeFamily(row, 'REUSO', now, 'refresh_reusado');
    logDot('refresh_reusado', { client_id: clientId, familyId: row.familyId, deltaMs: Number.isFinite(deltaMs) ? deltaMs : null });
    throw rejectGrant(grantType, 'refresh_reusado', clientId, INVALID_REFRESH);
}

export async function exchangeRefreshToken(
    deps: TokenDeps,
    client: OAuthClientInformationFull,
    refreshToken: string,
    scopes?: string[],
    resource?: URL,
): Promise<OAuthTokens> {
    const grantType = 'refresh_token';
    const clientId = client.client_id;
    const now = deps.now();
    const hash = typeof refreshToken === 'string' && refreshToken.length > 0 ? sha256Hex(refreshToken) : null;
    const row = hash ? await findToken(hash) : null;
    if (!hash || !row || row.type !== 'REFRESH') {
        throw rejectGrant(grantType, 'refresh_invalido', clientId, INVALID_REFRESH);
    }
    if (row.clientId !== clientId) {
        await revokeFamily(row, 'REUSO', now, 'refresh_otro_cliente');
        throw rejectGrant(grantType, 'refresh_otro_cliente', clientId, INVALID_REFRESH);
    }
    if (row.grant.revokedAt) throw rejectGrant(grantType, 'familia_revocada', clientId, INVALID_REFRESH);
    if (familyExpired(row.grant, now)) {
        await revokeFamily(row, 'VENCIDA', now, 'VENCIDA_30_DIAS');
        throw rejectGrant(grantType, 'familia_vencida', clientId, INVALID_REFRESH);
    }
    // Reúso fuera de la gracia: revoca (REUSO) antes de mirar resource o scopes.
    if (row.usedAt && !withinGrace(deps, row.usedAt, now, asScopes(row.grant.scopes))) return replayOrRevoke(deps, row, clientId, now);
    if (!row.usedAt && row.expiresAt.getTime() <= now.getTime()) {
        throw rejectGrant(grantType, 'refresh_vencido', clientId, INVALID_REFRESH);
    }
    if (resource !== undefined && resource.href !== row.resource) {
        throw rejectGrant(grantType, 'resource_distinto', clientId, 'resource no coincide');
    }
    if (row.resource !== deps.cfg.resourceUrl) {
        throw rejectGrant(grantType, 'resource_ajeno', clientId, 'resource no coincide');
    }
    const allowed = asScopes(row.scopes);
    const requested = [...new Set((scopes ?? []).filter(Boolean))];
    if (requested.some(s => !allowed.includes(s))) {
        logDot('token_rechazado', { grant_type: grantType, causa: 'scope_no_permitido', client_id: clientId });
        throw new InvalidScopeError('scope no permitido');
    }
    // Desviación consciente de RFC 6749 §6 (decisión 5): un refresh con `scope=dot:read`
    // reduce solo el token; `grant.scopes` (la autoridad de la familia) no se toca, y las
    // tools de decisión dependen de `familyScopes`, no del `scope` del token. El `scope`
    // del canje (§3.3) sí puede ser más amplio que el pedido: lo concedido.
    const granted = grantable(requested.length > 0 ? requested : allowed);
    if (granted.length === 0) throw rejectGrant(grantType, 'sin_scopes', clientId, INVALID_REFRESH);

    const valid = await revalidate(deps, row.grant);
    if (!valid.ok) {
        await revokeFamily(row, 'SEGURIDAD', now, valid.causa);
        throw rejectGrant(grantType, valid.causa, clientId, INVALID_REFRESH);
    }

    if (row.usedAt) return replayOrRevoke(deps, row, clientId, now);

    const issued = tokensFor(granted, row.resource, now, row.grant.familyExpiresAt);
    const graceEnc = encryptSecret(
        JSON.stringify({ access: issued.access, refresh: issued.refresh, scopes: granted } satisfies GracePair),
        deps.cfg,
    );
    const outcome = await rotateRefresh(hash, now, { tokens: issued.rows, graceEnc });
    if (outcome === 'rotated') {
        logDot('token_ok', { grant_type: grantType, client_id: clientId, familyId: row.familyId, scopes: granted });
        return response(issued.access, issued.refresh, granted);
    }
    if (outcome === 'revoked') {
        // Revocada entre la lectura y el candado: ya no hay nada que revocar.
        throw rejectGrant(grantType, 'familia_revocada', clientId, INVALID_REFRESH);
    }
    if (outcome === 'already_used') {
        // La fila leída antes no trae `usedAt` ni `graceEnc`: se relee.
        const fresh = await findToken(hash);
        if (fresh?.usedAt) return replayOrRevoke(deps, fresh, clientId, now);
    }
    throw rejectGrant(grantType, 'refresh_invalido', clientId, INVALID_REFRESH);
}

// ------------------------------------------------------------ Verificación

export async function verifyAccessToken(deps: TokenDeps, token: string): Promise<AuthInfo> {
    const now = deps.now();
    const row = typeof token === 'string' && token.length > 0 ? await findToken(sha256Hex(token)) : null;
    if (
        !row
        || row.type !== 'ACCESS'
        || row.expiresAt.getTime() <= now.getTime()
        || row.grant.revokedAt
        || row.resource !== deps.cfg.resourceUrl
    ) {
        throw new InvalidTokenError('Token inválido o vencido');
    }
    if (familyExpired(row.grant, now)) {
        await revokeFamily(row, 'VENCIDA', now, 'VENCIDA_30_DIAS');
        throw new InvalidTokenError('Token inválido o vencido');
    }
    const valid = await revalidate(deps, row.grant);
    if (!valid.ok) {
        await revokeFamily(row, 'SEGURIDAD', now, valid.causa);
        throw new InvalidTokenError('Token revocado');
    }
    await touchGrant(row.familyId, now, TOUCH_INTERVAL_MS);
    const scopes = asScopes(row.scopes);
    const familyScopes = grantable(asScopes(row.grant.scopes));
    const extra: DotAuthExtra = { ctx: valid.ctx, familyId: row.familyId, clientId: row.clientId, scopes, familyScopes };
    return {
        token,
        clientId: row.clientId,
        scopes,
        expiresAt: Math.floor(row.expiresAt.getTime() / 1000),
        resource: new URL(row.resource),
        extra: extra as unknown as Record<string, unknown>,
    };
}

// -------------------------------------------------------------- Revocación

/** RFC 7009: siempre éxito; solo revoca (MANUAL) si el token es del mismo cliente. */
export async function revokeToken(deps: TokenDeps, client: OAuthClientInformationFull, token: string): Promise<void> {
    const row = typeof token === 'string' && token.length > 0 ? await findToken(sha256Hex(token)) : null;
    if (!row) return;
    if (row.clientId !== client.client_id) {
        logDot('revocacion_ignorada', { causa: 'otro_cliente', client_id: client.client_id });
        return;
    }
    await revokeFamily(row, 'MANUAL', deps.now(), 'revocacion_cliente');
}
