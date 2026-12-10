import { randomUUID } from 'node:crypto';
import {
    Prisma,
    PrismaClient,
    type DotRejectedAttempt,
    type DotRejectionKind,
    type DotRevocationReason,
    type OAuthAuthorizationCode,
    type OAuthAuthorizationRequest,
    type OAuthClient,
    type OAuthClientKind,
    type OAuthGrant,
    type OAuthPreAuthorization,
    type OAuthToken,
    type OAuthTokenType,
} from '@prisma/client';
import prisma from '../utils/prisma';
import { cancelOpenProposalsOfFamilies } from './proposals/cancel';
import {
    AUTH_REQUEST_TTL_MS,
    CODE_TTL_MS,
    PRE_AUTH_TTL_MS,
    REJECTED_RETENTION_MS,
} from './constants';

/**
 * Acceso directo a Prisma para el servidor OAuth del conector dot.
 * Todas las funciones reciben `now` inyectado (nunca leen el reloj) y aceptan
 * un cliente de transacción opcional. Los consumos de un solo uso son
 * `UPDATE ... WHERE usedAt IS NULL` y deciden por filas afectadas.
 */
export type Db = Prisma.TransactionClient | PrismaClient;

const REJECTION_DEDUPE_MS = 10 * 60_000;
const EXPIRED_TOKEN_RETENTION_MS = 24 * 60 * 60_000;
/** Un código usado sigue 1 h tras vencer: su reúso se detecta (y revoca) sin depender de cuándo corre la purga. */
const EXPIRED_CODE_RETENTION_MS = 60 * 60_000;
const VALUE_MAX = 512;
const NAME_MAX = 191;

/** Ejecuta `fn` en una transacción; si `db` ya es una transacción, la reutiliza. */
async function inTransaction<T>(db: Db, fn: (tx: Prisma.TransactionClient) => Promise<T>): Promise<T> {
    if ('$transaction' in db && typeof db.$transaction === 'function') {
        return (db as PrismaClient).$transaction(tx => fn(tx));
    }
    return fn(db as Prisma.TransactionClient);
}

const asJson = (value: string[]): Prisma.InputJsonValue => value;

// ---------------------------------------------------------------- Clientes

export interface UpsertClientInput {
    clientId: string;
    kind: OAuthClientKind;
    redirectUris: string[];
    clientName?: string | null;
    metadataFetchedAt?: Date | null;
}

export function findClient(clientId: string, db: Db = prisma): Promise<OAuthClient | null> {
    return db.oAuthClient.findUnique({ where: { clientId } });
}

export function upsertClient(input: UpsertClientInput, now: Date, db: Db = prisma): Promise<OAuthClient> {
    const clientName = input.clientName ? input.clientName.slice(0, NAME_MAX) : null;
    return db.oAuthClient.upsert({
        where: { clientId: input.clientId },
        create: {
            clientId: input.clientId,
            kind: input.kind,
            redirectUris: asJson(input.redirectUris),
            clientName,
            metadataFetchedAt: input.metadataFetchedAt ?? null,
            createdAt: now,
        },
        update: {
            redirectUris: asJson(input.redirectUris),
            clientName,
            ...(input.metadataFetchedAt !== undefined ? { metadataFetchedAt: input.metadataFetchedAt } : {}),
        },
    });
}

export async function touchClient(clientId: string, now: Date, db: Db = prisma): Promise<void> {
    await db.oAuthClient.updateMany({ where: { clientId }, data: { lastUsedAt: now } });
}

/** Borra clientes DCR creados antes de `before`, nunca usados y sin ninguna familia. */
export async function deleteUnusedDcrClients(before: Date, db: Db = prisma): Promise<number> {
    const withFamily = await db.oAuthGrant.findMany({ select: { clientId: true }, distinct: ['clientId'] });
    const result = await db.oAuthClient.deleteMany({
        where: {
            kind: 'DCR',
            createdAt: { lt: before },
            lastUsedAt: null,
            clientId: { notIn: withFamily.map(g => g.clientId) },
        },
    });
    return result.count;
}

