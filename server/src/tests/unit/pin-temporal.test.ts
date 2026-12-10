import bcrypt from 'bcryptjs';
import express, { type NextFunction, type Request, type Response } from 'express';
import jwt from 'jsonwebtoken';
import request from 'supertest';
import { afterEach, beforeAll, beforeEach, describe, expect, it, jest } from '@jest/globals';
import prisma from '../../utils/prisma';
import { auth, requireRole } from '../../middlewares/auth';
import { ADMINS } from '../../constants/roles';
import { PinService } from '../../services/pin.service';
import { AuthService } from '../../services/auth.service';
import { SessionService } from '../../services/session.service';
import { OperationalDeviceService } from '../../services/operational-device.service';
import { loginAttemptService } from '../../services/login-attempt.service';
import { UserController } from '../../controllers/user.controller';
import { AuthController } from '../../controllers/auth.controller';
import { UserService } from '../../services/user.service';
import { isCredentialBearingPath } from '../../middlewares/idempotency';

const TEMP = '2580';
const NEW_PIN = '7391';
let tempHash: string;

beforeAll(async () => {
    process.env.JWT_SECRET = 'test-secret-pin-temporal';
    tempHash = await bcrypt.hash(TEMP, 4);
});
afterEach(() => {
    jest.restoreAllMocks();
});

type Tx = {
    user: { update: jest.Mock };
    loginAttempt: { deleteMany: jest.Mock };
    auditLog: { create: jest.Mock };
};

function mockTx(): Tx {
    const tx: Tx = {
        user: { update: jest.fn(async (_a: unknown) => ({})) },
        loginAttempt: { deleteMany: jest.fn(async (_a: unknown) => ({ count: 1 })) },
        auditLog: { create: jest.fn(async (_a: unknown) => ({})) },
    };
    jest.spyOn(prisma, '$transaction').mockImplementation((async (cb: (t: unknown) => unknown) => cb(tx)) as never);
    return tx;
}

const staff = (role: string, extra: string[] = [], over: Record<string, unknown> = {}) => ({
    id: 21, companyId: 5, status: 'ACTIVE',
    role: { name: role }, userRoles: extra.map((name) => ({ role: { name } })), ...over,
});

describe('PinService.setTemporaryPin (admin assigns)', () => {
    const input = (over: Record<string, unknown> = {}) => ({
        targetUserId: 21, companyId: 5, actorUserId: 1, pin: TEMP, ...over,
    });

    it('stores a bcrypt hash, sets pinMustChange, clears the per-tablet lockouts and audits the admin', async () => {
        const find = jest.spyOn(prisma.user, 'findFirst').mockResolvedValue(staff('MESERO', ['EMPLEADO']) as never);
        const tx = mockTx();

        await PinService.setTemporaryPin(input());

        expect(find.mock.calls[0][0]).toMatchObject({ where: { id: 21, companyId: 5 } });
        const data = (tx.user.update.mock.calls[0][0] as { where: unknown; data: Record<string, unknown> });
        expect(data.where).toEqual({ id: 21 });
        expect(data.data.pinMustChange).toBe(true);
        expect(String(data.data.pinHash)).toMatch(/^\$2[aby]\$/);
        expect(await bcrypt.compare(TEMP, String(data.data.pinHash))).toBe(true);
        expect(tx.loginAttempt.deleteMany).toHaveBeenCalledWith({
            where: { userId: 21, ipKey: { startsWith: 'device:' } },
        });
        const audit = (tx.auditLog.create.mock.calls[0][0] as { data: Record<string, unknown> }).data;
        expect(audit).toMatchObject({ action: 'PIN_SET_BY_ADMIN', userId: 1, entityId: 21, entityType: 'User', companyId: 5 });
        expect(JSON.stringify([tx.auditLog.create.mock.calls, tx.loginAttempt.deleteMany.mock.calls])).not.toContain(TEMP);
    });

    it.each([
        ['ADMIN', []],
        ['SUPERADMIN', []],
        ['MESERO', ['ADMIN']],
        ['COCINA', []],
        ['EMPLEADO', []],
    ])('refuses role %s %j with 403 and writes nothing', async (role, extra) => {
        jest.spyOn(prisma.user, 'findFirst').mockResolvedValue(staff(role, extra as string[]) as never);
        const tx = jest.spyOn(prisma, '$transaction');
        await expect(PinService.setTemporaryPin(input())).rejects.toMatchObject({ statusCode: 403 });
        expect(tx).not.toHaveBeenCalled();
    });

    it('refuses the admin own account before any lookup', async () => {
        const find = jest.spyOn(prisma.user, 'findFirst');
        await expect(PinService.setTemporaryPin(input({ targetUserId: 1 }))).rejects.toMatchObject({ statusCode: 403 });
        expect(find).not.toHaveBeenCalled();
    });

    it('answers 404 for a user of another company (scoped lookup finds nothing)', async () => {
        jest.spyOn(prisma.user, 'findFirst').mockResolvedValue(null);
        const tx = jest.spyOn(prisma, '$transaction');
        await expect(PinService.setTemporaryPin(input())).rejects.toMatchObject({ statusCode: 404 });
        expect(tx).not.toHaveBeenCalled();
    });

    it('refuses an inactive user', async () => {
        jest.spyOn(prisma.user, 'findFirst').mockResolvedValue(staff('MESERO', [], { status: 'INACTIVE' }) as never);
        await expect(PinService.setTemporaryPin(input())).rejects.toMatchObject({ statusCode: 400 });
    });

    it.each(['1111', '1234', '12a4', '123', '1234567', undefined, 1234])('rejects invalid format %p with 400 before any lookup', async (pin) => {
        const find = jest.spyOn(prisma.user, 'findFirst');
        await expect(PinService.setTemporaryPin(input({ pin }))).rejects.toMatchObject({ statusCode: 400 });
        expect(find).not.toHaveBeenCalled();
    });
});

