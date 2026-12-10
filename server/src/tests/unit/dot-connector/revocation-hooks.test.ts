import bcrypt from 'bcryptjs';
import { describe, expect, it, jest } from '@jest/globals';
import prisma from '../../../utils/prisma';
import { AuthService } from '../../../services/auth.service';
import { UserService } from '../../../services/user.service';
import { HrEmployeeService } from '../../../services/hr.service';
import { revokeDotGrantsForUser } from '../../../dot-connector/revocation';

const OLD_PASSWORD = 'Vieja!Clave2026';
const NEW_PASSWORD = 'Nueva!Clave2026x';

function makeTx(grants: Array<{ id: number; familyId: string; companyId: number; userId: number }> = [
    { id: 31, familyId: '11111111-1111-1111-1111-111111111111', companyId: 1, userId: 7 },
], pending: { code?: boolean; preAuth?: boolean } = {}) {
    const updatedUser = { id: 7, companyId: 1, name: 'Ana', role: { id: 2, name: 'ADMIN' }, userRoles: [] };
    return {
        // Primero el bloqueo de Company (sin filas); luego la lectura con bloqueo de familias.
        // Acepta plantilla etiquetada o un objeto Prisma.sql (bloqueo de Employee en la terminación).
        $queryRaw: jest.fn((query: TemplateStringsArray | { strings: readonly string[] }) => Promise.resolve(
            ('strings' in query ? query.strings : query).join('?').includes('OAuthGrant') ? grants : [],
        )),
        user: {
            update: jest.fn().mockResolvedValue(updatedUser as never),
            findUnique: jest.fn().mockResolvedValue(updatedUser as never),
        },
        userSession: { updateMany: jest.fn().mockResolvedValue({ count: 1 } as never) },
        userRole: {
            deleteMany: jest.fn().mockResolvedValue({ count: 1 } as never),
            createMany: jest.fn().mockResolvedValue({ count: 1 } as never),
        },
        userBranch: {
            deleteMany: jest.fn().mockResolvedValue({ count: 0 } as never),
            createMany: jest.fn().mockResolvedValue({ count: 0 } as never),
        },
        oAuthAuthorizationCode: {
            // Lectura previa sin bloqueo: ¿hay un código sin canjear vigente?
            findFirst: jest.fn().mockResolvedValue((pending.code ? { id: 1 } : null) as never),
            updateMany: jest.fn().mockResolvedValue({ count: 1 } as never),
        },
        oAuthPreAuthorization: {
            findFirst: jest.fn().mockResolvedValue((pending.preAuth ? { id: 1 } : null) as never),
            updateMany: jest.fn().mockResolvedValue({ count: 0 } as never),
        },
        oAuthGrant: {
            findFirst: jest.fn().mockResolvedValue((grants.length > 0 ? { id: grants[0].id } : null) as never),
            updateMany: jest.fn().mockResolvedValue({ count: grants.length } as never),
        },
        dotDecisionProposal: { findMany: jest.fn().mockResolvedValue([] as never), updateMany: jest.fn() },
        auditLog: { create: jest.fn().mockResolvedValue({} as never) },
    };
}
type Tx = ReturnType<typeof makeTx>;

function useTx(tx: Tx) {
    jest.spyOn(prisma, '$transaction').mockImplementation((async (fn: (client: Tx) => Promise<unknown>) => fn(tx)) as never);
}

function existingUser(over: Record<string, unknown> = {}) {
    jest.spyOn(prisma.user, 'findFirst').mockResolvedValue({
        id: 7,
        roleId: 2,
        branchId: null,
        accountType: 'INTERNAL',
        employee: { id: 4 },
        role: { id: 2, name: 'ADMIN' },
        userRoles: [{ role: { id: 2, name: 'ADMIN' } }, { role: { id: 5, name: 'GERENTE' } }],
        allowedBranches: [],
        ...over,
    } as never);
    jest.spyOn(prisma.role, 'findMany').mockResolvedValue([
        { id: 2, companyId: 1, name: 'ADMIN' },
        { id: 5, companyId: 1, name: 'GERENTE' },
        { id: 6, companyId: 1, name: 'CAJERO' },
    ] as never);
}

