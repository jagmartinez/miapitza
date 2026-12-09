import crypto, { randomUUID } from 'node:crypto';
import bcrypt from 'bcryptjs';
import type { Request, Response } from 'express';
import type { AuthorizationParams } from '@modelcontextprotocol/sdk/server/auth/provider.js';
import type { OAuthClientInformationFull } from '@modelcontextprotocol/sdk/shared/auth.js';
import type { DotRejectionKind } from '@prisma/client';
import prisma from '../utils/prisma';
import { ROLES } from '../constants/roles';
import { hasPermission } from '../middlewares/auth';
import { DUMMY_PASSWORD_HASH } from '../services/auth.service';
import type { AuthContextResult } from '../services/auth-context.service';
import type { LoginAttemptService } from '../services/login-attempt.service';
import type { DotConfig } from './config';
import { DECIDE_SCOPE, MAX_CONSENT_ATTEMPTS, READ_SCOPE } from './constants';
import { newOpaqueToken, sha256Hex } from './crypto';
import { assertDotEligible } from './eligibility';
import { esc, sendConsentForm, sendMessagePage, type DecidirView } from './pages';
import { logDot } from './log';
import {
    bumpAuthRequestAttempts,
    consumeAuthRequest,
    consumePreAuth,
    createAuthRequest,
    createCode,
    findActiveGrantOfCompany,
    findAuthRequest,
    recordRejection,
} from './repo';

/**
 * Autorización del conector dot: página de consentimiento (`GET /authorize`,
 * vía el SDK) y su envío (`POST /authorize/consent`). El POST replica el orden
 * de `AuthService.login`, exige una pre-autorización creada desde la web antes
 * de la solicitud y emite un código de un solo uso de 60 s.
 */

export interface ConsentDeps {
    cfg: DotConfig;
    now: () => Date;
    buildAuthContext: (userId: number) => Promise<AuthContextResult>;
    loginAttempts: Pick<LoginAttemptService, 'assertAllowed' | 'recordFailure' | 'recordSuccess'>;
    twoFactor: {
        validateCode(userId: number, code: string): Promise<boolean>;
        validateRecoveryCode(userId: number, code: string): Promise<boolean>;
    };
}

const GENERIC = 'Usuario o contraseña incorrectos';
const INVALID_REQUEST = 'La solicitud venció o no es válida. Vuelve a empezar desde ChatGPT.';
/** PKCE S256: base64url de un SHA-256, 43 caracteres. */
const CHALLENGE_RE = /^[A-Za-z0-9_-]{43}$/;
const STATE_MAX = 2048;
const CLIENT_ID_MAX = 191;
const LOCK_RE = /temporarily locked/i;
const MSG_SIN_PERMISO = 'Tu usuario no puede aprobar solicitudes de RH; desmarca «Proponer decisiones»';
const MSG_SIN_2FA = 'Activa la verificación en dos pasos para proponer decisiones';
// TODO(Task 4): importar HR_DECIDE_PERMISSION de constants/hr-decide-rules.ts
const HR_DECIDE_PERMISSION = 'hr.workforce.approve';

// ------------------------------------------------------------------ Puras

/**
 * Siempre `['dot:read']`: lo que el cliente pide en `scope` solo se registra en
 * el log. La autoridad de decisión no se pide, la otorga la casilla del
 * consentimiento (`applyConsentScopes`).
 */
export function normalizeScopes(_requested: string[] | undefined): string[] {
    return [READ_SCOPE];
}

/** Scopes de la familia: `dot:read` y, solo si el dueño marcó la casilla, `dot:hr.decide`. */
export function applyConsentScopes(decidir: boolean): string[] {
    return [...normalizeScopes(undefined), ...(decidir ? [DECIDE_SCOPE] : [])];
}

