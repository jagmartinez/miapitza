import express, { type NextFunction, type Request, type RequestHandler, type Response, type Router } from 'express';
import { authMiddleware, requireRole } from '../middlewares/auth';
import { ROLES } from '../constants/roles';
import { getPlatformTenancyMode, isPlatformOperator } from '../utils/tenant-scope';
import type { DotConnectorHandle } from './index';

/**
 * API web del conector dot (`/api/dot-connector`): estado de la conexión,
 * avisos del banner, pre-autorización, revocación e intentos rechazados.
 *
 * Se monta siempre bajo `/api`, así que hereda el limitador de `/api`, el CSRF
 * (double-submit) y la idempotencia de los POST. Con el conector apagado este
 * archivo no carga ningún otro módulo del conector: el resto se pide con
 * `require` solo cuando hay `DotConnectorHandle`.
 */

export const PERMISOS_LECTURA: readonly string[] = ['Leer informes y pendientes'];
export const MENSAJE_REVOCADO_SEGURIDAD =
    'El asistente IA se desconectó por seguridad (cambio de contraseña o de rol, cuenta desactivada o uso indebido del token). Conéctalo de nuevo si fuiste tú.';
export const PERMISO_DECIDIR = 'Proponer decisiones de horas extra y permisos';
export const MENSAJE_CONEXION_VENCIDA =
    'La conexión del asistente con permiso para proponer decisiones venció a los 30 días. Conéctala de nuevo si quieres seguir usándola.';
export const MENSAJE_CANAL_CAIDO = 'El asistente IA no ha revisado novedades en 24 horas. Revisa en ChatGPT la tarea programada del dot.';
export const MENSAJE_INTENTOS_RECHAZADOS = 'Hubo intentos de conexión rechazados; revisa Asistente IA.';
const mensajeConectado = (fecha: string) => `Se conectó ChatGPT el ${fecha}. Si no fuiste tú, pulsa Revocar.`;

const HORA_MS = 3_600_000;
const DIA_MS = 24 * HORA_MS;
const VENTANA_CONECTADO_MS = DIA_MS;
const VENTANA_SEGURIDAD_MS = 7 * DIA_MS;
const VENTANA_RECHAZOS_MS = DIA_MS;
const MAX_RECHAZOS = 20;

// Sin `SIN_2FA`: el banner muestra `avisos[0]` sin filtrar; `conexion.requiere2fa` lo cubre.
export type TipoAviso = 'REVOCADO_POR_SEGURIDAD' | 'CONEXION_VENCIDA' | 'CANAL_CAIDO' | 'INTENTOS_RECHAZADOS' | 'CONECTADO';
export interface AvisoDot {
    tipo: TipoAviso;
    mensaje: string;
    en: Date;
}

const asyncRoute = (fn: (req: Request, res: Response) => Promise<void>): RequestHandler =>
    (req: Request, res: Response, next: NextFunction) => {
        fn(req, res).catch(next);
    };

function formatoFecha(d: Date, timeZone: string | undefined): string {
    const opts: Intl.DateTimeFormatOptions = {
        day: '2-digit', month: '2-digit', year: 'numeric', hour: '2-digit', minute: '2-digit', hourCycle: 'h23',
    };
    let parts: Intl.DateTimeFormatPart[];
    try {
        parts = new Intl.DateTimeFormat('es-MX', { ...opts, timeZone }).formatToParts(d);
    } catch {
        parts = new Intl.DateTimeFormat('es-MX', { ...opts, timeZone: 'UTC' }).formatToParts(d);
    }
    const p = (t: string) => parts.find(x => x.type === t)?.value ?? '';
    return `${p('day')}/${p('month')}/${p('year')} ${p('hour')}:${p('minute')}`;
}

/** Único host que se ofrece agregar a una lista blanca desde la pantalla. */
const HOST_CONFIABLE = 'chatgpt.com';

/**
 * Línea sugerida para la lista blanca: solo si el valor apunta exactamente a
 * `chatgpt.com` (por https, sin puerto ni usuario). `null` para `CLIENTE`, para
 * cualquier otro host y para valores que al pegarse añadirían más de una
 * entrada o una inválida (comas o espacios).
 */
