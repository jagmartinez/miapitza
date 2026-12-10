import type { z, ZodRawShape } from 'zod';
import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import type { AuthInfo } from '@modelcontextprotocol/sdk/server/auth/types.js';
import { ListToolsRequestSchema, type CallToolResult } from '@modelcontextprotocol/sdk/types.js';
import { hasPermission } from '../../middlewares/auth';
import prisma from '../../utils/prisma';
import type { DotConfig } from '../config';
import type { AuthContext } from '../../services/auth-context.service';
import { SettingsScopeService } from '../../services/settings-scope.service';
import { isCompanyWide } from '../../utils/branch-scope';
import { READ_SCOPE, TOOL_BUDGET_MS } from '../constants';
import { logDot } from '../log';
import { familyCanDecide, type DotAuthExtra } from '../tokens';
import { auditToolRead, type ToolResultado } from './audit';

export type ToolGate =
    | { tipo: 'permiso'; permiso: string; rolesRespaldo: string[]; requiereEmpresa: boolean }
    | { tipo: 'roles'; roles: string[] }
    | { tipo: 'autenticado'; requiereEmpresa: boolean };

export interface ToolCtx {
    ctx: AuthContext;
    familyId: string;
    clientId: string;
    tz: string;
    moneda: string;
    datosA: string;
    /** `Date.now()` al empezar el presupuesto de la tool (antes de resolver moneda y hora). */
    inicioMs?: number;
}

export interface ReadToolDef<S extends ZodRawShape> {
    name: string;
    title: string;
    description: string;
    inputSchema: S;
    gate: ToolGate;
    run(args: z.infer<z.ZodObject<S>>, t: ToolCtx): Promise<{ resumen: string; datos: Record<string, unknown> }>;
}

export interface DecisionDeps {
    cfg: DotConfig;
    now: () => Date;
}

/** Tool que propone o consulta decisiones de RH. Solo se registra si la familia tiene `dot:hr.decide`. */
export interface DecisionToolDef<S extends ZodRawShape> {
    name: string;
    title: string;
    description: string;
    inputSchema: S;
    gate: ToolGate;
    /** `true`: solo consulta (auditoría `DOT_TOOL_READ`); `false`: crea o cambia algo (`DOT_TOOL_CALL`). */
    readOnly: boolean;
    run(args: z.infer<z.ZodObject<S>>, t: ToolCtx, d: DecisionDeps): Promise<{ resumen: string; datos: Record<string, unknown> }>;
}

/** Error esperado de una tool: su mensaje (en español, sin datos internos) llega al usuario. */
export class DotToolError extends Error {
    constructor(message: string) {
        super(message);
        this.name = 'DotToolError';
    }
}

const MSG_TIMEOUT = 'La consulta tardó demasiado; prueba con un periodo o una sucursal más acotados';
/** Una tool de decisión puede haber creado la propuesta aunque la respuesta tarde: repetir la llamada devuelve la misma. */
const MSG_TIMEOUT_DECISION = 'La operación tardó demasiado; repite la misma llamada o consulta estado_propuesta';
const MSG_INTERNAL = 'Error interno; intenta de nuevo';
const MSG_NO_AUTH = 'No autenticado';
const MSG_SIN_DECISION =
    'Tu conexión no permite proponer decisiones; activa la verificación en dos pasos y reconéctala desde MiaPitza marcando «Proponer decisiones»';
export const MSG_OCUPADO = 'Hay otra consulta en curso, intenta en unos segundos';
/** Consultas en curso por familia (en memoria, por réplica): evita que se apilen las pesadas. */
export const MAX_EN_CURSO_POR_FAMILIA = 2;
const enCurso = new Map<string, number>();

function liberar(familyId: string): void {
    const n = (enCurso.get(familyId) ?? 1) - 1;
    if (n <= 0) enCurso.delete(familyId);
    else enCurso.set(familyId, n);
}
const DEFAULT_MONEDA = 'C$';
const TIMEOUT = Symbol('timeout');

function errorResult(text: string): CallToolResult {
    return { content: [{ type: 'text', text }], isError: true };
}

function extraOf(authInfo: AuthInfo | undefined): DotAuthExtra | null {
    const extra = authInfo?.extra as Partial<DotAuthExtra> | undefined;
    if (!extra || !extra.ctx || typeof extra.ctx.companyId !== 'number' || typeof extra.ctx.userId !== 'number') return null;
    if (typeof extra.familyId !== 'string' || typeof extra.clientId !== 'string') return null;
    return extra as DotAuthExtra;
}