// ------------------------------------------------------ Pre-autorizaciones

export function createPreAuth(
    input: { userId: number; companyId: number },
    now: Date,
    db: Db = prisma,
): Promise<OAuthPreAuthorization> {
    return db.oAuthPreAuthorization.create({
        data: {
            userId: input.userId,
            companyId: input.companyId,
            createdAt: now,
            expiresAt: new Date(now.getTime() + PRE_AUTH_TTL_MS),
        },
    });
}

export async function invalidatePreAuths(userId: number, now: Date, db: Db = prisma): Promise<number> {
    const result = await db.oAuthPreAuthorization.updateMany({
        where: { userId, usedAt: null },
        data: { usedAt: now },
    });
    return result.count;
}

/** Marca como usadas todas las pre-autorizaciones sin usar de la empresa (interruptor de emergencia). */
export async function invalidatePreAuthsOfCompany(companyId: number, now: Date, db: Db = prisma): Promise<number> {
    const result = await db.oAuthPreAuthorization.updateMany({
        where: { companyId, usedAt: null },
        data: { usedAt: now },
    });
    return result.count;
}

/**
 * Consume atómicamente una pre-autorización vigente del usuario creada antes
 * (o en el mismo instante) que la solicitud de `/authorize`. Devuelve su id.
 */
export async function consumePreAuth(
    userId: number,
    now: Date,
    requestCreatedAt: Date,
    db: Db = prisma,
): Promise<number | null> {
    for (let attempt = 0; attempt < 3; attempt += 1) {
        const candidate = await db.oAuthPreAuthorization.findFirst({
            where: { userId, usedAt: null, createdAt: { lte: requestCreatedAt }, expiresAt: { gt: now } },
            orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
            select: { id: true },
        });
        if (!candidate) return null;
        const result = await db.oAuthPreAuthorization.updateMany({
            where: { id: candidate.id, usedAt: null, expiresAt: { gt: now } },
            data: { usedAt: now },
        });
        if (result.count === 1) return candidate.id;
    }
    return null;
}

// ------------------------------------------------------------- Solicitudes

export interface CreateAuthRequestInput {
    idHash: string;
    clientId: string;
    redirectUri: string;
    scopes: string[];
    codeChallenge: string;
    resource: string;
    state?: string | null;
    csrfHash: string;
}

export function createAuthRequest(
    input: CreateAuthRequestInput,
    now: Date,
    db: Db = prisma,
): Promise<OAuthAuthorizationRequest> {
    return db.oAuthAuthorizationRequest.create({
        data: {
            idHash: input.idHash,
            clientId: input.clientId,
            redirectUri: input.redirectUri,
            scopes: asJson(input.scopes),
            codeChallenge: input.codeChallenge,
            resource: input.resource,
            state: input.state ?? null,
            csrfHash: input.csrfHash,
            createdAt: now,
            expiresAt: new Date(now.getTime() + AUTH_REQUEST_TTL_MS),
        },
    });
}

export function findAuthRequest(idHash: string, db: Db = prisma): Promise<OAuthAuthorizationRequest | null> {
    return db.oAuthAuthorizationRequest.findUnique({ where: { idHash } });
}

/** Suma un intento fallido y devuelve el total, o `null` si la solicitud no existe. */
export async function bumpAuthRequestAttempts(idHash: string, db: Db = prisma): Promise<number | null> {
    try {
        const row = await db.oAuthAuthorizationRequest.update({
            where: { idHash },
            data: { attempts: { increment: 1 } },
            select: { attempts: true },
        });
        return row.attempts;
    } catch (error) {
        if (error instanceof Prisma.PrismaClientKnownRequestError && error.code === 'P2025') return null;
        throw error;
    }
}

