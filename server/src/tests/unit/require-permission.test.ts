import { beforeEach, describe, expect, it, jest } from '@jest/globals';
import type { NextFunction, Request, Response } from 'express';
import { hasPermission, invalidatePermissionCache, requirePermission } from '../../middlewares/auth';
import prisma from '../../utils/prisma';

const user = { userId: 17, role: 'ADMIN', roles: ['ADMIN'] };

function grants(names: string[]) {
    jest.spyOn(prisma.user, 'findUnique').mockResolvedValue({
        role: { permissions: names.map(name => ({ name })) }, userRoles: [],
    } as never);
}

function defined(isDefined: boolean) {
    jest.spyOn(prisma.permission, 'findUnique').mockResolvedValue((isDefined ? { id: 9 } : null) as never);
}

function call(permission: string, ...fallback: string[]) {
    const json = jest.fn();
    const status = jest.fn((_code: number) => ({ json }));
    const next = jest.fn() as NextFunction;
    const req = { user: { ...user, companyId: 4, timezone: 'America/Managua', permissions: [] } } as unknown as Request;
    return requirePermission(permission, ...fallback)(req, { status } as unknown as Response, next)
        .then(() => ({ next, status, json }));
}

describe('hasPermission', () => {
    beforeEach(() => { invalidatePermissionCache(); });

    it('concedido → true', async () => {
        grants(['orders.read']);
        defined(true);
        await expect(hasPermission(user, 'orders.read', [])).resolves.toBe(true);
    });

    it('definido y no concedido con rol de respaldo → false', async () => {
        grants([]);
        defined(true);
        await expect(hasPermission(user, 'orders.read', ['ADMIN'])).resolves.toBe(false);
    });

    it('no definido con rol de respaldo → true', async () => {
        grants([]);
        defined(false);
        await expect(hasPermission(user, 'future.perm', ['ADMIN'])).resolves.toBe(true);
    });

    it('no definido sin coincidir el rol de respaldo → false', async () => {
        grants([]);
        defined(false);
        await expect(hasPermission(user, 'future.perm', ['SUPERADMIN'])).resolves.toBe(false);
        await expect(hasPermission({ userId: 17, role: 'ADMIN' }, 'future.perm', ['ADMIN'])).resolves.toBe(true);
    });

    it('la BD lanza → false', async () => {
        jest.spyOn(prisma.user, 'findUnique').mockRejectedValue(new Error('db caída'));
        defined(false);
        await expect(hasPermission(user, 'future.perm', ['ADMIN'])).resolves.toBe(false);
    });
});

describe('requirePermission', () => {
    beforeEach(() => { invalidatePermissionCache(); });

    it('requirePermission sigue respondiendo 403 FORBIDDEN y llamando next() igual que antes', async () => {
        // Definido y no concedido con rol de respaldo → 403.
        grants([]);
        defined(true);
        const denied = await call('orders.read', 'ADMIN');
        expect(denied.next).not.toHaveBeenCalled();
        expect(denied.status).toHaveBeenCalledWith(403);
        expect(denied.json).toHaveBeenCalledWith({ success: false, code: 'FORBIDDEN', message: 'No tienes permiso para realizar esta acción' });

        // No definido con rol de respaldo → next().
        invalidatePermissionCache();
        grants([]);
        defined(false);
        const fallback = await call('future.perm', 'ADMIN');
        expect(fallback.next).toHaveBeenCalledTimes(1);
        expect(fallback.next).toHaveBeenCalledWith();
        expect(fallback.status).not.toHaveBeenCalled();

        // La BD lanza → 403.
        invalidatePermissionCache();
        jest.spyOn(prisma.user, 'findUnique').mockRejectedValue(new Error('db caída'));
        defined(false);
        const failed = await call('future.perm', 'ADMIN');
        expect(failed.next).not.toHaveBeenCalled();
        expect(failed.status).toHaveBeenCalledWith(403);
    });

    it('sin req.user responde 401', async () => {
        const json = jest.fn();
        const status = jest.fn((_code: number) => ({ json }));
        const next = jest.fn() as NextFunction;
        await requirePermission('orders.read')({} as Request, { status } as unknown as Response, next);
        expect(status).toHaveBeenCalledWith(401);
        expect(next).not.toHaveBeenCalled();
    });
});
