import express from 'express';
import jwt from 'jsonwebtoken';
import request from 'supertest';
import { beforeAll, describe, expect, it, jest } from '@jest/globals';
import prisma from '../../utils/prisma';
import { auth } from '../../middlewares/auth';
import { SessionService } from '../../services/session.service';
import { buildAuthContext, type AuthContextResult } from '../../services/auth-context.service';

beforeAll(() => {
    process.env.JWT_SECRET = 'test-secret-auth-context-parity';
});

const DAY = 86_400_000;
// Fecha fija: el sello incluye passwordChangedAt y no debe variar entre fixtures.
const CHANGED_AT = new Date(Date.now() - 5 * DAY);

function userRow(over: Record<string, unknown> = {}) {
    return {
        id: 7,
        branchId: null,
        companyId: 3,
        password: '$2a$12$hash-de-prueba',
        role: { name: 'ADMIN', permissions: [{ name: 'orders.read' }] },
        userRoles: [],
        status: 'ACTIVE',
        accountType: 'INTERNAL',
        employee: { id: 41 },
        mustChangePassword: false,
        passwordChangedAt: CHANGED_AT,
        company: { active: true, settings: [{ value: 'America/Mexico_City' }] },
        branch: null,
        allowedBranches: [],
        ...over,
    };
}

const fixtures: Array<[string, ReturnType<typeof userRow> | null]> = [
    ['ADMIN', userRow()],
    ['SUPERADMIN con empresa inactiva', userRow({
        role: { name: 'SUPERADMIN', permissions: [] },
        company: { active: false, settings: [] },
    })],
    ['CAJERO con sucursal', userRow({
        branchId: 12,
        role: { name: 'CAJERO', permissions: [{ name: 'cash.open' }] },
        userRoles: [{ role: { name: 'MESERO', permissions: [{ name: 'orders.create' }] } }],
        employee: null,
        accountType: 'EXTERNAL',
        branch: { status: 'ACTIVE', timezone: 'America/Monterrey' },
        allowedBranches: [{ branchId: 12 }],
    })],
    ['usuario inexistente', null],
    ['usuario inactivo', userRow({ status: 'INACTIVE' })],
    ['sin empresa', userRow({ companyId: null, company: null })],
    ['empresa inactiva', userRow({ company: { active: false, settings: [] } })],
    ['sucursal inactiva', userRow({
        branchId: 12,
        role: { name: 'CAJERO', permissions: [] },
        branch: { status: 'INACTIVE', timezone: null },
    })],
    ['sucursal no permitida', userRow({
        branchId: 12,
        role: { name: 'CAJERO', permissions: [] },
        branch: { status: 'ACTIVE', timezone: null },
        allowedBranches: [{ branchId: 13 }],
    })],
    ['contraseña vencida', userRow({ passwordChangedAt: new Date(Date.now() - 400 * DAY) })],
    ['cambio de contraseña obligatorio', userRow({ mustChangePassword: true })],
    ['SUPERADMIN heredado por userRoles se filtra', userRow({
        userRoles: [{ role: { name: 'SUPERADMIN', permissions: [{ name: 'platform.all' }] } }],
    })],
];

const app = express();
app.use(auth);
const echo = (req: express.Request, res: express.Response) => { res.json({ user: req.user }); };
app.get('/api/orders', echo);
app.get('/api/auth/me', echo);

const bearer = () => `Bearer ${jwt.sign({ userId: 7, role: 'ADMIN' }, process.env.JWT_SECRET!, { algorithm: 'HS256' })}`;

function mockDb(row: ReturnType<typeof userRow> | null) {
    jest.spyOn(SessionService, 'isValid').mockResolvedValue(true);
    jest.spyOn(SessionService, 'deviceOf').mockResolvedValue(null);
    jest.spyOn(prisma.user, 'findUnique').mockResolvedValue(row as never);
    jest.spyOn(prisma.setting, 'findFirst').mockResolvedValue(null);
    // El middleware registra con console.error al usuario sin empresa.
    jest.spyOn(console, 'error').mockImplementation(() => undefined);
}

const reasonByMessage: Array<[RegExp, string]> = [
    [/no encontrado o inactivo/, 'USER_NOT_FOUND_OR_INACTIVE'],
    [/no está asociado a una empresa/, 'NO_COMPANY'],
    [/Empresa o sucursal inactiva/, 'COMPANY_OR_BRANCH_INACTIVE'],
    [/no está permitida/, 'BRANCH_NOT_ALLOWED'],
];

function expectSameUser(result: AuthContextResult, middlewareUser: Record<string, unknown>) {
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    const { roleObj: _roleObj, ...expected } = middlewareUser;
    const picked = Object.fromEntries(Object.keys(expected).map(key => [key, (result.ctx as unknown as Record<string, unknown>)[key]]));
    expect(picked).toEqual(expected);
    // Campos que el middleware deja como undefined no aparecen en el JSON; deben coincidir también.
    for (const key of ['branchId', 'employeeId'] as const) {
        if (!(key in expected)) expect(result.ctx[key]).toBeUndefined();
    }
}