describe('PUT /users/:id/pin route guard and controller', () => {
    function app(user: Record<string, unknown>) {
        const a = express();
        a.use(express.json());
        a.use((req: Request, _res: Response, next: NextFunction) => {
            req.user = user as never;
            next();
        });
        a.put('/users/:id/pin', requireRole(...ADMINS), UserController.setTemporaryPin);
        a.use((err: { statusCode?: number; message?: string }, _req: Request, res: Response, _next: NextFunction) => {
            res.status(err.statusCode ?? 500).json({ success: false, message: err.message });
        });
        return a;
    }
    const admin = { userId: 1, companyId: 5, role: 'ADMIN', roles: ['ADMIN'], permissions: [] };

    it('lets an ADMIN assign the PIN within the own company and never echoes it', async () => {
        const set = jest.spyOn(PinService, 'setTemporaryPin').mockResolvedValue(undefined);
        const res = await request(app(admin)).put('/users/21/pin').send({ pin: TEMP }).expect(200);
        expect(set).toHaveBeenCalledWith({ targetUserId: 21, companyId: 5, actorUserId: 1, pin: TEMP });
        expect(JSON.stringify(res.body)).not.toContain(TEMP);
    });

    it('rejects non-admin roles with 403', async () => {
        const set = jest.spyOn(PinService, 'setTemporaryPin');
        await request(app({ ...admin, role: 'CAJERO', roles: ['CAJERO'] })).put('/users/21/pin').send({ pin: TEMP }).expect(403);
        expect(set).not.toHaveBeenCalled();
    });

    it('scopes a regular admin to the own company even if the body names another', async () => {
        const set = jest.spyOn(PinService, 'setTemporaryPin').mockResolvedValue(undefined);
        await request(app(admin)).put('/users/21/pin').send({ pin: TEMP, companyId: 99 }).expect(200);
        expect(set.mock.calls[0][0]).toMatchObject({ companyId: 5 });
    });

    it('maps PinError status codes', async () => {
        jest.spyOn(prisma.user, 'findFirst').mockResolvedValue(staff('ADMIN') as never);
        const res = await request(app(admin)).put('/users/21/pin').send({ pin: TEMP }).expect(403);
        expect(res.body.message).toMatch(/PIN/);
    });

    it('is a credential-bearing path for idempotency (never stored nor replayed)', () => {
        expect(isCredentialBearingPath('/api/users/21/pin')).toBe(true);
        expect(isCredentialBearingPath('/api/users/21')).toBe(false);
    });
});