/** Consume una solicitud vigente y sin usar. `true` solo para quien la consumió. */
export async function consumeAuthRequest(
    idHash: string,
    now: Date,
    preAuthId?: number | null,
    db: Db = prisma,
): Promise<boolean> {
    const result = await db.oAuthAuthorizationRequest.updateMany({
        where: { idHash, usedAt: null, expiresAt: { gt: now } },
        data: { usedAt: now, ...(preAuthId != null ? { preAuthId } : {}) },
    });
    return result.count === 1;
}

// ----------------------------------------------------------------- Códigos

export interface CreateCodeInput {
    codeHash: string;
    clientId: string;
    userId: number;
    companyId: number;
    /** UUID de la familia que nacerá al canjear el código; se genera si falta. */
    familyId?: string;
    scopes: string[];
    codeChallenge: string;
    redirectUri: string;
    resource: string;
    replaceExisting?: boolean;
}

export function createCode(input: CreateCodeInput, now: Date, db: Db = prisma): Promise<OAuthAuthorizationCode> {
    return db.oAuthAuthorizationCode.create({
        data: {
            codeHash: input.codeHash,
            clientId: input.clientId,
            userId: input.userId,
            companyId: input.companyId,
            familyId: input.familyId ?? randomUUID(),
            scopes: asJson(input.scopes),
            codeChallenge: input.codeChallenge,
            redirectUri: input.redirectUri,
            resource: input.resource,
            replaceExisting: input.replaceExisting ?? false,
            createdAt: now,
            expiresAt: new Date(now.getTime() + CODE_TTL_MS),
        },
    });
}

export function findCode(codeHash: string, db: Db = prisma): Promise<OAuthAuthorizationCode | null> {
    return db.oAuthAuthorizationCode.findUnique({ where: { codeHash } });
}

/** Datos de la familia; `familyId`, `clientId`, `userId` y `companyId` salen del código. */
export interface NewGrant {
    scopes: string[];
    resource: string;
    authStamp: string;
    /** Con `dot:hr.decide`: vencimiento de la familia (creación + 30 días); `null` sin él. */
    familyExpiresAt?: Date | null;
}

/** Datos de un token; los campos de familia salen del código o del refresh anterior. */
export interface NewToken {
    tokenHash: string;
    type: OAuthTokenType;
    scopes: string[];
    resource: string;
    expiresAt: Date;
}

export interface ExchangeBuild {
    grant: NewGrant;
    tokens: NewToken[];
    /** Revoca (REEMPLAZADA) las otras familias activas de la empresa. */
    revokeOthers: boolean;
}

export type ExchangeResult =
    | { status: 'ok'; revokedFamilyIds: string[]; expiredFamilyIds: string[] }
    | { status: 'reuse'; familyId: string }
    | { status: 'conflict'; expiredFamilyIds: string[] }
    | { status: 'not_found' };

type FamilyFields = Pick<OAuthToken, 'familyId' | 'clientId' | 'userId' | 'companyId'>;

function tokenRows(tokens: NewToken[], family: FamilyFields, now: Date): Prisma.OAuthTokenCreateManyInput[] {
    return tokens.map(t => ({
        tokenHash: t.tokenHash,
        type: t.type,
        familyId: family.familyId,
        clientId: family.clientId,
        userId: family.userId,
        companyId: family.companyId,
        scopes: asJson(t.scopes),
        resource: t.resource,
        expiresAt: t.expiresAt,
        createdAt: now,
    }));
}

/**
 * En una sola transacción: consume el código, crea la familia y sus tokens y,
 * si `revokeOthers`, revoca las demás familias activas de la empresa.
 *
 * - `reuse`: el código ya estaba usado. El repositorio NO revoca nada; lo hace el llamador.
 * - `conflict`: hay otra familia activa y `revokeOthers` es `false`. El código queda consumido.
 *   Las familias de decisión vencidas (`familyExpiresAt <= now`) se revocan con
 *   `VENCIDA` antes de esa comprobación, así que no cuentan como "otra activa".
 * - `not_found`: el código no existe o venció sin usarse.
 *
 * Los canjes de una misma empresa se serializan con un `SELECT ... FOR UPDATE`
 * sobre `Company`, tomado antes de cualquier lectura no bloqueante, para que la
 * comprobación de "otra familia activa" vea lo último confirmado. Por eso
 * conviene llamarla con el `PrismaClient` y no dentro de otra transacción.
 */
