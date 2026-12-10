import prisma from '../utils/prisma';
import { collectPermissionNames } from '../utils/permission-names';
import { resolveRequestTimezone } from '../middlewares/auth';
import { sha256Hex } from '../dot-connector/crypto';

/**
 * Contexto de autorización de un usuario calculado sin token de sesión.
 * Replica `auth.ts` (búsqueda del usuario, roles, permisos, empresa/sucursal,
 * zona horaria y caducidad de contraseña) para los tokens emitidos por OAuth.
 * No incluye `SessionService.isValid` ni la excepción por dispositivo, que
 * dependen del token de sesión. Cualquier cambio a el bloque de autenticación de `auth.ts` (función `authMiddleware`) debe
 * reflejarse aquí; `auth-context-parity.test.ts` lo comprueba.
 */
export interface AuthContext {
    userId: number;
    role: string;
    roles: string[];
    branchId?: number;
    companyId: number;
    timezone: string;
    permissions: string[];
    accountType?: 'INTERNAL' | 'EXTERNAL';
    employeeId?: number;
    passwordChangeRequired: boolean;
    companyActive: boolean;
    /** Cambia cuando cambian contraseña, roles o empresa del usuario. */
    authStamp: string;
}

export type AuthContextResult =
    | { ok: true; ctx: AuthContext }
    | { ok: false; reason: 'USER_NOT_FOUND_OR_INACTIVE' | 'NO_COMPANY' | 'COMPANY_OR_BRANCH_INACTIVE' | 'BRANCH_NOT_ALLOWED' };

export async function buildAuthContext(userId: number): Promise<AuthContextResult> {
    const user = await prisma.user.findUnique({
        where: { id: userId },
        select: {
            id: true,
            branchId: true,
            companyId: true,
            password: true,
            role: {
                select: {
                    name: true,
                    permissions: { select: { name: true } },
                },
            },
            userRoles: {
                select: {
                    role: {
                        select: {
                            name: true,
                            permissions: { select: { name: true } },
                        },
                    },
                },
            },
            status: true,
            accountType: true,
            employee: { select: { id: true } },
            mustChangePassword: true,
            passwordChangedAt: true,
            company: {
                select: {
                    active: true,
                    settings: {
                        where: { name: { endsWith: '_timezone' } },
                        select: { value: true },
                        take: 1,
                    },
                },
            },
            branch: { select: { status: true, timezone: true } },
            allowedBranches: { select: { branchId: true } },
        },
    });

    if (!user || user.status !== 'ACTIVE') {
        return { ok: false, reason: 'USER_NOT_FOUND_OR_INACTIVE' };
    }
    if (!user.companyId) {
        return { ok: false, reason: 'NO_COMPANY' };
    }

    const allRoles: string[] = Array.from(new Set([
        user.role.name,
        ...user.userRoles.map((ur) => ur.role.name),
    ])).filter((name) => name !== 'SUPERADMIN' || user.role.name === 'SUPERADMIN');
    const effectivePermissions = collectPermissionNames([
        user.role,
        ...user.userRoles.map((entry) => entry.role),
    ]);

    const isSuperAdmin = allRoles.includes('SUPERADMIN');
    if ((user.company?.active !== true || (user.branchId && user.branch?.status !== 'ACTIVE')) && !isSuperAdmin) {
        return { ok: false, reason: 'COMPANY_OR_BRANCH_INACTIVE' };
    }
    if (
        !isSuperAdmin && user.branchId && user.allowedBranches.length > 0 &&
        !user.allowedBranches.some((entry) => entry.branchId === user.branchId)
    ) {
        return { ok: false, reason: 'BRANCH_NOT_ALLOWED' };
    }

    const timezone = resolveRequestTimezone(
        user.branch?.timezone,
        user.company?.settings?.[0]?.value,
    );

    let passwordChangeRequired = user.mustChangePassword;
    if (!passwordChangeRequired && user.passwordChangedAt) {
        const expirySetting = await prisma.setting.findFirst({
            where: {
                companyId: user.companyId,
                name: `${user.companyId}_password_expiry_days`,
            },
            select: { value: true },
        });
        const expiryDays = expirySetting ? Number.parseInt(expirySetting.value, 10) : 90;
        if (Number.isInteger(expiryDays) && expiryDays > 0) {
            passwordChangeRequired = Date.now() - new Date(user.passwordChangedAt).getTime()
                >= expiryDays * 24 * 60 * 60 * 1000;
        }
    }

    const authStamp = sha256Hex(
        `${user.password}|${user.passwordChangedAt?.toISOString() ?? ''}|${[...allRoles].sort().join(',')}|${user.companyId}`,
    );

    return {
        ok: true,
        ctx: {
            userId: user.id,
            role: user.role.name,
            roles: allRoles,
            branchId: user.branchId || undefined,
            companyId: user.companyId,
            timezone,
            permissions: effectivePermissions,
            accountType: user.accountType,
            employeeId: user.employee?.id,
            passwordChangeRequired,
            companyActive: user.company?.active === true,
            authStamp,
        },
    };
}