/** Nombre fijo según el host de regreso; nunca el `client_name` del cliente. */
export function displayNameFor(redirectUri: string): string {
    let url: URL;
    try {
        url = new URL(redirectUri);
    } catch {
        return 'Aplicación externa';
    }
    const name = url.hostname;
    const isChatGpt = name === 'chatgpt.com' || name.endsWith('.chatgpt.com') || name.endsWith('.openai.com');
    return isChatGpt ? `ChatGPT (${url.host})` : `Aplicación externa (${url.host})`;
}

export function consentCsp(cfg: DotConfig): string {
    const origins: string[] = [];
    for (const uri of cfg.redirectUriAllowlist) {
        try {
            const origin = new URL(uri).origin;
            if (origin !== 'null' && !origins.includes(origin)) origins.push(origin);
        } catch {
            // La configuración ya valida las URLs; una inválida no entra a la CSP.
        }
    }
    const formAction = ["'self'", ...origins].join(' ');
    return `default-src 'none'; style-src 'unsafe-inline'; form-action ${formAction}; frame-ancestors 'none'; base-uri 'none'`;
}

/** Agrega `code` y `state` con `URLSearchParams`, conservando la query previa. */
export function buildRedirect(redirectUri: string, code: string, state?: string): string {
    const url = new URL(redirectUri);
    url.searchParams.set('code', code);
    if (state !== undefined) url.searchParams.set('state', state);
    return url.toString();
}

/** Respuesta de error de autorización (RFC 6749 §4.1.2.1): `error` y `state`, conservando la query previa. */
export function buildErrorRedirect(redirectUri: string, error: string, state?: string): string {
    const url = new URL(redirectUri);
    url.searchParams.set('error', error);
    if (state !== undefined) url.searchParams.set('state', state);
    return url.toString();
}

// ------------------------------------------------------------- Auxiliares

function errorText(error: unknown): string {
    return error instanceof Error ? error.message.slice(0, 120) : 'desconocido';
}

/** Registra el rechazo; si la BD falla, el resultado no cambia. */
async function reject(kind: DotRejectionKind, value: string, now: Date): Promise<void> {
    try {
        await recordRejection(kind, value, now);
    } catch (error) {
        logDot('rechazo_no_guardado', { kind, error: errorText(error) });
    }
}

function asScopes(value: unknown): string[] {
    return Array.isArray(value) ? value.filter((s): s is string => typeof s === 'string') : [];
}

function formatDate(date: Date, timeZone: string): string {
    const options: Intl.DateTimeFormatOptions = { day: 'numeric', month: 'long', year: 'numeric' };
    try {
        return new Intl.DateTimeFormat('es-MX', { ...options, timeZone }).format(date);
    } catch {
        return new Intl.DateTimeFormat('es-MX', { ...options, timeZone: 'UTC' }).format(date);
    }
}

// -------------------------------------------------------- GET /authorize

/**
 * `redirect_uri` fuera de la allowlist (o no registrada por el cliente):
 * log, `DotRejectedAttempt` y página 400. Nunca redirige ni lanza.
 */
export async function renderRedirectRejected(
    res: Response,
    cfg: DotConfig,
    redirectUri: string,
    now: Date,
    clientId?: string,
): Promise<void> {
    logDot('authorize_rechazado', { causa: 'redirect_uri_no_permitida', client_id: clientId, redirect_uri: redirectUri });
    await reject('REDIRECT_URI', redirectUri, now);
    sendMessagePage(res, 400, consentCsp(cfg), 'No se puede conectar', esc('La dirección de regreso no está permitida.'));
}

/**
 * Crea la solicitud de autorización y muestra el consentimiento. Nunca lanza:
 * el SDK convertiría la excepción en una redirección al cliente.
 */