/** `null` si el gate se cumple; si no, el detalle que se muestra en la negativa. */
export async function gateDenegado(gate: ToolGate, ctx: AuthContext): Promise<string | null> {
    if (gate.tipo === 'permiso') {
        const ok = (await hasPermission(ctx, gate.permiso, gate.rolesRespaldo)) && (!gate.requiereEmpresa || isCompanyWide(ctx));
        return ok ? null : gate.permiso;
    }
    if (gate.tipo === 'roles') {
        const roles = ctx.roles?.length ? ctx.roles : [ctx.role];
        return roles.some(r => gate.roles.includes(r)) ? null : gate.roles.join(', ');
    }
    return !gate.requiereEmpresa || isCompanyWide(ctx) ? null : 'alcance de empresa';
}

function horaLocal(d: Date, tz: string): string {
    const fmt = (timeZone: string) =>
        new Intl.DateTimeFormat('es-MX', { timeZone, hour: '2-digit', minute: '2-digit', hourCycle: 'h23' }).format(d);
    try {
        return fmt(tz);
    } catch {
        return fmt('UTC');
    }
}

async function monedaDe(companyId: number): Promise<string> {
    const settings = await SettingsScopeService.resolve(companyId, null);
    return settings.currency_symbol?.value || DEFAULT_MONEDA;
}

/**
 * Corre `fn` con el presupuesto de la tool. El perdedor de la carrera se ignora
 * (también su rechazo). `onWork` recibe la promesa real: sigue viva tras el
 * tiempo agotado y libera el cupo de la familia solo al terminar.
 */
async function withBudget<T>(fn: () => Promise<T>, onWork: (work: Promise<unknown>) => void): Promise<T | typeof TIMEOUT> {
    let timer: NodeJS.Timeout | undefined;
    const work = fn();
    work.catch(() => undefined);
    onWork(work);
    const timeout = new Promise<typeof TIMEOUT>(resolve => {
        timer = setTimeout(() => resolve(TIMEOUT), TOOL_BUDGET_MS);
    });
    try {
        return await Promise.race([work, timeout]);
    } finally {
        clearTimeout(timer);
    }
}

/** Primera línea "at ..." de la pila: ubica el fallo sin copiar el mensaje (puede traer datos). */
function where(error: unknown): string | undefined {
    const stack = error instanceof Error ? error.stack : undefined;
    return stack?.split('\n').find(l => l.trim().startsWith('at '))?.trim().slice(0, 200);
}

/** Una tool de decisión se ejecuta con sus dependencias; una de lectura no lleva nada. */
type DecisionRun = { deps: DecisionDeps; readOnly: boolean };

/**
 * Autoridad de decisión en vivo: la familia conserva `dot:hr.decide` y el usuario
 * sigue con 2FA activo en su empresa. (`hr.workforce.approve` lo comprueba el gate.)
 */
function familyDecides(extra: DotAuthExtra): boolean {
    return Array.isArray(extra.familyScopes) && familyCanDecide(extra);
}

async function canDecideNow(extra: DotAuthExtra): Promise<boolean> {
    if (!familyDecides(extra)) return false;
    const user = await prisma.user.findFirst({
        where: { id: extra.ctx.userId, companyId: extra.ctx.companyId },
        select: { twoFactorEnabled: true },
    });
    return user?.twoFactorEnabled === true;
}

