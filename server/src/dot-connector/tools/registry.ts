import type { z, ZodRawShape } from 'zod';
import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import type { AuthInfo } from '@modelcontextprotocol/sdk/server/auth/types.js';
import { ListToolsRequestSchema, type CallToolResult } from '@modelcontextprotocol/sdk/types.js';
import { hasPermission } from '../../middlewares/auth';
import type { AuthContext } from '../../services/auth-context.service';
import { SettingsScopeService } from '../../services/settings-scope.service';
import { isCompanyWide } from '../../utils/branch-scope';
import { READ_SCOPE, TOOL_BUDGET_MS } from '../constants';
import { logDot } from '../log';
import type { DotAuthExtra } from '../tokens';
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
}

export interface ReadToolDef<S extends ZodRawShape> {
    name: string;
    title: string;
    description: string;
    inputSchema: S;
    gate: ToolGate;
    run(args: z.infer<z.ZodObject<S>>, t: ToolCtx): Promise<{ resumen: string; datos: Record<string, unknown> }>;
}

/** Error esperado de una tool: su mensaje (en español, sin datos internos) llega al usuario. */
export class DotToolError extends Error {
    constructor(message: string) {
        super(message);
        this.name = 'DotToolError';
    }
}

const MSG_TIMEOUT = 'La consulta tardó demasiado; prueba con un periodo o una sucursal más acotados';
const MSG_INTERNAL = 'Error interno; intenta de nuevo';
const MSG_NO_AUTH = 'No autenticado';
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
async function deniedBy(gate: ToolGate, ctx: AuthContext): Promise<string | null> {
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

async function runTool(def: ReadToolDef<any>, args: Record<string, unknown>, authInfo: AuthInfo | undefined): Promise<CallToolResult> {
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
        const denied = await deniedBy(def.gate, ctx);
        if (denied !== null) {
            resultado = 'DENEGADO';
            return errorResult(`No tienes permiso para esta consulta (${denied})`);
        }
        const outcome = await withBudget(async () => {
            const moneda = await monedaDe(ctx.companyId);
            const datosA = horaLocal(new Date(), ctx.timezone);
            const t: ToolCtx = { ctx, familyId, clientId, tz: ctx.timezone, moneda, datosA };
            const out = await def.run(args, t);
            return { out, moneda, datosA };
        }, work => { trabajo = work; });
        if (outcome === TIMEOUT) {
            resultado = 'TIEMPO';
            logDot('tool_tiempo', { tool: def.name, clientId, familyId });
            return errorResult(MSG_TIMEOUT);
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
        await auditToolRead({ ctx, familyId, clientId, tool: def.name, args, resultado });
    }
}

/**
 * Registra en `server` las tools de lectura que permiten los scopes del token
 * de esta petición. Cada llamada vuelve a leer `extra.authInfo`, aplica el
 * gate, el presupuesto de tiempo y deja un `AuditLog` `DOT_TOOL_READ`.
 */
export function registerReadTools(server: McpServer, defs: ReadToolDef<any>[], authInfo: AuthInfo): void {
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
    if (allowed.length === 0) {
        // Sin tools, McpServer no instala `tools/list`: se responde una lista vacía.
        server.server.registerCapabilities({ tools: {} });
        server.server.setRequestHandler(ListToolsRequestSchema, () => ({ tools: [] }));
    }
}