export async function startAuthorization(
    client: OAuthClientInformationFull,
    params: AuthorizationParams,
    res: Response,
    deps: ConsentDeps,
): Promise<void> {
    const { cfg } = deps;
    const csp = consentCsp(cfg);
    const bad = (texto: string) => sendMessagePage(res, 400, csp, 'No se puede conectar', esc(texto));
    try {
        const now = deps.now();
        const redirectUri = params.redirectUri;
        // El SDK relaja el puerto en loopback: aquí la comparación es exacta.
        const registered = Array.isArray(client.redirect_uris) && client.redirect_uris.includes(redirectUri);
        if (!cfg.redirectUriAllowlist.includes(redirectUri) || !registered) {
            return await renderRedirectRejected(res, cfg, redirectUri, now, client.client_id);
        }
        const resource = params.resource ? params.resource.href : cfg.resourceUrl;
        if (resource !== cfg.resourceUrl) {
            logDot('authorize_rechazado', { causa: 'resource_ajeno', client_id: client.client_id, resource });
            return bad('El recurso pedido no corresponde a este servidor.');
        }
        if (typeof params.codeChallenge !== 'string' || !CHALLENGE_RE.test(params.codeChallenge)) {
            logDot('authorize_rechazado', { causa: 'code_challenge_invalido', client_id: client.client_id });
            return bad('La solicitud no es válida.');
        }
        if ((params.state !== undefined && params.state.length > STATE_MAX) || client.client_id.length > CLIENT_ID_MAX) {
            logDot('authorize_rechazado', { causa: 'parametro_demasiado_largo', client_id: client.client_id.slice(0, CLIENT_ID_MAX) });
            return bad('La solicitud no es válida.');
        }

        const reqId = newOpaqueToken();
        const csrf = newOpaqueToken();
        const scopes = normalizeScopes(params.scopes);
        await createAuthRequest({
            idHash: sha256Hex(reqId),
            clientId: client.client_id,
            redirectUri,
            scopes,
            codeChallenge: params.codeChallenge,
            resource,
            state: params.state ?? null,
            csrfHash: sha256Hex(csrf),
        }, now);
        // Lo pedido solo se registra aquí (con tope: es texto del cliente); nunca otorga nada.
        logDot('authorize_inicio', {
            client_id: client.client_id,
            redirect_uri: redirectUri,
            scopes_pedidos: (params.scopes ?? []).slice(0, 8).map(s => String(s).slice(0, 64)),
        });
        sendConsentForm(res, 200, csp, {
            displayName: displayNameFor(redirectUri), req: reqId, csrf, decidir: { checked: false, disabled: false },
        });
    } catch (error) {
        logDot('authorize_error', { error: errorText(error) });
        sendMessagePage(res, 500, csp, 'Error', esc('No se pudo iniciar la conexión. Intenta de nuevo más tarde.'));
    }
}

// ------------------------------------------------ POST /authorize/consent

interface ConsentBody {
    req: string;
    csrf: string;
    usuario: string;
    password: string;
    codigo: string;
    reemplazar: boolean;
    decidir: boolean;
}

const BODY_LIMITS: Record<string, number> = { req: 64, csrf: 64, usuario: 191, password: 200, codigo: 32, reemplazar: 1, decidir: 1 };
const REQUIRED_KEYS = ['req', 'csrf', 'usuario', 'password'];

function parseBody(body: unknown): ConsentBody | null {
    if (!body || typeof body !== 'object' || Array.isArray(body)) return null;
    const fields = body as Record<string, unknown>;
    for (const [key, value] of Object.entries(fields)) {
        if (!Object.prototype.hasOwnProperty.call(BODY_LIMITS, key)) return null;
        if (typeof value !== 'string' || value.length > BODY_LIMITS[key]) return null;
    }
    if (REQUIRED_KEYS.some(key => typeof fields[key] !== 'string')) return null;
    if (fields.reemplazar !== undefined && fields.reemplazar !== '1') return null;
    if (fields.decidir !== undefined && fields.decidir !== '1') return null;
    return {
        req: fields.req as string,
        csrf: fields.csrf as string,
        usuario: fields.usuario as string,
        password: fields.password as string,
        codigo: typeof fields.codigo === 'string' ? fields.codigo : '',
        reemplazar: fields.reemplazar === '1',
        decidir: fields.decidir === '1',
    };
}

