import type { DecisionUser } from '../../controllers/hr-workforce.controller';
import { AuditLogService } from '../../services/audit-log.service';
import { loginAttemptService } from '../../services/login-attempt.service';
import { TwoFactorService } from '../../services/twoFactor.service';
import prisma from '../../utils/prisma';
import { logDot } from '../log';

/**
 * Step-up 2FA por acción para confirmar o rechazar propuestas (Fase 2). El
 * código (TOTP o de recuperación, sin rama de contraseña) se verifica en el
 * servidor en la misma petición; los intentos fallidos se cuentan en su propio
 * espacio de claves (`dot-stepup:`), que no bloquea el login web.
 */
export class StepUpError extends Error {
    constructor(
        public readonly status: 401 | 403 | 429,
        public readonly code: 'REQUIERE_2FA' | 'STEP_UP_INVALIDO' | 'STEP_UP_BLOQUEADO',
        message: string,
    ) {
        super(message);
        this.name = 'StepUpError';
    }
}

const MSG_REQUIERE_2FA = 'Activa la verificación en dos pasos para decidir propuestas del asistente';
const MSG_BLOQUEADO = 'Demasiados intentos; espera unos minutos';
const MSG_INVALIDO = 'Código inválido o ya usado; espera el siguiente código';
const TOTP_FORMAT = /^\d{6}$/;

/** El error de bloqueo de `LoginAttemptService` es un `Error` simple; un fallo de BD no debe pasar por 429. */
const isLockError = (e: unknown): boolean => e instanceof Error && /temporarily locked/i.test(e.message);

/** Lee `twoFactorEnabled` de la BD en cada llamada: la sesión no lo refleja y el dueño pudo desactivarlo. */
export async function assert2fa(userId: number): Promise<void> {
    const row = await prisma.user.findUnique({ where: { id: userId }, select: { twoFactorEnabled: true } });
    if (!row?.twoFactorEnabled) throw new StepUpError(403, 'REQUIERE_2FA', MSG_REQUIERE_2FA);
}

export async function verifyStepUp(user: DecisionUser, codigo: string, ip: string | undefined): Promise<void> {
    await assert2fa(user.userId);
    try {
        await loginAttemptService.assertStepUpAllowed(user.userId, ip);
    } catch (e) {
        if (isLockError(e)) throw new StepUpError(429, 'STEP_UP_BLOQUEADO', MSG_BLOQUEADO);
        throw e;
    }

    const code = String(codigo).trim();
    // otplib lanza (no devuelve false) con un token que no tiene 6 dígitos, como un código de recuperación o un texto cualquiera.
    const valid = (TOTP_FORMAT.test(code) && (await TwoFactorService.validateCode(user.userId, code)))
        || (await TwoFactorService.validateRecoveryCode(user.userId, code));
    if (!valid) {
        await loginAttemptService.recordStepUpFailure(user.userId, ip);
        try {
            // Sin el código: ni en `details` ni en el log.
            await AuditLogService.log({
                companyId: user.companyId,
                userId: user.userId,
                entityType: 'User',
                entityId: user.userId,
                action: 'DOT_STEP_UP_FAILED',
                details: { via: 'dot' },
            });
        } catch {
            logDot('step_up_audit_fallo', { userId: user.userId, companyId: user.companyId });
        }
        throw new StepUpError(401, 'STEP_UP_INVALIDO', MSG_INVALIDO);
    }
    try {
        await loginAttemptService.recordStepUpSuccess(user.userId, ip);
    } catch (e) {
        // Otro intento fijó un bloqueo mientras se verificaba: el código ya se consumió, pero no se decide nada.
        if (isLockError(e)) throw new StepUpError(429, 'STEP_UP_BLOQUEADO', MSG_BLOQUEADO);
        throw e;
    }
}
