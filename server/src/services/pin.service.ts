import bcrypt from 'bcryptjs';
import prisma from '../utils/prisma';
import { PIN_ROLES, PIN_COMPANION_ROLES } from '../constants/roles';
import { BCRYPT_ROUNDS } from '../utils/password-policy';
import { AuditLogService } from './audit-log.service';
import { loginAttemptService } from './login-attempt.service';
import { collectPermissionNames } from '../utils/permission-names';
import { DISCOUNT_AUTHORIZE_PERMISSION } from './discount-authorization.service';
import { deviceIdFromSessionTag, deviceLockKey } from './operational-device.service';

/** A temporary PIN assigned by an admin opens a tablet only within this window. */
export const TEMPORARY_PIN_TTL_MS = 48 * 60 * 60 * 1000;

export class PinError extends Error {
    constructor(message: string, public statusCode = 400) {
        super(message);
        this.name = 'PinError';
    }
}

const PIN_AUTH_ERROR = 'Credenciales inválidas';
const PIN_PATTERN = /^\d{4,6}$/;

function isRun(digits: number[], step: 1 | -1): boolean {
    return digits.every((digit, index) => index === 0 || digit - digits[index - 1] === step);
}

export class PinService {
    /** 4-6 digits, not a repeated digit, not an ascending/descending run. */
    static validateFormat(pin: string): void {
        if (typeof pin !== 'string' || !PIN_PATTERN.test(pin)) {
            throw new PinError('El PIN debe tener entre 4 y 6 dígitos');
        }
        const digits = pin.split('').map(Number);
        if (digits.every((digit) => digit === digits[0])) {
            throw new PinError('El PIN es demasiado fácil de adivinar');
        }
        if (isRun(digits, 1) || isRun(digits, -1)) {
            throw new PinError('El PIN es demasiado fácil de adivinar');
        }
    }

    /**
     * True when the user holds at least one PIN role and every other role is a PIN role or a
     * self-service companion (EMPLEADO). No elevated role may be mixed in.
     */
    static rolesAllowPin(roleNames: string[]): boolean {
        const pinRoles = PIN_ROLES as string[];
        return roleNames.some((name) => pinRoles.includes(name))
            && roleNames.every((name) => pinRoles.includes(name) || PIN_COMPANION_ROLES.includes(name));
    }

    /** Tells the admin which saved role blocks a tablet PIN (names only, no secrets). */
    static pinRoleProblem(roleNames: string[]): string {
        const pinRoles = PIN_ROLES as string[];
        const unique = Array.from(new Set(roleNames));
        const blocking = unique.filter((name) => !pinRoles.includes(name) && !PIN_COMPANION_ROLES.includes(name));
        if (blocking.length > 0) {
            return `El rol ${blocking.join(', ')} no puede usar PIN de tablet. Quítalo y guarda los cambios.`;
        }
        return `Para usar PIN de tablet necesita un rol guardado: ${pinRoles.join(', ')}.`;
    }

    /** Same rule setPin enforces: PIN roles, or a discount supervisor (PIN never opens a session for them). */
    static canUsePin(roleNames: string[], permissionNames: string[]): boolean {
        return PinService.rolesAllowPin(roleNames) || permissionNames.includes(DISCOUNT_AUTHORIZE_PERMISSION);
    }

    /** Role names and permissions exactly as setPin evaluates them (unfiltered roles). */
    static evaluateAccess(user: {
        role: { name: string; permissions?: { name: string }[] };
        userRoles: { role: { name: string; permissions?: { name: string }[] } }[];
    }): { roleNames: string[]; permissionNames: string[]; canUsePin: boolean } {
        const roleNames = [user.role.name, ...user.userRoles.map((entry) => entry.role.name)];
        const permissionNames = collectPermissionNames([
            user.role,
            ...user.userRoles.map((entry) => entry.role),
        ] as never);
        return { roleNames, permissionNames, canUsePin: PinService.canUsePin(roleNames, permissionNames) };
    }