function originAllowed(req: Request, cfg: DotConfig): boolean {
    const origin = req.get('origin');
    if (origin !== undefined) return origin === cfg.publicOrigin;
    const referer = req.get('referer');
    return typeof referer === 'string' && referer.startsWith(`${cfg.publicOrigin}/`);
}

function csrfMatches(csrf: string, storedHash: string): boolean {
    const given = Buffer.from(sha256Hex(csrf), 'hex');
    const wanted = Buffer.from(storedHash, 'hex');
    return given.length === 32 && wanted.length === 32 && crypto.timingSafeEqual(given, wanted);
}

class RequestGone extends Error {}

const USER_SELECT = {
    id: true,
    password: true,
    status: true,
    branchId: true,
    twoFactorEnabled: true,
    role: { select: { name: true } },
    userRoles: { select: { role: { select: { name: true } } } },
    company: { select: { active: true } },
    branch: { select: { status: true } },
    allowedBranches: { select: { branchId: true } },
} as const;

export async function handleConsentPost(req: Request, res: Response, deps: ConsentDeps): Promise<void> {
    const csp = consentCsp(deps.cfg);
    try {
        await consentPost(req, res, deps, csp);
    } catch (error) {
        logDot('consentimiento_error', { error: errorText(error) });
        sendMessagePage(res, 500, csp, 'Error', esc('No se pudo completar la conexión. Intenta de nuevo más tarde.'));
    }
}