function expectRevoked(tx: Tx, detalle: string) {
    // La revocación corre antes de tocar la fila User (orden de bloqueos del canje).
    expect(tx.oAuthAuthorizationCode.updateMany.mock.invocationCallOrder[0])
        .toBeLessThan(tx.user.update.mock.invocationCallOrder[0]);
    expect(tx.oAuthGrant.updateMany).toHaveBeenCalledTimes(1);
    expect(tx.oAuthGrant.updateMany).toHaveBeenCalledWith({
        where: { userId: 7, revokedAt: null },
        data: { revokedAt: expect.any(Date), revokedReason: 'SEGURIDAD' },
    });
    expect(tx.oAuthAuthorizationCode.updateMany).toHaveBeenCalledWith({
        where: { userId: 7, usedAt: null },
        data: { usedAt: expect.any(Date) },
    });
    const dotAudits = tx.auditLog.create.mock.calls
        .map(([arg]) => (arg as { data: Record<string, unknown> }).data)
        .filter(data => data.action === 'DOT_REVOKED');
    expect(dotAudits).toHaveLength(1);
    expect(dotAudits[0]).toMatchObject({
        action: 'DOT_REVOKED',
        userId: 7,
        companyId: 1,
        details: expect.objectContaining({ via: 'sistema', detalle }),
    });
}

function expectNotRevoked(tx: Tx) {
    expect(tx.oAuthGrant.updateMany).not.toHaveBeenCalled();
    expect(tx.oAuthAuthorizationCode.updateMany).not.toHaveBeenCalled();
    expect(tx.auditLog.create.mock.calls.some(([arg]) => (arg as { data: { action: string } }).data.action === 'DOT_REVOKED')).toBe(false);
}

describe('revokeDotGrantsForUser', () => {
    it('quema códigos, revoca familias y escribe un AuditLog por familia', async () => {
        const tx = makeTx([
            { id: 31, familyId: 'f-1', companyId: 1, userId: 7 },
            { id: 32, familyId: 'f-2', companyId: 1, userId: 7 },
        ]);
        const count = await revokeDotGrantsForUser(7, 'CAMBIO_ROL', tx as never);
        expect(count).toBe(2);
        const sql = tx.$queryRaw.mock.calls.map(([q]) => ('strings' in (q as object) ? (q as { strings: readonly string[] }).strings : (q as TemplateStringsArray)).join('?'));
        expect(sql[0]).toMatch(/FROM `Company` WHERE id = \? FOR UPDATE/);
        expect(sql[1]).toMatch(/FROM `OAuthGrant`\s+WHERE userId = \? AND revokedAt IS NULL FOR UPDATE/);
        expect(tx.$queryRaw.mock.calls[1].slice(1)).toEqual([7]);
        expect(tx.auditLog.create).toHaveBeenCalledTimes(2);
        expect(tx.auditLog.create).toHaveBeenCalledWith({
            data: {
                companyId: 1, userId: 7, entityType: 'OAuthGrant', entityId: 32, action: 'DOT_REVOKED',
                details: { via: 'sistema', detalle: 'CAMBIO_ROL', familyId: 'f-2' },
            },
        });
        // Bloquea la empresa, luego quema los códigos y después lee las familias con bloqueo.
        // Tras revocar las familias, lee con bloqueo las propuestas abiertas de esas familias.
        expect(sql[2]).toMatch(/FROM `DotDecisionProposal`[\s\S]*status = 'PENDING_CONFIRMATION'[\s\S]*FOR UPDATE/);
        expect(tx.$queryRaw.mock.calls[2][0]).toMatchObject({ values: ['f-1', 'f-2'] });
        expect(tx.$queryRaw).toHaveBeenCalledTimes(3);
        expect(tx.$queryRaw.mock.invocationCallOrder[2])
            .toBeLessThan(tx.auditLog.create.mock.invocationCallOrder[0]);
        expect(tx.$queryRaw.mock.invocationCallOrder[0])
            .toBeLessThan(tx.oAuthAuthorizationCode.updateMany.mock.invocationCallOrder[0]);
        expect(tx.oAuthAuthorizationCode.updateMany.mock.invocationCallOrder[0])
            .toBeLessThan(tx.$queryRaw.mock.invocationCallOrder[1]);
        expect(tx.$queryRaw.mock.invocationCallOrder[1])
            .toBeLessThan(tx.oAuthGrant.updateMany.mock.invocationCallOrder[0]);
    });

    it('sin familias activas pero con un código pendiente: no escribe auditoría pero quema los códigos', async () => {
        const tx = makeTx([], { code: true });
        tx.oAuthGrant.updateMany.mockResolvedValue({ count: 0 } as never);
        await expect(revokeDotGrantsForUser(7, 'CAMBIO_ROL', tx as never)).resolves.toBe(0);
        expect(tx.oAuthAuthorizationCode.updateMany).toHaveBeenCalled();
        expect(tx.oAuthPreAuthorization.updateMany).toHaveBeenCalled();
        expect(tx.auditLog.create).not.toHaveBeenCalled();
    });

    it('sin familia, código ni pre-autorización: devuelve 0 sin candado ni escrituras', async () => {
        const tx = makeTx([]);
        await expect(revokeDotGrantsForUser(7, 'CAMBIO_CONTRASENA', tx as never)).resolves.toBe(0);
        expect(tx.$queryRaw).not.toHaveBeenCalled();
        expect(tx.oAuthAuthorizationCode.updateMany).not.toHaveBeenCalled();
        expect(tx.oAuthPreAuthorization.updateMany).not.toHaveBeenCalled();
        expect(tx.oAuthGrant.updateMany).not.toHaveBeenCalled();
        expect(tx.auditLog.create).not.toHaveBeenCalled();
    });
});