function lineaEnv(kind: string, valor: string): string | null {
    if (/[\s,]/.test(valor) || valor.length === 0) return null;
    if (kind === 'REDIRECT_URI') {
        let url: URL;
        try {
            url = new URL(valor);
        } catch {
            return null;
        }
        const exacto = url.protocol === 'https:' && url.host === HOST_CONFIABLE && !url.username && !url.password;
        return exacto ? `DOT_REDIRECT_URI_ALLOWLIST=${valor}` : null;
    }
    if (kind === 'CIMD_HOST') return valor === HOST_CONFIABLE ? `DOT_CIMD_HOST_ALLOWLIST=${valor}` : null;
    return null;
}

/**
 * Los rechazos no son de una empresa (llegan antes de saber quién es): solo el
 * operador de la plataforma. En modo `single` lo es el SUPERADMIN (rol
 * principal); en `multi`, `isPlatformOperator`. Sin modo configurado, nadie.
 */
export function puedeVerRechazos(user: NonNullable<Request['user']>): boolean {
    return isPlatformOperator(user) || (getPlatformTenancyMode() === 'single' && user.role === ROLES.SUPERADMIN);
}

function apagado(): Router {
    const router = express.Router();
    router.use(authMiddleware, requireRole('SUPERADMIN', 'ADMIN'));
    router.get('/status', (_req, res) => {
        res.json({ habilitado: false });
    });
    router.use((_req, res) => {
        res.status(404).json({ success: false, message: 'El asistente IA no está habilitado.' });
    });
    return router;
}