async function runTool(
    def: ReadToolDef<any> | DecisionToolDef<any>,
    args: Record<string, unknown>,
    authInfo: AuthInfo | undefined,
    decision?: DecisionRun,
): Promise<CallToolResult> {
    const extra = extraOf(authInfo);
    if (!extra) {
        logDot('tool_sin_contexto', { tool: def.name });
        return errorResult(MSG_NO_AUTH);
    }
    const { ctx, familyId, clientId } = extra;
    const ocupadas = enCurso.get(familyId) ?? 0;
    if (ocupadas >= MAX_EN_CURSO_POR_FAMILIA) {
        logDot('tool_ocupada', { tool: def.name, clientId, familyId, enCurso: ocupadas });
        return errorResult(MSG_OCUPADO);
    }
    enCurso.set(familyId, ocupadas + 1);
    // Se libera cuando termina la consulta real (no al agotarse el tiempo).
    let trabajo: Promise<unknown> = Promise.resolve();
    let resultado: ToolResultado = 'ERROR';
    try {
        if (decision && !(await canDecideNow(extra))) {
            resultado = 'DENEGADO';
            return errorResult(MSG_SIN_DECISION);
        }
        const denied = await gateDenegado(def.gate, ctx);
        if (denied !== null) {
            resultado = 'DENEGADO';
            return errorResult(`No tienes permiso para esta consulta (${denied})`);
        }
        const outcome = await withBudget(async () => {
            const inicioMs = Date.now();
            const moneda = await monedaDe(ctx.companyId);
            const datosA = horaLocal(new Date(), ctx.timezone);
            const t: ToolCtx = { ctx, familyId, clientId, tz: ctx.timezone, moneda, datosA, inicioMs };
            const out = decision
                ? await (def as DecisionToolDef<any>).run(args, t, decision.deps)
                : await (def as ReadToolDef<any>).run(args, t);
            return { out, moneda, datosA };
        }, work => { trabajo = work; });
        if (outcome === TIMEOUT) {
            resultado = 'TIEMPO';
            logDot('tool_tiempo', { tool: def.name, clientId, familyId });
            return errorResult(decision ? MSG_TIMEOUT_DECISION : MSG_TIMEOUT);
        }
        resultado = 'OK';
        const { out, moneda, datosA } = outcome;
        return {
            content: [{ type: 'text', text: out.resumen }],
            structuredContent: { ...out.datos, datosA, moneda },
        };
    } catch (error) {
        resultado = 'ERROR';
        if (error instanceof DotToolError) return errorResult(error.message);
        logDot('tool_error', {
            tool: def.name,
            clientId,
            familyId,
            error: error instanceof Error ? error.name : typeof error,
            prismaCode: typeof (error as { code?: unknown })?.code === 'string' ? (error as { code: string }).code : undefined,
            at: where(error),
        });
        return errorResult(MSG_INTERNAL);
    } finally {
        trabajo.then(() => liberar(familyId), () => liberar(familyId));
        await auditToolRead({
            ctx,
            familyId,
            clientId,
            tool: def.name,
            args,
            resultado,
            action: decision && !decision.readOnly ? 'DOT_TOOL_CALL' : 'DOT_TOOL_READ',
        });
    }
}

/**
 * Registra en `server` las tools de lectura que permiten los scopes del token
 * de esta petición. Cada llamada vuelve a leer `extra.authInfo`, aplica el
 * gate, el presupuesto de tiempo y deja un `AuditLog` `DOT_TOOL_READ`.
 */
export function registerReadTools(server: McpServer, defs: ReadToolDef<any>[], authInfo: AuthInfo, emptyFallback = true): void {
    const allowed = authInfo.scopes.includes(READ_SCOPE) ? defs : [];
    for (const def of allowed) {
        server.registerTool(
            def.name,
            {
                title: def.title,
                description: def.description,
                inputSchema: def.inputSchema,
                annotations: { title: def.title, readOnlyHint: true, openWorldHint: false },
            },
            ((args: Record<string, unknown>, extra: { authInfo?: AuthInfo }) => runTool(def, args, extra.authInfo)) as never,
        );
    }
    if (allowed.length === 0 && emptyFallback) {
        // Sin tools, McpServer no instala `tools/list`: se responde una lista vacía.
        server.server.registerCapabilities({ tools: {} });
        server.server.setRequestHandler(ListToolsRequestSchema, () => ({ tools: [] }));
    }
}

/** ¿Se registrará alguna tool de decisión con este token? (la familia decide y hay tools). */
export function willRegisterDecisionTools(defs: DecisionToolDef<any>[], authInfo: AuthInfo): boolean {
    const extra = extraOf(authInfo);
    return defs.length > 0 && extra !== null && familyDecides(extra);
}

/**
 * Registra las tools de decisión solo si la familia tiene `dot:hr.decide`
 * (el `scope` del token no cuenta). Cada llamada lo vuelve a comprobar, junto
 * con el 2FA del usuario, antes de ejecutar nada.
 */
export function registerDecisionTools(server: McpServer, defs: DecisionToolDef<any>[], authInfo: AuthInfo, deps: DecisionDeps): void {
    if (!willRegisterDecisionTools(defs, authInfo)) return;
    for (const def of defs) {
        server.registerTool(
            def.name,
            {
                title: def.title,
                description: def.description,
                inputSchema: def.inputSchema,
                annotations: def.readOnly
                    ? { title: def.title, readOnlyHint: true, openWorldHint: false }
                    : { title: def.title, readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: false },
            },
            ((args: Record<string, unknown>, e: { authInfo?: AuthInfo }) =>
                runTool(def, args, e.authInfo, { deps, readOnly: def.readOnly })) as never,
        );
    }
}