async function consentPost(req: Request, res: Response, deps: ConsentDeps, csp: string): Promise<void> {
    const { cfg } = deps;
    const message = (status: number, title: string, html: string) => sendMessagePage(res, status, csp, title, html);

    // 1. Cuerpo: solo las claves del formulario, todas cadenas acotadas.
    const body = parseBody(req.body);
    if (!body) {
        logDot('consentimiento_rechazado', { causa: 'cuerpo_invalido' });
        return message(400, 'Solicitud no válida', esc('El formulario no es válido. Vuelve a empezar desde ChatGPT.'));
    }

    // 2. Origen.
    if (!originAllowed(req, cfg)) {
        logDot('consentimiento_rechazado', { causa: 'origen' });
        return message(403, 'Solicitud no permitida', esc('El formulario no se envió desde MiaPitza.'));
    }

    // 3. Solicitud vigente, sin usar y con el csrf correcto.
    const now = deps.now();
    const idHash = sha256Hex(body.req);
    const request = await findAuthRequest(idHash);
    if (!request || request.usedAt || request.expiresAt.getTime() <= now.getTime()) {
        return message(400, 'Solicitud vencida', esc(INVALID_REQUEST));
    }
    if (!csrfMatches(body.csrf, request.csrfHash)) {
        logDot('consentimiento_rechazado', { causa: 'csrf', client_id: request.clientId });
        return message(403, 'Solicitud no permitida', esc('El formulario no es válido. Vuelve a empezar desde ChatGPT.'));
    }
    if (request.attempts >= MAX_CONSENT_ATTEMPTS) {
        await consumeAuthRequest(idHash, now);
        logDot('consentimiento_rechazado', { causa: 'demasiados_intentos', client_id: request.clientId });
        return message(400, 'Demasiados intentos', esc('Demasiados intentos. Vuelve a empezar desde ChatGPT.'));
    }
    if (!cfg.redirectUriAllowlist.includes(request.redirectUri)) {
        await consumeAuthRequest(idHash, now);
        logDot('consentimiento_rechazado', { causa: 'redirect_uri_no_permitida', client_id: request.clientId, redirect_uri: request.redirectUri });
        await reject('REDIRECT_URI', request.redirectUri, now);
        return message(400, 'No se puede conectar', esc('La dirección de regreso ya no está permitida.'));
    }

    const displayName = displayNameFor(request.redirectUri);
    // Solo se fija tras verificar la contraseña: a partir de ahí cada página del
    // formulario mantiene la casilla de reemplazo mientras haya conexión activa.
    let replaceSince: string | undefined;
    // La casilla se conserva en cada página; solo se deshabilita cuando el usuario
    // ya se identificó (contraseña correcta) y no tiene 2FA: antes no se revela nada.
    const decidirView: DecidirView = { checked: body.decidir, disabled: false };
    const form = (status: number, extra: { error?: string; info?: string }) =>
        sendConsentForm(res, status, csp, {
            displayName, req: body.req, csrf: body.csrf, usuario: body.usuario, replaceSince, decidir: { ...decidirView }, ...extra,
        });
    const fail = async (texto: string) => {
        await bumpAuthRequestAttempts(idHash);
        form(401, { error: texto });
    };
    const ip = req.ip;

    // 4. Usuario inexistente: mismo costo que una contraseña real.
    const user = await prisma.user.findUnique({ where: { username: body.usuario }, select: USER_SELECT });
    if (!user) {
        await bcrypt.compare(body.password, DUMMY_PASSWORD_HASH);
        return fail(GENERIC);
    }

    // 5. Bloqueo compartido con /api/auth/login.
    try {
        await deps.loginAttempts.assertAllowed(user.id, ip);
    } catch (lockError) {
        await bcrypt.compare(body.password, DUMMY_PASSWORD_HASH);
        if (lockError instanceof Error && LOCK_RE.test(lockError.message)) {
            logDot('consentimiento_rechazado', { causa: 'bloqueo', user_id: user.id });
            return fail(GENERIC);
        }
        throw lockError;
    }

    // 6. Cuenta, empresa y sucursal (misma excepción SUPERADMIN que login).
    const roleNames = Array.from(new Set([user.role.name, ...user.userRoles.map(entry => entry.role.name)]))
        .filter(name => name !== ROLES.SUPERADMIN || user.role.name === ROLES.SUPERADMIN);
    const isSuperAdmin = roleNames.includes(ROLES.SUPERADMIN);
    const accountBlocked = user.status !== 'ACTIVE'
        || ((!user.company?.active || (user.branchId && user.branch?.status !== 'ACTIVE')) && !isSuperAdmin)
        || (!isSuperAdmin && user.branchId && user.allowedBranches.length > 0
            && !user.allowedBranches.some(entry => entry.branchId === user.branchId));
    if (accountBlocked) {
        // La contraseña real no se compara; el hash ficticio iguala el tiempo de respuesta.
        await bcrypt.compare(body.password, DUMMY_PASSWORD_HASH);
        await deps.loginAttempts.recordFailure(user.id, ip);
        return fail(GENERIC);
    }

    // 7. Contraseña.
    if (!(await bcrypt.compare(body.password, user.password))) {
        await deps.loginAttempts.recordFailure(user.id, ip);
        return fail(GENERIC);
    }

    // Identificado: ya se puede mostrar la casilla deshabilitada a quien no tiene 2FA.
    if (!user.twoFactorEnabled) {
        decidirView.disabled = true;
        decidirView.aviso = MSG_SIN_2FA;
    }

    // 8. Elegibilidad dot y conexión activa, ANTES del segundo factor: si hace
    // falta confirmar el reemplazo, el formulario vuelve sin gastar el código 2FA
    // (ni un código de recuperación) y sin contar un fallo. La negativa por
    // elegibilidad sí espera al segundo factor (paso 10).
    const eligibility = assertDotEligible(await deps.buildAuthContext(user.id));
    if (eligibility.ok) {
        // 8a. «Proponer decisiones»: permiso y 2FA, en este orden y antes de
        // consumir nada (ni el código 2FA, ni la solicitud, ni la pre-autorización).
        if (body.decidir) {
            if (!(await hasPermission(eligibility.ctx, HR_DECIDE_PERMISSION, [ROLES.SUPERADMIN]))) {
                logDot('consentimiento_rechazado', { causa: 'decidir_sin_permiso', user_id: user.id });
                return form(200, { error: MSG_SIN_PERMISO });
            }
            if (!user.twoFactorEnabled) {
                logDot('consentimiento_rechazado', { causa: 'decidir_sin_2fa', user_id: user.id });
                // El aviso ya sale bajo la casilla deshabilitada.
                return form(200, {});
            }
        }
        const active = await findActiveGrantOfCompany(eligibility.ctx.companyId, now);
        if (active) replaceSince = formatDate(active.createdAt, eligibility.ctx.timezone);
        if (active && !body.reemplazar) {
            return form(200, user.twoFactorEnabled ? { info: 'Escribe tu código de verificación' } : {});
        }
    }

    // 9. Segundo factor.
    if (user.twoFactorEnabled) {
        if (!body.codigo) {
            return form(200, { info: 'Escribe tu código de verificación' });
        }
        let valid = await deps.twoFactor.validateCode(user.id, body.codigo);
        if (!valid) valid = await deps.twoFactor.validateRecoveryCode(user.id, body.codigo);
        if (!valid) {
            await deps.loginAttempts.recordFailure(user.id, ip);
            return fail('Código inválido');
        }
    }

    // 10. Elegibilidad dot (calculada en el paso 8).
    if (!eligibility.ok) {
        await consumeAuthRequest(idHash, now);
        logDot('consentimiento_rechazado', { causa: 'no_elegible', motivo: eligibility.motivo, user_id: user.id });
        return message(403, 'No se puede conectar', esc(eligibility.mensaje));
    }
    const { ctx } = eligibility;

    // 11. Pre-autorización previa + consumo de la solicitud + código, en una transacción.
    let outcome: { kind: 'sin_preautorizacion' } | { kind: 'ok'; code: string };
    try {
        outcome = await prisma.$transaction(async tx => {
            const preAuthId = await consumePreAuth(user.id, now, request.createdAt, tx);
            if (preAuthId === null) {
                await consumeAuthRequest(idHash, now, null, tx);
                return { kind: 'sin_preautorizacion' as const };
            }
            if (!(await consumeAuthRequest(idHash, now, preAuthId, tx))) throw new RequestGone();
            const code = newOpaqueToken();
            await createCode({
                codeHash: sha256Hex(code),
                clientId: request.clientId,
                userId: user.id,
                companyId: ctx.companyId,
                familyId: randomUUID(),
                scopes: applyConsentScopes(body.decidir),
                codeChallenge: request.codeChallenge,
                redirectUri: request.redirectUri,
                resource: request.resource,
                replaceExisting: body.reemplazar,
            }, now, tx);
            return { kind: 'ok' as const, code };
        });
    } catch (error) {
        if (error instanceof RequestGone) return message(400, 'Solicitud vencida', esc(INVALID_REQUEST));
        throw error;
    }

    if (outcome.kind === 'sin_preautorizacion') {
        logDot('consentimiento_rechazado', { causa: 'sin_preautorizacion', user_id: user.id, client_id: request.clientId });
        const link = `${cfg.webAppUrl}/configuracion/asistente-ia`;
        return message(403, 'Conexión no iniciada desde MiaPitza',
            `${esc('Este enlace no se inició desde MiaPitza. Si no lo iniciaste tú, ciérralo. Para conectar: abre MiaPitza (')}`
            + `<a href="${esc(link)}">${esc(link)}</a>`
            + `${esc('), pulsa Conectar y vuelve a empezar desde ChatGPT.')}`);
    }

    // 12. Cierre.
    try {
        await deps.loginAttempts.recordSuccess(user.id, ip);
    } catch (lockError) {
        // Bloqueo establecido en paralelo: el código no se entrega y vence solo.
        if (lockError instanceof Error && LOCK_RE.test(lockError.message)) {
            return message(401, 'No se puede conectar', esc(`${GENERIC}. Vuelve a empezar desde ChatGPT.`));
        }
        throw lockError;
    }
    logDot('consentimiento_ok', {
        client_id: request.clientId,
        user_id: user.id,
        company_id: ctx.companyId,
        reemplaza: body.reemplazar,
        scopes_pedidos: asScopes(request.scopes),
        scopes_otorgados: applyConsentScopes(body.decidir),
    });
    res.redirect(302, buildRedirect(request.redirectUri, outcome.code, request.state ?? undefined));
}

