import type { User } from '../types';
import { ROLES } from '../constants/roles';

const ROLE_COLORS: Record<string, string> = {
    SUPERADMIN: '#7C3AED',
    ADMIN: '#2563EB',
    CAJERO: '#059669',
    MESERO: '#F97316',
    HOST: '#EC4899',
    COCINA: '#DC2626',
    CHEF: '#8B5CF6',
    BODEGA: '#0F766E',
};

export const getUserRoleNames = (user?: User | null): string[] => {
    if (!user) {
        return [];
    }

    if (Array.isArray(user.roles)) {
        const rolesFromArray = user.roles
            .map((role) => {
                if (typeof role === 'string') {
                    return role;
                }
                if (role && typeof role === 'object' && 'name' in role && typeof role.name === 'string') {
                    return role.name;
                }
                return '';
            })
            .filter(Boolean);
        return rolesFromArray;
    }

    if (Array.isArray(user.userRoles) && user.userRoles.length > 0) {
        const userRoles = user.userRoles
            .map((userRole) => userRole?.role?.name || '')
            .filter(Boolean);
        if (userRoles.length > 0) {
            return userRoles;
        }
    }

    const rawRole = (user as unknown as { role?: { name?: string } | string }).role;
    if (typeof rawRole === 'string') {
        return [rawRole];
    }
    if (rawRole && typeof rawRole === 'object' && typeof rawRole.name === 'string') {
        return [rawRole.name];
    }

    return [];
};

export const hasAnyRole = (user: User | null | undefined, roles: string[]): boolean => {
    const userRoles = getUserRoleNames(user);
    return userRoles.some((role) => roles.includes(role));
};

/**
 * Effective permissions are authoritative when supplied by the API. The role
 * fallback only supports sessions created against a pre-permission backend.
 */
export const hasPermission = (
    user: User | null | undefined,
    permission: string,
    legacyRoles: string[] = [],
): boolean => {
    if (!user) return false;
    if (Array.isArray(user.permissions)) {
        return user.permissions.includes(permission);
    }
    return hasAnyRole(user, legacyRoles);
};

/** POST /orders/:id/send-to-kitchen */
export const canSendOrderToKitchen = (user: User | null | undefined): boolean =>
    hasPermission(user, 'orders.edit', [ROLES.SUPERADMIN, ROLES.ADMIN, ROLES.MESERO]);

/** POST /orders/:id/cancel */
export const canCancelOrder = (user: User | null | undefined): boolean =>
    hasPermission(user, 'orders.cancel', [ROLES.SUPERADMIN, ROLES.ADMIN, ROLES.MESERO]);

/** POST /orders/:id/complete */
export const canDeliverOrder = (user: User | null | undefined): boolean =>
    hasPermission(user, 'orders.deliver', [ROLES.SUPERADMIN, ROLES.ADMIN, ROLES.MESERO, ROLES.CAJERO]);

/** POST /payments (registrar cobro) */
export const canCreatePayment = (user: User | null | undefined): boolean =>
    hasPermission(user, 'payments.process', [ROLES.SUPERADMIN, ROLES.ADMIN, ROLES.CAJERO]);

/** DELETE /payments/:id (reverso financiero inmutable) */
export const canReversePayment = (user: User | null | undefined): boolean =>
    hasPermission(user, 'payments.reverse', [ROLES.SUPERADMIN, ROLES.ADMIN]);

/** Cambiar impresora, rol o página de códigos del dispositivo */
export const canManagePrinters = (user: User | null | undefined): boolean =>
    hasPermission(user, 'printers.manage', [ROLES.SUPERADMIN, ROLES.ADMIN]);

/** POST /invoices/:id/cancel */
export const canCancelInvoice = (user: User | null | undefined): boolean =>
    hasPermission(user, 'invoices.cancel', [ROLES.SUPERADMIN, ROLES.ADMIN]);

/** POST /invoices/:id/credit-note */
export const canIssueCreditNote = (user: User | null | undefined): boolean =>
    hasPermission(user, 'invoices.credit', [ROLES.SUPERADMIN, ROLES.ADMIN]);

/** PATCH items start/finish, POST report-problem */
export const canOperateKitchenLineItems = (user: User | null | undefined): boolean =>
    hasPermission(user, 'kds.manage', [ROLES.SUPERADMIN, ROLES.ADMIN, ROLES.COCINA, ROLES.CHEF]);

/** POST /orders/:id/items/:itemId/void (supervisor: anula una línea ya comandada y registra merma) */
export const canVoidKitchenLine = (user: User | null | undefined): boolean =>
    hasPermission(user, 'orders.items.void', [ROLES.SUPERADMIN, ROLES.ADMIN]);

/** PATCH /orders/:id/status. Kitchen-only roles must finish line items instead. */
export const canUpdateWholeOrderStatus = (user: User | null | undefined): boolean =>
    hasPermission(user, 'orders.edit', [ROLES.SUPERADMIN, ROLES.ADMIN, ROLES.MESERO, ROLES.CAJERO]);

export const getPrimaryRoleName = (user?: User | null): string => {
    return getUserRoleNames(user)[0] || '';
};

export const getRoleColor = (roleName?: string | null): string => {
    return ROLE_COLORS[roleName || ''] || '#6B7280';
};

export const getUserAccentColor = (user?: Pick<User, 'color' | 'role' | 'roles' | 'userRoles'> | null): string => {
    if (!user) {
        return '#6B7280';
    }

    return user.color || getRoleColor(getPrimaryRoleName(user as User));
};