export async function exchangeCodeAtomically(
    codeHash: string,
    now: Date,
    build: (code: OAuthAuthorizationCode) => ExchangeBuild | Promise<ExchangeBuild>,
    db: Db = prisma,
): Promise<ExchangeResult> {
    const located = await db.oAuthAuthorizationCode.findUnique({ where: { codeHash }, select: { companyId: true } });
    if (!located) return { status: 'not_found' };

    return inTransaction<ExchangeResult>(db, async tx => {
        await tx.$queryRaw`SELECT id FROM \`Company\` WHERE id = ${located.companyId} FOR UPDATE`;

        const consumed = await tx.oAuthAuthorizationCode.updateMany({
            where: { codeHash, usedAt: null, expiresAt: { gt: now } },
            data: { usedAt: now },
        });
        const code = await tx.oAuthAuthorizationCode.findUnique({ where: { codeHash } });
        if (!code) return { status: 'not_found' };
        if (consumed.count !== 1) {
            return code.usedAt ? { status: 'reuse', familyId: code.familyId } : { status: 'not_found' };
        }

        const built = await build(code);
        const expired = await tx.oAuthGrant.findMany({
            where: { companyId: code.companyId, revokedAt: null, familyExpiresAt: { lte: now } },
            select: { familyId: true },
        });
        // Por `revokeGrant` (reutiliza `tx`, que ya tiene `Company` bloqueado): cancela sus propuestas
        // con CONEXION_VENCIDA. Solo cuenta la familia que esta llamada revocó (evita un doble DOT_REVOKED).
        const expiredFamilyIds: string[] = [];
        for (const { familyId } of expired) {
            if (await revokeGrant(familyId, 'VENCIDA', now, tx)) expiredFamilyIds.push(familyId);
        }
        const others = await tx.oAuthGrant.findMany({
            where: { companyId: code.companyId, revokedAt: null, familyId: { not: code.familyId } },
            select: { familyId: true },
        });
        if (others.length > 0 && !built.revokeOthers) return { status: 'conflict', expiredFamilyIds };

        const family: FamilyFields = {
            familyId: code.familyId,
            clientId: code.clientId,
            userId: code.userId,
            companyId: code.companyId,
        };
        await tx.oAuthGrant.create({
            data: {
                ...family,
                scopes: asJson(built.grant.scopes),
                resource: built.grant.resource,
                authStamp: built.grant.authStamp,
                familyExpiresAt: built.grant.familyExpiresAt ?? null,
                createdAt: now,
            },
        });
        if (built.tokens.length > 0) {
            await tx.oAuthToken.createMany({ data: tokenRows(built.tokens, family, now) });
        }

        const revokedFamilyIds = others.map(o => o.familyId);
        if (revokedFamilyIds.length > 0) {
            await tx.oAuthGrant.updateMany({
                where: { familyId: { in: revokedFamilyIds }, revokedAt: null },
                data: { revokedAt: now, revokedReason: 'REEMPLAZADA' },
            });
            await cancelOpenProposalsOfFamilies(revokedFamilyIds, 'CONEXION_REVOCADA', now, tx);
        }
        return { status: 'ok', revokedFamilyIds, expiredFamilyIds };
    });
}

// ---------------------------------------------------------------- Familias

export function findGrant(familyId: string, db: Db = prisma): Promise<OAuthGrant | null> {
    return db.oAuthGrant.findUnique({ where: { familyId } });
}