// ------------------------------------------------- POST /authorize/cancel

const CANCEL_LIMITS: Record<string, number> = { req: 64, csrf: 64 };

/**
 * Botón Cancelar del consentimiento: mismas comprobaciones de cuerpo, origen,
 * solicitud y csrf que el envío; consume la solicitud (sin contar un intento
 * ni un fallo de login) y redirige al cliente con `error=access_denied` y su
 * `state` (el `iss` lo agrega el router a toda redirección de `/authorize*`).
 */
export async function handleConsentCancel(req: Request, res: Response, deps: ConsentDeps): Promise<void> {
    const csp = consentCsp(deps.cfg);
    const message = (status: number, title: string, html: string) => sendMessagePage(res, status, csp, title, html);
    try {
        const fields = req.body && typeof req.body === 'object' && !Array.isArray(req.body)
            ? req.body as Record<string, unknown>
            : null;
        const valid = fields !== null
            && Object.entries(fields).every(([key, value]) => Object.prototype.hasOwnProperty.call(CANCEL_LIMITS, key)
                && typeof value === 'string' && value.length <= CANCEL_LIMITS[key])
            && typeof fields.req === 'string' && typeof fields.csrf === 'string';
        if (!valid) {
            logDot('cancelacion_rechazada', { causa: 'cuerpo_invalido' });
            return message(400, 'Solicitud no válida', esc('El formulario no es válido. Vuelve a empezar desde ChatGPT.'));
        }
        if (!originAllowed(req, deps.cfg)) {
            logDot('cancelacion_rechazada', { causa: 'origen' });
            return message(403, 'Solicitud no permitida', esc('El formulario no se envió desde MiaPitza.'));
        }
        const now = deps.now();
        const idHash = sha256Hex(fields.req as string);
        const request = await findAuthRequest(idHash);
        if (!request || request.usedAt || request.expiresAt.getTime() <= now.getTime()) {
            return message(400, 'Solicitud vencida', esc(INVALID_REQUEST));
        }
        if (!csrfMatches(fields.csrf as string, request.csrfHash)) {
            logDot('cancelacion_rechazada', { causa: 'csrf', client_id: request.clientId });
            return message(403, 'Solicitud no permitida', esc('El formulario no es válido. Vuelve a empezar desde ChatGPT.'));
        }
        if (!deps.cfg.redirectUriAllowlist.includes(request.redirectUri)) {
            await consumeAuthRequest(idHash, now);
            logDot('cancelacion_rechazada', { causa: 'redirect_uri_no_permitida', client_id: request.clientId, redirect_uri: request.redirectUri });
            await reject('REDIRECT_URI', request.redirectUri, now);
            return message(400, 'No se puede conectar', esc('La dirección de regreso ya no está permitida.'));
        }
        if (!(await consumeAuthRequest(idHash, now))) {
            return message(400, 'Solicitud vencida', esc(INVALID_REQUEST));
        }
        logDot('consentimiento_cancelado', { client_id: request.clientId });
        res.redirect(302, buildErrorRedirect(request.redirectUri, 'access_denied', request.state ?? undefined));
    } catch (error) {
        logDot('cancelacion_error', { error: errorText(error) });
        message(500, 'Error', esc('No se pudo cancelar. Cierra esta ventana.'));
    }
}