describe('UserService.getAll hasPin', () => {
    it('exposes hasPin and never the hash', async () => {
        jest.spyOn(prisma.user, 'findMany').mockResolvedValue([
            { id: 1, name: 'A', pinHash: '$2b$x', pinMustChange: true, pinUpdatedAt: new Date() },
            { id: 2, name: 'B', pinHash: null, pinMustChange: false, pinUpdatedAt: null },
            { id: 3, name: 'C', pinHash: '$2b$x', pinMustChange: true, pinUpdatedAt: new Date(Date.now() - 49 * 3600e3) },
        ] as never);
        const rows = await UserService.getAll(5) as Array<Record<string, unknown>>;
        expect(rows[0]).toMatchObject({ id: 1, hasPin: true, pinMustChange: true, pinTemporaryExpired: false });
        expect(rows[1]).toMatchObject({ id: 2, hasPin: false, pinTemporaryExpired: false });
        expect(rows[2]).toMatchObject({ id: 3, pinTemporaryExpired: true });
        expect(rows.every((row) => !('pinUpdatedAt' in row))).toBe(true);
        expect(rows.every((row) => !('pinHash' in row))).toBe(true);
    });
});

describe('AuthService.pinLogin pinMustChange flag', () => {
    const waiter = (over: Record<string, unknown> = {}) => ({
        id: 21, companyId: 5, branchId: 1, name: 'Ana', email: 'a@x.co', username: 'ana', color: null,
        accountType: 'INTERNAL', status: 'ACTIVE', pinHash: tempHash, passwordChangedAt: null, mustChangePassword: false,
        pinMustChange: false, pinUpdatedAt: new Date(),
        role: { id: 3, name: 'MESERO', permissions: [] }, userRoles: [],
        company: { id: 5, name: 'Co', ruc: '1', active: true }, branch: { status: 'ACTIVE' },
        allowedBranches: [], employee: null, ...over,
    });

    function mockLogin(user: unknown) {
        jest.spyOn(OperationalDeviceService, 'resolveActive').mockResolvedValue({
            id: 7, companyId: 5, branchId: 1, type: 'SERVICE_TABLET', status: 'ACTIVE', kitchenUserId: null,
        } as never);
        jest.spyOn(prisma.user, 'findUnique').mockResolvedValue(user as never);
        jest.spyOn(prisma, '$transaction').mockImplementation((async (cb: (tx: unknown) => unknown) => cb({
            userSession: { create: jest.fn(async (a: { data: Record<string, unknown> }) => ({ id: 1, device: a.data.device })) },
            auditLog: { create: jest.fn(async () => ({})) },
            $queryRaw: jest.fn(async () => [{ status: 'ACTIVE' }]),
        })) as never);
        jest.spyOn(prisma.setting, 'findFirst').mockResolvedValue(null);
        jest.spyOn(prisma.loginAttempt, 'findMany').mockResolvedValue([]);
        jest.spyOn(loginAttemptService, 'recordSuccess').mockResolvedValue(undefined);
        jest.spyOn(loginAttemptService, 'assertAllowed').mockResolvedValue(undefined);
    }

    it.each([true, false])('returns pinMustChange=%s', async (flag) => {
        mockLogin(waiter({ pinMustChange: flag }));
        const result = await AuthService.pinLogin({ deviceToken: 'tok', userId: 21, pin: TEMP });
        expect(result.pinMustChange).toBe(flag);
        expect(result.token).toBeTruthy();
    });

    it('rejects an unused temporary PIN older than 48 h with the generic error', async () => {
        mockLogin(waiter({ pinMustChange: true, pinUpdatedAt: new Date(Date.now() - 49 * 60 * 60 * 1000) }));
        const failure = jest.spyOn(loginAttemptService, 'recordFailure').mockResolvedValue(undefined);
        await expect(AuthService.pinLogin({ deviceToken: 'tok', userId: 21, pin: TEMP }))
            .rejects.toThrow('Credenciales inválidas');
        expect(failure).toHaveBeenCalled();
    });

    it('an old personal PIN (no pending change) never expires', async () => {
        mockLogin(waiter({ pinMustChange: false, pinUpdatedAt: new Date('2020-01-01') }));
        const result = await AuthService.pinLogin({ deviceToken: 'tok', userId: 21, pin: TEMP });
        expect(result.token).toBeTruthy();
    });
});