/** La familia activa de la empresa; una de decisión vencida (`familyExpiresAt <= now`) no cuenta. */
export function findActiveGrantOfCompany(companyId: number, now: Date, db: Db = prisma): Promise<OAuthGrant | null> {
    return db.oAuthGrant.findFirst({
        where: { companyId, revokedAt: null, OR: [{ familyExpiresAt: null }, { familyExpiresAt: { gt: now } }] },
        orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
    });
}

/** Solo lectura: familias aún sin revocar cuyo `familyExpiresAt` ya pasó (de todas las empresas). */
export function listExpiredGrants(
    now: Date,
    db: Db = prisma,
): Promise<Array<Pick<OAuthGrant, 'id' | 'familyId' | 'companyId' | 'userId' | 'clientId'>>> {
    return db.oAuthGrant.findMany({
        where: { revokedAt: null, familyExpiresAt: { lte: now } },
        select: { id: true, familyId: true, companyId: true, userId: true, clientId: true },
        orderBy: { id: 'asc' },
    });
}

/** Solo lectura: la familia revocada más reciente de la empresa (por `revokedAt`). */
export function findLastRevokedGrantOfCompany(companyId: number, db: Db = prisma): Promise<OAuthGrant | null> {
    return db.oAuthGrant.findFirst({
        where: { companyId, revokedAt: { not: null } },
        orderBy: [{ revokedAt: 'desc' }, { id: 'desc' }],
    });
}

/** Solo lectura: ¿la empresa creó alguna familia después de `after`? */
export async function hasGrantCreatedAfter(companyId: number, after: Date, db: Db = prisma): Promise<boolean> {
    const count = await db.oAuthGrant.count({ where: { companyId, createdAt: { gt: after } } });
    return count > 0;
}

/** Solo lectura: familias revocadas en `(since, until]`, de todas las empresas (alertas del mantenimiento). */
export function listGrantsRevokedBetween(
    since: Date,
    until: Date,
    db: Db = prisma,
): Promise<Array<Pick<OAuthGrant, 'familyId' | 'companyId' | 'revokedReason' | 'revokedAt'>>> {
    return db.oAuthGrant.findMany({
        where: { revokedAt: { gt: since, lte: until } },
        select: { familyId: true, companyId: true, revokedReason: true, revokedAt: true },
        orderBy: [{ revokedAt: 'asc' }, { id: 'asc' }],
    });
}

/**
 * Revoca la familia si sigue activa y, en la misma transacción, cancela sus
 * propuestas `PENDING_CONFIRMATION` (`CONEXION_VENCIDA` si la razón es
 * `VENCIDA`, `CONEXION_REVOCADA` en otro caso). `true` solo si esta llamada la
 * revocó. Orden de candados: `Company` → familia → propuestas. Dentro de una
 * transacción del llamador (que ya tiene `Company`) reutiliza ese `tx`.
 */
export async function revokeGrant(
    familyId: string,
    reason: DotRevocationReason,
    now: Date,
    db: Db = prisma,
): Promise<boolean> {
    const located = await db.oAuthGrant.findUnique({ where: { familyId }, select: { companyId: true } });
    if (!located) return false;
    return inTransaction(db, async tx => {
        await tx.$queryRaw`SELECT id FROM \`Company\` WHERE id = ${located.companyId} FOR UPDATE`;
        const result = await tx.oAuthGrant.updateMany({
            where: { familyId, revokedAt: null },
            data: { revokedAt: now, revokedReason: reason },
        });
        if (result.count !== 1) return false;
        await cancelOpenProposalsOfFamilies([familyId], reason === 'VENCIDA' ? 'CONEXION_VENCIDA' : 'CONEXION_REVOCADA', now, tx);
        return true;
    });
}

/**
 * Revoca todas las familias activas de la empresa y devuelve sus `familyId`.
 * Toma el mismo candado de `Company` que `exchangeCodeAtomically`, así que un
 * canje en curso termina antes (y su familia se revoca aquí) o después (y su
 * código ya está quemado). En la misma transacción marca como usados los
 * códigos sin canjear de la empresa, para que ninguno cree una familia nueva
 * tras la revocación.
 */