export function buildDotWebRouter(h: DotConnectorHandle | null, deps: { now?: () => Date } = {}): Router {
    if (!h) return apagado();

    const prisma = (require('../utils/prisma') as typeof import('../utils/prisma')).default;
    const repo = require('./repo') as typeof import('./repo');
    const { assertDotEligible } = require('./eligibility') as typeof import('./eligibility');
    const { displayNameFor } = require('./consent') as typeof import('./consent');
    const { buildAuthContext } = require('../services/auth-context.service') as typeof import('../services/auth-context.service');
    const { auditDotRevoked } = require('./audit') as typeof import('./audit');
    const { logDot } = require('./log') as typeof import('./log');
    const { DECIDE_SCOPE } = require('./constants') as typeof import('./constants');
    const { ultimaLecturaDeUsuario } = require('./novedades/repo') as typeof import('./novedades/repo');
    const { CANAL_CAIDO_MS } = require('./novedades/constantes') as typeof import('./novedades/constantes');

    const clock = deps.now ?? (() => new Date());
    const mcpUrl = h.cfg.resourceUrl;
    const router = express.Router();
    router.use(authMiddleware, requireRole('SUPERADMIN', 'ADMIN'));
    // Propuestas del asistente: tras la autenticación y el rol de arriba; el módulo se carga solo con el conector encendido.
    const { buildDotProposalRouter } = require('./proposal-routes') as typeof import('./proposal-routes');
    router.use('/proposals', buildDotProposalRouter({ now: clock }));

    const nombreCliente = async (clientId: string): Promise<string> => {
        const client = await repo.findClient(clientId);
        const uris = Array.isArray(client?.redirectUris) ? client.redirectUris : [];
        const first = uris.find((u): u is string => typeof u === 'string');
        return first ? displayNameFor(first) : 'Aplicación externa';
    };

    router.get('/status', asyncRoute(async (req, res) => {
        const now = clock();
        const user = req.user!;
        const companyId = user.companyId;
        const verRechazos = puedeVerRechazos(user);

        const [activa, ultimaRevocada, ultimoRechazo] = await Promise.all([
            repo.findActiveGrantOfCompany(companyId, now),
            repo.findLastRevokedGrantOfCompany(companyId),
            verRechazos ? repo.findLatestRejectionSince(new Date(now.getTime() - VENTANA_RECHAZOS_MS)) : Promise.resolve(null),
        ]);

        let conexion: Record<string, unknown> | null = null;
        let ultimaRevision: Date | null = null;
        if (activa) {
            const [dueno, cliente, lectura] = await Promise.all([
                prisma.user.findFirst({ where: { id: activa.userId, companyId }, select: { id: true, name: true, twoFactorEnabled: true } }),
                nombreCliente(activa.clientId),
                ultimaLecturaDeUsuario(activa.userId),
            ]);
            ultimaRevision = lectura;
            const decide = Array.isArray(activa.scopes) && activa.scopes.includes(DECIDE_SCOPE);
            conexion = {
                conectadaEn: activa.createdAt,
                ultimaActividad: activa.lastUsedAt,
                permisos: decide ? [...PERMISOS_LECTURA, PERMISO_DECIDIR] : [...PERMISOS_LECTURA],
                usuario: dueno ? { id: dueno.id, nombre: dueno.name } : null,
                cliente,
                ultimaRevisionNovedades: lectura,
                venceEn: activa.familyExpiresAt ?? null,
                // La decisión se concedió con 2FA; si el dueño lo desactivó, el asistente no puede usarla.
                requiere2fa: decide && !dueno?.twoFactorEnabled,
            };
        }

        const avisos: AvisoDot[] = [];
        const revAt = ultimaRevocada?.revokedAt ?? null;
        if (
            ultimaRevocada && revAt
            && (ultimaRevocada.revokedReason === 'SEGURIDAD' || ultimaRevocada.revokedReason === 'REUSO')
            && now.getTime() - revAt.getTime() < VENTANA_SEGURIDAD_MS
            && !(await repo.hasGrantCreatedAfter(companyId, revAt))
        ) {
            avisos.push({ tipo: 'REVOCADO_POR_SEGURIDAD', mensaje: MENSAJE_REVOCADO_SEGURIDAD, en: revAt });
        }
        if (
            ultimaRevocada && revAt
            && ultimaRevocada.revokedReason === 'VENCIDA'
            && now.getTime() - revAt.getTime() < VENTANA_SEGURIDAD_MS
            && !(await repo.hasGrantCreatedAfter(companyId, revAt))
        ) {
            avisos.push({ tipo: 'CONEXION_VENCIDA', mensaje: MENSAJE_CONEXION_VENCIDA, en: revAt });
        }
        // Sin lecturas en 24 h, con una conexión de más de 24 h; `now` es el del router, no el reloj de la BD.
        if (
            activa
            && now.getTime() - activa.createdAt.getTime() > CANAL_CAIDO_MS
            && (ultimaRevision === null || now.getTime() - ultimaRevision.getTime() > CANAL_CAIDO_MS)
        ) {
            avisos.push({ tipo: 'CANAL_CAIDO', mensaje: MENSAJE_CANAL_CAIDO, en: ultimaRevision ?? activa.createdAt });
        }
        if (ultimoRechazo) {
            avisos.push({ tipo: 'INTENTOS_RECHAZADOS', mensaje: MENSAJE_INTENTOS_RECHAZADOS, en: ultimoRechazo.createdAt });
        }
        if (activa && now.getTime() - activa.createdAt.getTime() < VENTANA_CONECTADO_MS) {
            avisos.push({ tipo: 'CONECTADO', mensaje: mensajeConectado(formatoFecha(activa.createdAt, user.timezone)), en: activa.createdAt });
        }

        res.json({
            habilitado: true,
            mcpUrl,
            conexion,
            ultimaRevocacion: ultimaRevocada && revAt && ultimaRevocada.revokedReason
                ? { motivo: ultimaRevocada.revokedReason, en: revAt }
                : null,
            avisos,
            puedeVerRechazos: verRechazos,
        });
    }));

    router.get('/rejected-attempts', requireRole('SUPERADMIN'), asyncRoute(async (req, res) => {
        if (!puedeVerRechazos(req.user!)) {
            res.status(403).json({ success: false, message: 'Solo el operador de la plataforma ve los intentos rechazados.' });
            return;
        }
        const rows = await repo.listRejections(MAX_RECHAZOS);
        res.json(rows.map(r => {
            const linea = lineaEnv(r.kind, r.value);
            return {
                tipo: r.kind,
                valor: r.value,
                en: r.createdAt,
                lineaEnv: linea,
                // Una URI o un host que no es chatgpt.com: no se ofrece agregarlo.
                sospechoso: r.kind !== 'CLIENTE' && linea === null,
            };
        }));
    }));

    router.post('/pre-authorizations', asyncRoute(async (req, res) => {
        const body = (req.body && typeof req.body === 'object' ? req.body : {}) as { reemplazar?: unknown };
        if (body.reemplazar !== undefined && typeof body.reemplazar !== 'boolean') {
            res.status(400).json({ code: 'DOT_SOLICITUD_INVALIDA', message: '`reemplazar` debe ser verdadero o falso.' });
            return;
        }
        const now = clock();
        const userId = req.user!.userId;
        const elegible = assertDotEligible(await buildAuthContext(userId));
        if (!elegible.ok) {
            res.status(403).json({ code: 'DOT_NO_ELEGIBLE', message: elegible.mensaje });
            return;
        }
        const companyId = elegible.ctx.companyId;
        if (companyId !== req.user!.companyId) {
            res.status(403).json({ code: 'DOT_NO_ELEGIBLE', message: 'La sesión no corresponde a la empresa del usuario.' });
            return;
        }
        const activa = await repo.findActiveGrantOfCompany(companyId, now);
        if (activa && body.reemplazar !== true) {
            res.status(409).json({
                code: 'DOT_CONEXION_ACTIVA',
                message: 'Ya hay una conexión activa con ChatGPT. Confirma que quieres reemplazarla.',
            });
            return;
        }
        const pre = await prisma.$transaction(async tx => {
            await repo.invalidatePreAuths(userId, now, tx);
            return repo.createPreAuth({ userId, companyId }, now, tx);
        });
        logDot('pre_autorizacion', { userId, companyId, reemplazar: body.reemplazar === true });
        res.status(201).json({
            mcpUrl,
            expiraEn: pre.expiresAt,
            pasos: [
                'Primero pulsa Conectar aquí (vale 30 min).',
                'En ChatGPT abre Plugins → "+" → "Add custom MCP server".',
                'Escribe un nombre y una descripción (por ejemplo, "MiaPitza").',
                `Pega esta URL: ${mcpUrl}.`,
                'Elige la conexión OAuth.',
                'Acepta el aviso de riesgo ("I understand and want to continue").',
                'Pulsa "Create".',
                'Inicia sesión con tu usuario y contraseña de MiaPitza y tu código de verificación. Marca "Proponer decisiones" solo si quieres que el asistente te proponga aprobaciones; requiere la verificación en dos pasos.',
                'Si falla, vuelve a pulsar Conectar e intenta de nuevo.',
            ],
        });
    }));

    // Interruptor de emergencia: no exige elegibilidad, solo sesión y rol.
    router.post('/revoke', asyncRoute(async (req, res) => {
        const now = clock();
        const { userId, companyId } = req.user!;
        const familyIds = await prisma.$transaction(async tx => {
            // Pre-autorizaciones sin usar de la empresa antes del candado de Company: el
            // consentimiento bloquea la pre-autorización y después necesita Company (FK del
            // código); en este orden no se cruzan. Una solicitud de /authorize abierta ya no
            // puede emitir: no hay pre-autorización que consumir.
            await repo.invalidatePreAuthsOfCompany(companyId, now, tx);
            // Luego el candado de Company y los códigos sin canjear (dentro de
            // revokeGrantsOfCompany) y, al final, la auditoría.
            const ids = await repo.revokeGrantsOfCompany(companyId, 'MANUAL', now, tx);
            if (ids.length > 0) {
                await auditDotRevoked({ companyId, userId, entityId: companyId, entityType: 'Company' }, { via: 'web', familyIds: ids }, tx);
            }
            return ids;
        });
        logDot('revocacion_web', { userId, companyId, revocadas: familyIds.length });
        res.json({ revocadas: familyIds.length });
    }));

    return router;
}