describe('PinService.pinRoleProblem', () => {
    it('names the saved role that blocks the PIN', () => {
        expect(PinService.pinRoleProblem(['COCINA', 'CHEF', 'EMPLEADO']))
            .toBe('El rol COCINA no puede usar PIN de tablet. Quítalo y guarda los cambios.');
    });
    it('asks for a saved PIN role when only EMPLEADO is stored', () => {
        expect(PinService.pinRoleProblem(['EMPLEADO', 'EMPLEADO']))
            .toBe('Para usar PIN de tablet necesita un rol guardado: MESERO, CAJERO, HOST, BODEGA, CHEF.');
    });
});

describe('PinService.temporaryPinExpired', () => {
    const now = Date.UTC(2026, 11, 10);
    it.each([
        [{ pinMustChange: false, pinUpdatedAt: null }, false],
        [{ pinMustChange: true, pinUpdatedAt: new Date(now - 47 * 3600e3) }, false],
        [{ pinMustChange: true, pinUpdatedAt: new Date(now - 49 * 3600e3) }, true],
        [{ pinMustChange: true, pinUpdatedAt: null }, true],
    ])('%o -> %s', (user, expected) => {
        expect(PinService.temporaryPinExpired(user, now)).toBe(expected);
    });
});

describe('auth middleware PIN_CHANGE_REQUIRED gate', () => {
    const app = express();
    app.use(auth);
    const ok = (_req: Request, res: Response) => { res.json({ ok: true }); };
    app.get('/api/orders', ok);
    app.post('/api/orders', ok);
    app.get('/api/auth/me', ok);
    app.get('/api/auth/me/discount-limit', ok);
    app.post('/api/auth/logout', ok);
    app.put('/api/auth/me/pin', ok);
    app.get('/api/auth/me/pin', ok);

    const bearer = () => `Bearer ${jwt.sign({ userId: 21, role: 'MESERO' }, process.env.JWT_SECRET!, { algorithm: 'HS256' })}`;
    const userRow = (over: Record<string, unknown> = {}) => ({
        id: 21, branchId: 1, companyId: 5, status: 'ACTIVE', accountType: 'INTERNAL',
        role: { name: 'MESERO', permissions: [] }, userRoles: [], employee: null,
        mustChangePassword: false, passwordChangedAt: new Date(), pinMustChange: true,
        company: { active: true, settings: [] }, branch: { status: 'ACTIVE', timezone: null },
        allowedBranches: [], ...over,
    });
    function setup(device: string | Error, user = userRow()) {
        jest.spyOn(SessionService, 'isValid').mockResolvedValue(true);
        jest.spyOn(prisma.user, 'findUnique').mockResolvedValue(user as never);
        jest.spyOn(prisma.setting, 'findFirst').mockResolvedValue(null);
        const find = jest.spyOn(prisma.userSession, 'findUnique');
        if (device instanceof Error) find.mockRejectedValue(device);
        else find.mockResolvedValue({ device } as never);
    }

    it.each([
        ['get', '/api/orders'],
        ['post', '/api/orders'],
        ['get', '/api/auth/me/discount-limit'],
        ['get', '/api/auth/me/pin'],
    ] as const)('blocks %s %s for a device session with a temporary PIN', async (method, url) => {
        setup('op-device:7');
        const res = await request(app)[method](url).set('Authorization', bearer()).expect(403);
        expect(res.body).toMatchObject({ code: 'PIN_CHANGE_REQUIRED', message: 'Debe crear su PIN antes de continuar' });
    });

    it.each([
        ['get', '/api/auth/me'],
        ['post', '/api/auth/logout'],
        ['put', '/api/auth/me/pin'],
        ['put', '/api/auth/me/pin/'],
    ] as const)('allows %s %s for that session', async (method, url) => {
        setup('op-device:7');
        await request(app)[method](url).set('Authorization', bearer()).expect(200);
    });

    it('does not gate a password (non-device) session', async () => {
        setup('Windows');
        await request(app).get('/api/orders').set('Authorization', bearer()).expect(200);
    });

    it('fails closed when the session lookup throws', async () => {
        setup(new Error('db down'));
        const res = await request(app).get('/api/orders').set('Authorization', bearer()).expect(403);
        expect(res.body.code).toBe('PIN_CHANGE_REQUIRED');
    });

    it('does not gate when the flag is off', async () => {
        setup('op-device:7', userRow({ pinMustChange: false }));
        await request(app).get('/api/orders').set('Authorization', bearer()).expect(200);
    });

    it('lets PUT /api/auth/me/pin through on a tablet even when the password must change', async () => {
        setup('op-device:7', userRow({ mustChangePassword: true }));
        await request(app).put('/api/auth/me/pin').set('Authorization', bearer()).expect(200);
    });

    it('still keeps the PIN route behind the password gate when there is no temporary PIN', async () => {
        setup('op-device:7', userRow({ mustChangePassword: true, pinMustChange: false }));
        const res = await request(app).put('/api/auth/me/pin').set('Authorization', bearer()).expect(403);
        expect(res.body.code).toBe('PASSWORD_CHANGE_REQUIRED');
    });
});