export async function revokeGrantsOfCompany(
    companyId: number,
    reason: DotRevocationReason,
    now: Date,
    db: Db = prisma,
): Promise<string[]> {
    return inTransaction(db, async tx => {
        await tx.$queryRaw`SELECT id FROM \`Company\` WHERE id = ${companyId} FOR UPDATE`;
        await tx.oAuthAuthorizationCode.updateMany({
            where: { companyId, usedAt: null },
            data: { usedAt: now },
        });
        const active = await tx.oAuthGrant.findMany({
            where: { companyId, revokedAt: null },
            select: { familyId: true },
        });
        const familyIds = active.map(g => g.familyId);
        if (familyIds.length === 0) return [];
        await tx.oAuthGrant.updateMany({
            where: { companyId, familyId: { in: familyIds }, revokedAt: null },
            data: { revokedAt: now, revokedReason: reason },
        });
        await cancelOpenProposalsOfFamilies(familyIds, 'CONEXION_REVOCADA', now, tx);
        return familyIds;
    });
}

/** Actualiza `lastUsedAt` como mucho una vez cada `minIntervalMs`. */
export async function touchGrant(familyId: string, now: Date, minIntervalMs: number, db: Db = prisma): Promise<boolean> {
    const result = await db.oAuthGrant.updateMany({
        where: {
            familyId,
            OR: [{ lastUsedAt: null }, { lastUsedAt: { lte: new Date(now.getTime() - minIntervalMs) } }],
        },
        data: { lastUsedAt: now },
    });
    return result.count === 1;
}

// ------------------------------------------------------------------ Tokens

export type TokenWithGrant = OAuthToken & { grant: OAuthGrant };

export function findToken(tokenHash: string, db: Db = prisma): Promise<TokenWithGrant | null> {
    return db.oAuthToken.findUnique({ where: { tokenHash }, include: { grant: true } });
}

/**
 * En una sola transacción marca el refresh como usado (guardando `graceEnc`,
 * el par sucesor cifrado, en el mismo UPDATE) y crea los tokens sucesores en
 * la misma familia. La validez del grant y del cliente la comprueba el llamador.
 *
 * Candados en el orden global Company → códigos → OAuthGrant → OAuthToken:
 * primero `Company ... FOR UPDATE` (el INSERT de los sucesores toma un candado
 * compartido sobre la empresa por la FK, y las revocaciones bloquean la empresa
 * antes que las familias), luego `OAuthGrant ... FOR UPDATE`, que serializa las
 * rotaciones de la familia (sin él, dos refresh simultáneos chocaban en InnoDB
 * por un candado de hueco y uno moría por deadlock). Familia y empresa se
 * ubican fuera de la transacción para que las lecturas posteriores vean lo
 * último confirmado.
 *
 * - `revoked`: la familia se revocó (o desapareció) antes de tomar el candado;
 *   no consume el refresh ni crea sucesores.
 */
export async function rotateRefresh(
    oldHash: string,
    now: Date,
    successor: { tokens: NewToken[]; graceEnc: string | null },
    db: Db = prisma,
): Promise<'rotated' | 'already_used' | 'not_found' | 'revoked'> {
    const located = await db.oAuthToken.findUnique({
        where: { tokenHash: oldHash },
        select: { familyId: true, companyId: true },
    });
    if (!located) return 'not_found';
    return inTransaction(db, async tx => {
        await tx.$queryRaw`SELECT id FROM \`Company\` WHERE id = ${located.companyId} FOR UPDATE`;
        const grant = await tx.$queryRaw<Array<{ revokedAt: Date | null }>>`
            SELECT revokedAt FROM \`OAuthGrant\` WHERE familyId = ${located.familyId} FOR UPDATE`;
        if (grant.length === 0 || grant[0].revokedAt !== null) return 'revoked';
        const consumed = await tx.oAuthToken.updateMany({
            where: { tokenHash: oldHash, type: 'REFRESH', usedAt: null, expiresAt: { gt: now } },
            data: { usedAt: now, graceEnc: successor.graceEnc },
        });
        const old = await tx.oAuthToken.findUnique({ where: { tokenHash: oldHash } });
        if (!old || old.type !== 'REFRESH') return 'not_found';
        if (consumed.count !== 1) return old.usedAt ? 'already_used' : 'not_found';
        if (successor.tokens.length > 0) {
            await tx.oAuthToken.createMany({ data: tokenRows(successor.tokens, old, now) });
        }
        return 'rotated';
    });
}