describe('buildAuthContext replica el middleware auth', () => {
    it.each(fixtures)('paridad: %s', async (_caso, row) => {
        mockDb(row);
        const res = await request(app).get('/api/orders').set('Authorization', bearer());
        mockDb(row);
        const result = await buildAuthContext(7);

        if (res.status === 200) {
            expectSameUser(result, res.body.user);
            expect(result.ok && result.ctx.passwordChangeRequired).toBe(false);
            return;
        }
        if (res.status === 403 && res.body.code === 'PASSWORD_CHANGE_REQUIRED') {
            // El middleware fija req.user antes de la compuerta de contraseña; en la ruta
            // permitida /api/auth/me deja pasar y se compara el contexto completo.
            expect(result.ok && result.ctx.passwordChangeRequired).toBe(true);
            mockDb(row);
            const me = await request(app).get('/api/auth/me').set('Authorization', bearer()).expect(200);
            expectSameUser(result, me.body.user);
            return;
        }
        expect([401, 403]).toContain(res.status);
        const match = reasonByMessage.find(([pattern]) => pattern.test(res.body.message));
        expect(match).toBeDefined();
        expect(result).toEqual({ ok: false, reason: match![1] });
    });

    it('SUPERADMIN con empresa inactiva da ok con companyActive false', async () => {
        mockDb(fixtures[1][1]);
        const result = await buildAuthContext(7);
        expect(result.ok && result.ctx.companyActive).toBe(false);
        mockDb(fixtures[0][1]);
        const admin = await buildAuthContext(7);
        expect(admin.ok && admin.ctx.companyActive).toBe(true);
    });

    it('respeta los días de caducidad configurados por empresa', async () => {
        const row = userRow({ passwordChangedAt: new Date(Date.now() - 10 * DAY) });
        mockDb(row);
        jest.spyOn(prisma.setting, 'findFirst').mockResolvedValue({ value: '7' } as never);
        const result = await buildAuthContext(7);
        expect(result.ok && result.ctx.passwordChangeRequired).toBe(true);
    });

    it('nunca expone el hash de contraseña', async () => {
        mockDb(userRow());
        const result = await buildAuthContext(7);
        expect(JSON.stringify(result)).not.toContain('hash-de-prueba');
        expect(result.ok && 'password' in result.ctx).toBe(false);
    });

    it('authStamp cambia con el hash de contraseña o un rol y es estable si no cambian', async () => {
        const stampOf = async (row: ReturnType<typeof userRow>) => {
            mockDb(row);
            const result = await buildAuthContext(7);
            if (!result.ok) throw new Error('se esperaba ok');
            return result.ctx.authStamp;
        };
        const base = await stampOf(userRow());
        expect(base).toMatch(/^[0-9a-f]{64}$/);
        expect(await stampOf(userRow())).toBe(base);
        // Otro tiempo de login o permisos distintos no cambian el sello.
        expect(await stampOf(userRow({ role: { name: 'ADMIN', permissions: [] } }))).toBe(base);
        expect(await stampOf(userRow({ password: '$2a$12$otro-hash' }))).not.toBe(base);
        expect(await stampOf(userRow({ passwordChangedAt: new Date(Date.now() - 6 * DAY) }))).not.toBe(base);
        expect(await stampOf(userRow({ userRoles: [{ role: { name: 'MESERO', permissions: [] } }] }))).not.toBe(base);
        expect(await stampOf(userRow({ role: { name: 'GERENTE', permissions: [] } }))).not.toBe(base);
        expect(await stampOf(userRow({ companyId: 4 }))).not.toBe(base);
    });

    it('authStamp no depende del orden de los roles', async () => {
        const stampOf = async (row: ReturnType<typeof userRow>) => {
            mockDb(row);
            const result = await buildAuthContext(7);
            if (!result.ok) throw new Error('se esperaba ok');
            return result.ctx.authStamp;
        };
        const a = await stampOf(userRow({
            userRoles: [{ role: { name: 'MESERO', permissions: [] } }, { role: { name: 'CAJERO', permissions: [] } }],
        }));
        const b = await stampOf(userRow({
            userRoles: [{ role: { name: 'CAJERO', permissions: [] } }, { role: { name: 'MESERO', permissions: [] } }],
        }));
        expect(a).toBe(b);
    });

    it('propaga los errores de BD', async () => {
        jest.spyOn(prisma.user, 'findUnique').mockRejectedValue(new Error('db caída'));
        await expect(buildAuthContext(7)).rejects.toThrow('db caída');
    });
});