describe('PinService.replaceTemporaryPin (PUT /auth/me/pin with currentPin)', () => {
    const user = (over: Record<string, unknown> = {}) => ({
        id: 21, companyId: 5, status: 'ACTIVE', pinHash: tempHash, pinMustChange: true,
        role: { name: 'MESERO' }, userRoles: [{ role: { name: 'EMPLEADO' } }], ...over,
    });

    beforeEach(() => {
        jest.spyOn(loginAttemptService, 'assertAllowed').mockResolvedValue(undefined);
        jest.spyOn(loginAttemptService, 'recordFailure').mockResolvedValue(undefined);
        jest.spyOn(loginAttemptService, 'recordSuccess').mockResolvedValue(undefined);
    });

    it('replaces the temporary PIN, clears the flag and counts on the device lockout key', async () => {
        jest.spyOn(prisma.user, 'findUnique').mockResolvedValue(user() as never);
        const tx = mockTx();
        await PinService.replaceTemporaryPin(21, NEW_PIN, TEMP, 'op-device:7');
        const data = (tx.user.update.mock.calls[0][0] as { data: Record<string, unknown> }).data;
        expect(data.pinMustChange).toBe(false);
        expect(await bcrypt.compare(NEW_PIN, String(data.pinHash))).toBe(true);
        expect(loginAttemptService.assertAllowed).toHaveBeenCalledWith(21, 'device:7');
        expect(loginAttemptService.recordSuccess).toHaveBeenCalledWith(21, 'device:7');
        expect(JSON.stringify(tx.auditLog.create.mock.calls)).not.toContain(NEW_PIN);
    });

    it('wrong currentPin records a failure and answers the generic 401', async () => {
        jest.spyOn(prisma.user, 'findUnique').mockResolvedValue(user() as never);
        const tx = jest.spyOn(prisma, '$transaction');
        await expect(PinService.replaceTemporaryPin(21, NEW_PIN, '9468', 'op-device:7'))
            .rejects.toMatchObject({ statusCode: 401, message: 'Credenciales inválidas' });
        expect(loginAttemptService.recordFailure).toHaveBeenCalledWith(21, 'device:7');
        expect(tx).not.toHaveBeenCalled();
    });

    it('rejects a new PIN equal to the temporary one', async () => {
        jest.spyOn(prisma.user, 'findUnique').mockResolvedValue(user() as never);
        const tx = jest.spyOn(prisma, '$transaction');
        await expect(PinService.replaceTemporaryPin(21, TEMP, TEMP, 'op-device:7')).rejects.toMatchObject({ statusCode: 400 });
        expect(tx).not.toHaveBeenCalled();
    });

    it('rejects when there is no pending temporary PIN', async () => {
        jest.spyOn(prisma.user, 'findUnique').mockResolvedValue(user({ pinMustChange: false }) as never);
        await expect(PinService.replaceTemporaryPin(21, NEW_PIN, TEMP, 'op-device:7')).rejects.toMatchObject({ statusCode: 401 });
    });

    it.each([null, 'Windows', 'op-device:x'])('rejects a non-device session tag %p', async (tag) => {
        const find = jest.spyOn(prisma.user, 'findUnique');
        await expect(PinService.replaceTemporaryPin(21, NEW_PIN, TEMP, tag)).rejects.toMatchObject({ statusCode: 401 });
        expect(find).not.toHaveBeenCalled();
    });

    it('answers the generic 401 while the device lockout is active', async () => {
        jest.spyOn(loginAttemptService, 'assertAllowed').mockRejectedValue(new Error('Account temporarily locked. Try again in 5 minutes'));
        await expect(PinService.replaceTemporaryPin(21, NEW_PIN, TEMP, 'op-device:7')).rejects.toMatchObject({ statusCode: 401 });
    });
});