// ---------------------------------------------------------------- Rechazos

/** Registra un intento rechazado; no repite el mismo `kind`+`value` en 10 min. */
export async function recordRejection(
    kind: DotRejectionKind,
    value: string,
    now: Date,
    db: Db = prisma,
): Promise<boolean> {
    const stored = value.slice(0, VALUE_MAX);
    const recent = await db.dotRejectedAttempt.findFirst({
        where: { kind, value: stored, createdAt: { gt: new Date(now.getTime() - REJECTION_DEDUPE_MS) } },
        select: { id: true },
    });
    if (recent) return false;
    await db.dotRejectedAttempt.create({ data: { kind, value: stored, createdAt: now } });
    return true;
}

export function listRejections(limit: number, db: Db = prisma): Promise<DotRejectedAttempt[]> {
    const take = Math.min(Math.max(Math.trunc(limit) || 1, 1), 500);
    return db.dotRejectedAttempt.findMany({ orderBy: [{ createdAt: 'desc' }, { id: 'desc' }], take });
}

/** Solo lectura: el rechazo más reciente posterior a `since`, o `null`. */
export function findLatestRejectionSince(since: Date, db: Db = prisma): Promise<DotRejectedAttempt | null> {
    return db.dotRejectedAttempt.findFirst({
        where: { createdAt: { gt: since } },
        orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
    });
}

/** Solo lectura: rechazos registrados en `(since, until]` (alertas del mantenimiento). */
export function listRejectionsBetween(since: Date, until: Date, db: Db = prisma): Promise<DotRejectedAttempt[]> {
    return db.dotRejectedAttempt.findMany({
        where: { createdAt: { gt: since, lte: until } },
        orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
    });
}

// ----------------------------------------------------------- Mantenimiento

/**
 * Borra solicitudes y pre-autorizaciones vencidas, códigos vencidos hace más
 * de 1 hora, tokens vencidos hace más de 1 día y rechazos de más de 7 días. Anula `graceEnc` cuando
 * `usedAt + refreshGraceMs < now`. Devuelve el total de filas borradas.
 */
export async function purgeExpired(now: Date, refreshGraceMs: number, db: Db = prisma): Promise<number> {
    const cutoffToken = new Date(now.getTime() - EXPIRED_TOKEN_RETENTION_MS);
    const cutoffRejection = new Date(now.getTime() - REJECTED_RETENTION_MS);
    const requests = await db.oAuthAuthorizationRequest.deleteMany({ where: { expiresAt: { lt: now } } });
    const cutoffCode = new Date(now.getTime() - EXPIRED_CODE_RETENTION_MS);
    const codes = await db.oAuthAuthorizationCode.deleteMany({ where: { expiresAt: { lt: cutoffCode } } });
    const preAuths = await db.oAuthPreAuthorization.deleteMany({ where: { expiresAt: { lt: now } } });
    const tokens = await db.oAuthToken.deleteMany({ where: { expiresAt: { lt: cutoffToken } } });
    const rejections = await db.dotRejectedAttempt.deleteMany({ where: { createdAt: { lt: cutoffRejection } } });
    await db.oAuthToken.updateMany({
        where: { graceEnc: { not: null }, usedAt: { lt: new Date(now.getTime() - refreshGraceMs) } },
        data: { graceEnc: null },
    });
    return requests.count + codes.count + preAuths.count + tokens.count + rejections.count;
}