    /** PIN status for GET /auth/me; same role source as setPin. Errors propagate. */
    static async pinStatus(userId: number): Promise<{ hasPin: boolean; canUsePin: boolean; pinMustChange: boolean }> {
        const row = await prisma.user.findUnique({
            where: { id: userId },
            select: {
                pinHash: true,
                pinMustChange: true,
                role: { select: { name: true, permissions: { select: { name: true } } } },
                userRoles: { select: { role: { select: { name: true, permissions: { select: { name: true } } } } } },
            },
        });
        if (!row) return { hasPin: false, canUsePin: false, pinMustChange: false };
        return {
            hasPin: Boolean(row.pinHash),
            canUsePin: PinService.evaluateAccess(row).canUsePin,
            pinMustChange: row.pinMustChange === true,
        };
    }

    /**
     * Sets the caller's own PIN. A PIN is a standing credential, so the account
     * password must be re-entered; every failure is the same generic 401 and
     * counts toward the user's login lockout. Neither value is ever logged.
     */
    static async setPin(userId: number, pin: string, currentPassword: unknown, ip?: string): Promise<void> {
        if (typeof currentPassword !== 'string' || currentPassword.length === 0 || currentPassword.length > 128) {
            throw new PinError(PIN_AUTH_ERROR, 401);
        }
        try {
            await loginAttemptService.assertAllowed(userId, ip);
        } catch {
            throw new PinError(PIN_AUTH_ERROR, 401);
        }

        const user = await prisma.user.findUnique({
            where: { id: userId },
            select: {
                id: true,
                password: true,
                companyId: true,
                status: true,
                role: { select: { name: true, permissions: { select: { name: true } } } },
                userRoles: { select: { role: { select: { name: true, permissions: { select: { name: true } } } } } },
            },
        });
        if (!user || user.status !== 'ACTIVE' || !user.companyId) {
            throw new PinError('Usuario no encontrado', 404);
        }
        if (!(await bcrypt.compare(currentPassword, user.password))) {
            await loginAttemptService.recordFailure(user.id, ip);
            throw new PinError(PIN_AUTH_ERROR, 401);
        }
        await loginAttemptService.recordSuccess(user.id, ip);
        PinService.validateFormat(pin);
        // A discount supervisor may hold a PIN to authorize discounts on a tablet.
        // That PIN never opens a session: pin-login still requires roles within PIN_ROLES.
        if (!PinService.evaluateAccess(user).canUsePin) {
            throw new PinError('Tu rol no puede usar PIN de acceso rápido', 403);
        }

        const pinHash = await bcrypt.hash(pin, BCRYPT_ROUNDS);
        await prisma.$transaction(async (tx) => {
            await tx.user.update({
                where: { id: user.id },
                data: { pinHash, pinUpdatedAt: new Date(), pinMustChange: false },
            });
            await AuditLogService.log({
                companyId: user.companyId!,
                userId: user.id,
                entityType: 'User',
                entityId: user.id,
                action: 'PIN_CHANGE',
            }, tx);
        });
    }