describe('ganchos de revocación dot', () => {
    it('changePassword revoca', async () => {
        jest.spyOn(prisma.user, 'findUnique').mockResolvedValue({
            id: 7, companyId: 1, password: bcrypt.hashSync(OLD_PASSWORD, 4),
        } as never);
        const tx = makeTx();
        useTx(tx);

        await AuthService.changePassword(7, OLD_PASSWORD, NEW_PASSWORD);

        expectRevoked(tx, 'CAMBIO_CONTRASENA');
    });

    it('update INACTIVE → USUARIO_DESACTIVADO', async () => {
        existingUser();
        const tx = makeTx();
        useTx(tx);
        await UserService.update(7, 1, { status: 'INACTIVE' }, ['ADMIN'], 1);
        expectRevoked(tx, 'USUARIO_DESACTIVADO');
    });

    it('update con password → CAMBIO_CONTRASENA', async () => {
        existingUser();
        const tx = makeTx();
        useTx(tx);
        await UserService.update(7, 1, { password: NEW_PASSWORD }, ['ADMIN'], 1);
        expectRevoked(tx, 'CAMBIO_CONTRASENA');
    });

    it('update INACTIVE con password revoca una sola vez como USUARIO_DESACTIVADO', async () => {
        existingUser();
        const tx = makeTx();
        useTx(tx);
        await UserService.update(7, 1, { status: 'INACTIVE', password: NEW_PASSWORD, roleId: 6 }, ['ADMIN'], 1);
        expectRevoked(tx, 'USUARIO_DESACTIVADO');
    });

    it('con roleIds distintos → CAMBIO_ROL', async () => {
        existingUser();
        const tx = makeTx();
        useTx(tx);
        await UserService.update(7, 1, { name: 'Ana', roleIds: [2, 6] }, ['ADMIN'], 1);
        expectRevoked(tx, 'CAMBIO_ROL');
    });

    it('con roleId distinto → CAMBIO_ROL', async () => {
        existingUser();
        const tx = makeTx();
        useTx(tx);
        await UserService.update(7, 1, { roleId: 6 }, ['ADMIN'], 1);
        expectRevoked(tx, 'CAMBIO_ROL');
    });

    it('roleId cambia a uno que ya estaba en userRoles → CAMBIO_ROL', async () => {
        existingUser();
        const tx = makeTx();
        useTx(tx);
        await UserService.update(7, 1, { roleId: 5 }, ['ADMIN'], 1);
        expectRevoked(tx, 'CAMBIO_ROL');
    });

    it('roleIds iguales en otro orden y roleId igual → no revoca', async () => {
        existingUser();
        const tx = makeTx();
        useTx(tx);
        await UserService.update(7, 1, { name: 'Ana', roleId: 2, roleIds: [5, 2] }, ['ADMIN'], 1);
        expectNotRevoked(tx);
    });

    it('roleIds vacío no cambia roles → no revoca', async () => {
        existingUser();
        const tx = makeTx();
        useTx(tx);
        await UserService.update(7, 1, { name: 'Ana', roleIds: [] }, ['ADMIN'], 1);
        expectNotRevoked(tx);
    });

    it('solo nombre → no revoca', async () => {
        existingUser();
        const tx = makeTx();
        useTx(tx);
        await UserService.update(7, 1, { name: 'Ana María' }, ['ADMIN'], 1);
        expectNotRevoked(tx);
    });

    it('status ACTIVE → no revoca', async () => {
        existingUser();
        const tx = makeTx();
        useTx(tx);
        await UserService.update(7, 1, { status: 'ACTIVE' }, ['ADMIN'], 1);
        expectNotRevoked(tx);
    });

    it('terminación de empleado → USUARIO_DESACTIVADO', async () => {
        jest.spyOn(prisma.employee, 'findFirst').mockResolvedValue({
            id: 8, companyId: 1, userId: 7, employeeCode: 'EMP-7', legalName: 'Ana Pérez',
            status: 'ACTIVE', hireDate: new Date('2025-01-01T00:00:00Z'), terminationDate: null,
        } as never);
        const tx = Object.assign(makeTx(), {
            employee: { updateMany: jest.fn().mockResolvedValue({ count: 1 } as never) },
            employeeBranchAssignment: {
                findFirst: jest.fn().mockResolvedValue(null as never),
                updateMany: jest.fn().mockResolvedValue({ count: 1 } as never),
            },
            employmentContract: {
                findFirst: jest.fn().mockResolvedValue(null as never),
                updateMany: jest.fn().mockResolvedValue({ count: 1 } as never),
            },
            biometricProfile: {
                findFirst: jest.fn().mockResolvedValue(null as never),
                updateMany: jest.fn().mockResolvedValue({ count: 0 } as never),
            },
            payrollCoverageClaim: { findFirst: jest.fn().mockResolvedValue(null as never) },
        });
        const userUpdateMany = jest.fn().mockResolvedValue({ count: 1 } as never);
        Object.assign(tx.user, { updateMany: userUpdateMany });
        useTx(tx);

        await HrEmployeeService.setStatus(8, 1, 'TERMINATED', '2026-07-13', 'Baja', 3);

        expect(tx.oAuthGrant.updateMany).toHaveBeenCalledWith({
            where: { userId: 7, revokedAt: null },
            data: { revokedAt: expect.any(Date), revokedReason: 'SEGURIDAD' },
        });
        expect(tx.oAuthAuthorizationCode.updateMany).toHaveBeenCalledWith({
            where: { userId: 7, usedAt: null },
            data: { usedAt: expect.any(Date) },
        });
        expect(tx.auditLog.create).toHaveBeenCalledWith(expect.objectContaining({
            data: expect.objectContaining({ action: 'DOT_REVOKED', userId: 7, details: expect.objectContaining({ via: 'sistema', detalle: 'USUARIO_DESACTIVADO' }) }),
        }));
        expect(tx.oAuthGrant.updateMany.mock.invocationCallOrder[0])
            .toBeLessThan(userUpdateMany.mock.invocationCallOrder[0]);
    });

    it('delete → USUARIO_DESACTIVADO', async () => {
        existingUser();
        const tx = makeTx();
        useTx(tx);
        await UserService.delete(7, 1, ['ADMIN'], 1);
        expectRevoked(tx, 'USUARIO_DESACTIVADO');
    });
});
