import { AuditLogService } from '../../services/audit-log.service';
import type { AuthContext } from '../../services/auth-context.service';
import { logDot, redact } from '../log';

export type ToolResultado = 'OK' | 'DENEGADO' | 'ERROR' | 'TIEMPO';

const MAX_ARGS_BYTES = 1024;

/** Argumentos redactados; si su JSON pasa de 1 KiB, se guarda recortado como texto. */
function clipArgs(args: unknown): unknown {
    const safe = redact(args ?? {});
    const json = JSON.stringify(safe) ?? 'null';
    const bytes = Buffer.from(json, 'utf8');
    if (bytes.length <= MAX_ARGS_BYTES) return safe;
    return { recortado: true, json: bytes.subarray(0, MAX_ARGS_BYTES).toString('utf8') };
}

/**
 * `AuditLog` `DOT_TOOL_READ` (o `DOT_TOOL_CALL` en tools que no son de lectura) de cada llamada a una tool. Nunca lanza: si la
 * escritura falla se registra en log y la respuesta de la tool no cambia.
 */
export async function auditToolRead(e: {
    ctx: AuthContext;
    familyId: string;
    clientId: string;
    tool: string;
    args: unknown;
    resultado: ToolResultado;
    action?: 'DOT_TOOL_READ' | 'DOT_TOOL_CALL';
}): Promise<void> {
    try {
        await AuditLogService.log({
            companyId: e.ctx.companyId,
            userId: e.ctx.userId,
            entityType: 'DotConnector',
            entityId: e.ctx.companyId,
            action: e.action ?? 'DOT_TOOL_READ',
            details: {
                via: 'dot',
                tool: e.tool,
                args: clipArgs(e.args),
                clientId: e.clientId,
                familyId: e.familyId,
                resultado: e.resultado,
            },
        });
    } catch (error) {
        logDot('audit_error', {
            tool: e.tool,
            resultado: e.resultado,
            error: error instanceof Error ? error.name : 'desconocido',
        });
    }
}