    /**
     * Replaces a temporary PIN (assigned by an admin) from the tablet session it opened:
     * the temporary PIN stands in for the password. Only valid while `pinMustChange` is set
     * and only from a device session. Failures count toward the same per-device lockout as
     * PIN sign-in and surface as the generic 401. Neither PIN is ever logged.
     */
    static async replaceTemporaryPin(
        userId: number,
        pin: string,
        currentPin: unknown,
        sessionDeviceTag: string | null,
    ): Promise<void> {
        const deviceId = deviceIdFromSessionTag(sessionDeviceTag);
        if (deviceId === null || typeof currentPin !== 'string' || !PIN_PATTERN.test(currentPin)) {
            throw new PinError(PIN_AUTH_ERROR, 401);
        }
        const lockKey = deviceLockKey(deviceId);
        try {
            await loginAttemptService.assertAllowed(userId, lockKey);
        } catch {
            throw new PinError(PIN_AUTH_ERROR, 401);
        }

        const user = await prisma.user.findUnique({
            where: { id: userId },
            select: {
                id: true,
                companyId: true,
                status: true,
                pinHash: true,
                pinMustChange: true,
                role: { select: { name: true } },
                userRoles: { select: { role: { select: { name: true } } } },
            },
        });
        if (!user || user.status !== 'ACTIVE' || !user.companyId) {
            throw new PinError('Usuario no encontrado', 404);
        }
        if (!user.pinMustChange || !user.pinHash) {
            throw new PinError(PIN_AUTH_ERROR, 401);
        }
        if (!(await bcrypt.compare(currentPin, user.pinHash))) {
            await loginAttemptService.recordFailure(user.id, lockKey);
            throw new PinError(PIN_AUTH_ERROR, 401);
        }
        try {
            await loginAttemptService.recordSuccess(user.id, lockKey);
        } catch {
            throw new PinError(PIN_AUTH_ERROR, 401);
        }
        PinService.validateFormat(pin);
        if (pin === currentPin) {
            throw new PinError('El nuevo PIN debe ser distinto del temporal');
        }
        const roleNames = [user.role.name, ...user.userRoles.map((entry) => entry.role.name)];
        if (!PinService.rolesAllowPin(roleNames)) {
            throw new PinError('Tu rol no puede usar PIN de acceso rápido', 403);
        }

        const pinHash = await bcrypt.hash(pin, BCRYPT_ROUNDS);
        await prisma.$transaction(async (tx) => {
            await tx.user.update({
                where: { id: user.id },
                data: { pinHash, pinUpdatedAt: new Date(), pinMustChange: false },
            });
            await AuditLogService.log({
                companyId: user.companyId!,
                userId: user.id,
                entityType: 'User',
                entityId: user.id,
                action: 'PIN_CHANGE',
                details: { replacedTemporary: true },
            }, tx);
        });
    }

    /** True when a pending temporary PIN was assigned more than 48 h ago (or has no date). */
    static temporaryPinExpired(
        user: { pinMustChange?: boolean | null; pinUpdatedAt?: Date | null },
        now: number = Date.now(),
    ): boolean {
        if (user.pinMustChange !== true) return false;
        if (!user.pinUpdatedAt) return true; // fail closed
        return now - user.pinUpdatedAt.getTime() > TEMPORARY_PIN_TTL_MS;
    }

    /**
     * An admin assigns a temporary PIN to a service-staff account of their company so the
     * person can sign in on a shared tablet; the tablet then forces them to choose their own.
     * Clears that user's per-tablet PIN lockouts (not the password counter). Never logged.
     */
    static async setTemporaryPin(input: {
        targetUserId: number;
        companyId: number;
        actorUserId: number;
        pin: unknown;
    }): Promise<void> {
        if (input.targetUserId === input.actorUserId) {
            throw new PinError('No puedes asignarte un PIN temporal a ti mismo', 403);
        }
        PinService.validateFormat(input.pin as string);
        const pin = input.pin as string;

        const user = await prisma.user.findFirst({
            where: { id: input.targetUserId, companyId: input.companyId },
            select: {
                id: true,
                companyId: true,
                status: true,
                role: { select: { name: true } },
                userRoles: { select: { role: { select: { name: true } } } },
            },
        });
        if (!user || !user.companyId) {
            throw new PinError('Usuario no encontrado', 404);
        }
        if (user.status !== 'ACTIVE') {
            throw new PinError('El usuario está inactivo');
        }
        const roleNames = [user.role.name, ...user.userRoles.map((entry) => entry.role.name)];
        if (!PinService.rolesAllowPin(roleNames)) {
            throw new PinError(PinService.pinRoleProblem(roleNames), 403);
        }

        const pinHash = await bcrypt.hash(pin, BCRYPT_ROUNDS);
        await prisma.$transaction(async (tx) => {
            await tx.user.update({
                where: { id: user.id },
                data: { pinHash, pinUpdatedAt: new Date(), pinMustChange: true },
            });
            await tx.loginAttempt.deleteMany({
                where: { userId: user.id, ipKey: { startsWith: 'device:' } },
            });
            await AuditLogService.log({
                companyId: user.companyId!,
                userId: input.actorUserId,
                entityType: 'User',
                entityId: user.id,
                action: 'PIN_SET_BY_ADMIN',
            }, tx);
        });
    }
}
