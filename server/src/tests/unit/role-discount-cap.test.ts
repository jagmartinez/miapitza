import { afterEach, describe, expect, it, jest } from '@jest/globals';
import prisma from '../../utils/prisma';
import { AuditLogService } from '../../services/audit-log.service';
import { RoleService } from '../../services/role.service';

function adminActor(roleId = 10) {
    return {
        roleId,
        role: { name: 'ADMIN', permissions: [{ id: 1 }] },
        userRoles: []
    };
}

afterEach(() => {
    jest.restoreAllMocks();
});

describe('RoleService.update maxDiscountPercent', () => {
    it('guarda el tope de descuento de otro rol', async () => {
        jest.spyOn(prisma.role, 'findFirst').mockResolvedValue({ id: 6, name: 'CAJERO' } as never);
        jest.spyOn(prisma.user, 'findFirst').mockResolvedValue(adminActor() as never);
        const update = jest.spyOn(prisma.role, 'update').mockResolvedValue({ id: 6, name: 'CAJERO', maxDiscountPercent: 10, permissions: [] } as never);
        jest.spyOn(AuditLogService, 'log').mockResolvedValue({ id: 1 } as never);

        await RoleService.update(6, 3, { maxDiscountPercent: 10 }, 7, ['ADMIN']);

        expect(update).toHaveBeenCalledWith(expect.objectContaining({
            where: { id: 6 },
            data: expect.objectContaining({ maxDiscountPercent: 10 })
        }));
    });

    it('acepta null para quitar el tope', async () => {
        jest.spyOn(prisma.role, 'findFirst').mockResolvedValue({ id: 6, name: 'CAJERO' } as never);
        jest.spyOn(prisma.user, 'findFirst').mockResolvedValue(adminActor() as never);
        const update = jest.spyOn(prisma.role, 'update').mockResolvedValue({ id: 6 } as never);
        jest.spyOn(AuditLogService, 'log').mockResolvedValue({ id: 1 } as never);

        await RoleService.update(6, 3, { maxDiscountPercent: null }, 7, ['ADMIN']);

        expect(update).toHaveBeenCalledWith(expect.objectContaining({
            data: expect.objectContaining({ maxDiscountPercent: null })
        }));
    });

    it('no toca el tope si no se envía', async () => {
        jest.spyOn(prisma.role, 'findFirst').mockResolvedValue({ id: 6, name: 'CAJERO' } as never);
        const update = jest.spyOn(prisma.role, 'update').mockResolvedValue({ id: 6 } as never);
        jest.spyOn(AuditLogService, 'log').mockResolvedValue({ id: 1 } as never);

        await RoleService.update(6, 3, { description: 'Caja' }, 7, ['ADMIN']);

        const data = (update.mock.calls[0][0] as { data: Record<string, unknown> }).data;
        expect('maxDiscountPercent' in data).toBe(false);
    });

    it.each([-1, 101, 5.5])('rechaza %p', async (value) => {
        jest.spyOn(prisma.role, 'findFirst').mockResolvedValue({ id: 6, name: 'CAJERO' } as never);
        const update = jest.spyOn(prisma.role, 'update');

        await expect(RoleService.update(6, 3, { maxDiscountPercent: value }, 7, ['ADMIN']))
            .rejects.toMatchObject({ statusCode: 400, code: 'ROLE_INVALID_DISCOUNT_CAP' });
        expect(update).not.toHaveBeenCalled();
    });

    it('un ADMIN no puede cambiar el tope de su propio rol', async () => {
        jest.spyOn(prisma.role, 'findFirst').mockResolvedValue({ id: 10, name: 'ADMIN' } as never);
        jest.spyOn(prisma.user, 'findFirst').mockResolvedValue(adminActor(10) as never);
        const update = jest.spyOn(prisma.role, 'update');

        await expect(RoleService.update(10, 3, { maxDiscountPercent: 100 }, 7, ['ADMIN']))
            .rejects.toMatchObject({ statusCode: 403, code: 'ROLE_SELF_PRIVILEGE_EDIT_FORBIDDEN' });
        expect(update).not.toHaveBeenCalled();
    });
});
