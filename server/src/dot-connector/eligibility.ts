import { ADMINS } from '../constants/roles';
import type { AuthContext, AuthContextResult } from '../services/auth-context.service';

export type DotIneligibility = 'USUARIO_NO_VALIDO' | 'SIN_ALCANCE_EMPRESA' | 'EMPRESA_INACTIVA' | 'CAMBIO_CONTRASENA_PENDIENTE';

const MENSAJES: Record<DotIneligibility, string> = {
    USUARIO_NO_VALIDO: 'El usuario no está activo o no puede iniciar sesión en este momento.',
    SIN_ALCANCE_EMPRESA: 'Solo un administrador con alcance de toda la empresa puede conectar dot.',
    EMPRESA_INACTIVA: 'La empresa está inactiva; no se puede conectar dot.',
    CAMBIO_CONTRASENA_PENDIENTE: 'Debe cambiar su contraseña en MiaPitza antes de conectar dot.',
};

/**
 * Puede autorizar dot un usuario ACTIVE con empresa, alcance de toda la empresa
 * (mismo criterio que `isCompanyWide`), empresa activa sin excepción para
 * SUPERADMIN y sin cambio de contraseña pendiente o vencido.
 */
export function assertDotEligible(
    r: AuthContextResult,
): { ok: true; ctx: AuthContext } | { ok: false; motivo: DotIneligibility; mensaje: string } {
    const deny = (motivo: DotIneligibility) => ({ ok: false as const, motivo, mensaje: MENSAJES[motivo] });
    if (!r.ok) return deny('USUARIO_NO_VALIDO');
    const { ctx } = r;
    if (!ADMINS.some((role) => ctx.roles.includes(role))) return deny('SIN_ALCANCE_EMPRESA');
    if (!ctx.companyActive) return deny('EMPRESA_INACTIVA');
    if (ctx.passwordChangeRequired) return deny('CAMBIO_CONTRASENA_PENDIENTE');
    return { ok: true, ctx };
}