describe('AuthController.setMyPin path selection', () => {
    function call(body: Record<string, unknown>) {
        const json = jest.fn();
        const next = jest.fn();
        const req = { user: { userId: 21 }, body, headers: { authorization: 'Bearer tok' }, ip: '10.0.0.1' } as unknown as Request;
        return { promise: AuthController.setMyPin(req, { json } as unknown as Response, next as never), json, next };
    }

    it('uses currentPin when the flag is set and the session is a device session', async () => {
        jest.spyOn(PinService, 'pinStatus').mockResolvedValue({ hasPin: true, canUsePin: true, pinMustChange: true });
        jest.spyOn(SessionService, 'deviceOf').mockResolvedValue('op-device:7');
        const replace = jest.spyOn(PinService, 'replaceTemporaryPin').mockResolvedValue(undefined);
        const setPin = jest.spyOn(PinService, 'setPin');
        const { promise, json } = call({ pin: NEW_PIN, currentPin: TEMP });
        await promise;
        expect(replace).toHaveBeenCalledWith(21, NEW_PIN, TEMP, 'op-device:7');
        expect(setPin).not.toHaveBeenCalled();
        expect(json).toHaveBeenCalledWith({ success: true, message: 'PIN actualizado' });
    });

    it('a device session with the flag cannot fall back to the password path', async () => {
        jest.spyOn(PinService, 'pinStatus').mockResolvedValue({ hasPin: true, canUsePin: true, pinMustChange: true });
        jest.spyOn(SessionService, 'deviceOf').mockResolvedValue('op-device:7');
        const setPin = jest.spyOn(PinService, 'setPin');
        jest.spyOn(loginAttemptService, 'assertAllowed').mockResolvedValue(undefined);
        const { promise, next } = call({ pin: NEW_PIN, currentPassword: 'Secret-123' });
        await promise;
        expect(setPin).not.toHaveBeenCalled();
        expect(next).toHaveBeenCalledWith({ statusCode: 401, message: 'Credenciales inválidas' });
    });

    it('ignores currentPin on a password session (keeps the password path)', async () => {
        jest.spyOn(PinService, 'pinStatus').mockResolvedValue({ hasPin: true, canUsePin: true, pinMustChange: true });
        jest.spyOn(SessionService, 'deviceOf').mockResolvedValue('Windows');
        const replace = jest.spyOn(PinService, 'replaceTemporaryPin');
        const setPin = jest.spyOn(PinService, 'setPin').mockResolvedValue(undefined);
        const { promise } = call({ pin: NEW_PIN, currentPin: TEMP, currentPassword: 'Secret-123' });
        await promise;
        expect(replace).not.toHaveBeenCalled();
        expect(setPin).toHaveBeenCalledWith(21, NEW_PIN, 'Secret-123', '10.0.0.1');
    });

    it('ignores currentPin without the flag, even on a device session', async () => {
        jest.spyOn(PinService, 'pinStatus').mockResolvedValue({ hasPin: true, canUsePin: true, pinMustChange: false });
        const deviceOf = jest.spyOn(SessionService, 'deviceOf');
        const replace = jest.spyOn(PinService, 'replaceTemporaryPin');
        const setPin = jest.spyOn(PinService, 'setPin').mockResolvedValue(undefined);
        const { promise } = call({ pin: NEW_PIN, currentPin: TEMP });
        await promise;
        expect(deviceOf).not.toHaveBeenCalled();
        expect(replace).not.toHaveBeenCalled();
        expect(setPin).toHaveBeenCalled();
    });

    it('the password path clears the flag', async () => {
        const passwordHash = bcrypt.hashSync('Secret-123', 4);
        jest.spyOn(loginAttemptService, 'assertAllowed').mockResolvedValue(undefined);
        jest.spyOn(loginAttemptService, 'recordSuccess').mockResolvedValue(undefined);
        jest.spyOn(prisma.user, 'findUnique').mockResolvedValue({
            id: 21, companyId: 5, status: 'ACTIVE', password: passwordHash,
            role: { name: 'MESERO' }, userRoles: [],
        } as never);
        const tx = mockTx();
        await PinService.setPin(21, NEW_PIN, 'Secret-123', '10.0.0.1');
        expect((tx.user.update.mock.calls[0][0] as { data: Record<string, unknown> }).data.pinMustChange).toBe(false);
    });
});
