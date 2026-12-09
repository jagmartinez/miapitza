import { Request, Response, NextFunction } from 'express';
import { createHash } from 'node:crypto';
import { AuthService, DeviceAuthError } from '../services/auth.service';
import { PinService, PinError } from '../services/pin.service';
import { SessionService } from '../services/session.service';
import { TwoFactorService } from '../services/twoFactor.service';
import { AuditLogService } from '../services/audit-log.service';
import { getManualDiscountLimit } from '../services/discount-authorization.service';
import prisma from '../utils/prisma';
import {
    isPlatformOperator,
    parseCompanyIdInput,
    resolveActingCompanyId,
    TenantScopeError,
} from '../utils/tenant-scope';

export class AuthController {
    private static extractToken(req: Request): string {
        const authHeader = req.headers.authorization;
        if (authHeader?.startsWith('Bearer ')) {
            return authHeader.slice(7);
        }

        const cookieHeader = req.headers.cookie;
        if (!cookieHeader) return '';

        const cookies = cookieHeader.split(';');
        for (const rawCookie of cookies) {
            const [key, ...valueParts] = rawCookie.trim().split('=');
            if (key === 'auth_token') {
                return decodeURIComponent(valueParts.join('=') || '');
            }
        }

        return '';
    }

    static async me(req: Request, res: Response, next: NextFunction) {
        const user = req.user;
        if (!user) return next({ statusCode: 401, message: 'Sesión inválida' });
        try {
            // req.user is set by auth middleware. PIN status is a DB read: its failure is not an auth failure.
            const { hasPin, canUsePin, pinMustChange } = await PinService.pinStatus(user.userId);
            res.json({
                success: true,
                data: { ...user, hasPin, canUsePin, pinMustChange }
            });
        } catch (error) {
            next(error);
        }
    }

    /** GET /auth/me/discount-limit -- the caller's own manual-discount limit (% of subtotal). */
    static async myDiscountLimit(req: Request, res: Response, next: NextFunction) {
        try {
            if (!req.user) return next({ statusCode: 401, message: 'No autenticado' });
            const limitPercent = await getManualDiscountLimit(req.user);
            res.json({ success: true, data: { limitPercent } });
        } catch (error) {
            next(error);
        }
    }

    static async register(req: Request, res: Response, next: NextFunction) {
        try {
            const { name, email, username, password, roleId, branchId, companyId } = req.body;
            const requestUser = req.user;
            if (!requestUser) {
                return next({ statusCode: 401, message: 'No autenticado' });
            }
            // Input validation
            if (!name || typeof name !== 'string' || name.length > 100) {
                return next({ statusCode: 400, message: 'Nombre válido requerido (máx. 100 caracteres)' });
            }
            if (!email || typeof email !== 'string' || !email.includes('@')) {
                return next({ statusCode: 400, message: 'Email válido requerido' });
            }
            if (!username || typeof username !== 'string' || username.length < 3 || username.length > 50) {
                return next({ statusCode: 400, message: 'El usuario debe tener entre 3 y 50 caracteres' });
            }
            if (!password || typeof password !== 'string') {
                return next({ statusCode: 400, message: 'Contraseña requerida' });
            }
            if (!roleId || typeof roleId !== 'number') {
                return next({ statusCode: 400, message: 'roleId válido requerido' });
            }
            const requestedCompanyId = parseCompanyIdInput(companyId);
            const resolvedCompanyId = await resolveActingCompanyId(
                requestUser,
                requestedCompanyId,
                { requireActiveTarget: true },
            );
            if (!resolvedCompanyId || typeof resolvedCompanyId !== 'number') {
                return next({ statusCode: 400, message: 'companyId válido requerido' });
            }
            const canAssignGlobalRoles = isPlatformOperator(requestUser);
            // Only pass allowed fields — prevent mass assignment
            const user = await AuthService.register({
                name,
                email,
                username,
                password,
                roleId,
                branchId,
                companyId: resolvedCompanyId
            }, canAssignGlobalRoles);
            res.status(201).json({
                success: true,
                message: 'Usuario registrado exitosamente',
                data: user
            });
        } catch (error) {
            next(error instanceof TenantScopeError
                ? error
                : { statusCode: 400, message: error instanceof Error ? error.message : 'Error desconocido' });
        }
    }

    static async login(req: Request, res: Response, next: NextFunction) {
        try {
            const { username, password, twoFactorCode } = req.body;

            if (!username || !password || typeof username !== 'string' || typeof password !== 'string') {
                return next({ statusCode: 400, message: 'Usuario y contraseña son requeridos' });
            }
            // Prevent DoS via extremely long passwords (bcrypt max effective is 72 bytes)
            if (password.length > 128 || username.length > 100) {
                return next({ statusCode: 400, message: 'Credenciales inválidas' });
            }

            const ip = req.ip || req.headers['x-forwarded-for'] as string || '';
            const ua = req.headers['user-agent'] || '';
            const result = await AuthService.login(username, password, twoFactorCode, ip, ua);

            if (result && 'token' in result && result.token) {
                const isSecure = process.env.NODE_ENV === 'production';
                res.cookie('auth_token', result.token, {
                    httpOnly: true,
                    secure: isSecure,
                    sameSite: 'lax',
                    maxAge: 8 * 60 * 60 * 1000,
                    path: '/'
                });
            }

            // Browser clients use the HttpOnly cookie. The token remains in the API
            // contract for non-browser/Bearer clients, but the web app does not persist it.
            res.json({ success: true, message: 'Inicio de sesión exitoso', data: result });
        } catch (error) {
            const msg = error instanceof Error ? error.message : String(error);
            const attemptedUsername = typeof req.body?.username === 'string'
                ? req.body.username.trim().toLocaleLowerCase('en-US')
                : '';
            console.warn('[AUTH] Login rejected', {
                usernameHash: attemptedUsername
                    ? createHash('sha256').update(attemptedUsername).digest('hex').slice(0, 16)
                    : null,
                ipAddress: req.ip || null,
                reason: msg.includes('JWT_SECRET')
                    ? 'CONFIGURATION'
                    : /prisma|ECONNREFUSED|P1001|P1017|can.t reach database/i.test(msg)
                        ? 'DATABASE_UNAVAILABLE'
                        : 'AUTHENTICATION_FAILED',
            });
            if (msg.includes('JWT_SECRET')) {
                // Missing server configuration is not a client auth failure.
                return next({ statusCode: 503, message: 'Servicio no disponible: configuración del servidor incompleta' });
            }
            if (/prisma|ECONNREFUSED|P1001|P1017|can.t reach database/i.test(msg)) {
                return next({
                    statusCode: 503,
                    message: 'No se pudo conectar a la base de datos. Arranca MySQL o revisa DATABASE_URL.',
                });
            }
            next({ statusCode: 401, message: error instanceof Error ? error.message : 'Error desconocido' });
        }
    }

    private static deviceTokenOf(req: Request): string {
        const header = req.headers['x-device-token'];
        return typeof header === 'string' ? header : '';
    }

    /** Shared failure mapping for device/PIN endpoints. Never logs tokens or PINs. */
    private static handleDeviceAuthError(label: string, error: unknown, req: Request, next: NextFunction) {
        const msg = error instanceof Error ? error.message : String(error);
        const dbDown = /prisma|ECONNREFUSED|P1001|P1017|can.t reach database/i.test(msg);
        console.warn(`[AUTH] ${label} rejected`, {
            ipAddress: req.ip || null,
            reason: msg.includes('JWT_SECRET')
                ? 'CONFIGURATION'
                : dbDown ? 'DATABASE_UNAVAILABLE' : 'AUTHENTICATION_FAILED',
        });
        if (msg.includes('JWT_SECRET')) {
            return next({ statusCode: 503, message: 'Servicio no disponible: configuración del servidor incompleta' });
        }
        if (dbDown) {
            return next({ statusCode: 503, message: 'No se pudo conectar a la base de datos.' });
        }
        // Every authentication failure is the same generic 401.
        return next({ statusCode: 401, message: 'Credenciales inválidas' });
    }

    static async deviceRoster(req: Request, res: Response, next: NextFunction) {
        try {
            const { roster, branch } = await AuthService.deviceRosterWithBranch(AuthController.deviceTokenOf(req));
            // `data` stays the bare array (older apps); `branch` is additive.
            res.json({ success: true, data: roster, branch });
        } catch (error) {
            AuthController.handleDeviceAuthError('Device roster', error, req, next);
        }
    }

    static async pinLogin(req: Request, res: Response, next: NextFunction) {
        try {
            const { userId, pin } = req.body;
            if (!Number.isInteger(userId) || typeof pin !== 'string' || !/^\d{4,6}$/.test(pin)) {
                return next({ statusCode: 401, message: 'Credenciales inválidas' });
            }
            const result = await AuthService.pinLogin({
                deviceToken: AuthController.deviceTokenOf(req),
                userId,
                pin,
                ip: req.ip || (req.headers['x-forwarded-for'] as string) || '',
                userAgent: req.headers['user-agent'] || '',
            });
            res.json({ success: true, message: 'Inicio de sesión exitoso', data: result });
        } catch (error) {
            AuthController.handleDeviceAuthError('PIN login', error, req, next);
        }
    }

    static async deviceLogin(req: Request, res: Response, next: NextFunction) {
        try {
            const result = await AuthService.deviceLogin({
                deviceToken: AuthController.deviceTokenOf(req),
                ip: req.ip || (req.headers['x-forwarded-for'] as string) || '',
                userAgent: req.headers['user-agent'] || '',
            });
            res.json({ success: true, message: 'Inicio de sesión exitoso', data: result });
        } catch (error) {
            if (error instanceof DeviceAuthError) {
                console.warn('[AUTH] Device login rejected', { ipAddress: req.ip || null, reason: error.code });
                return next({ statusCode: error.statusCode, code: error.code, message: error.message });
            }
            const bag = error as { name?: unknown; code?: unknown } | null;
            const isPrisma = (typeof bag?.name === 'string' && bag.name.startsWith('PrismaClient'))
                || (typeof bag?.code === 'string' && /^P\d{4}$/.test(bag.code));
            if (isPrisma) return next(error);
            AuthController.handleDeviceAuthError('Device login', error, req, next);
        }
    }

    static async setMyPin(req: Request, res: Response, next: NextFunction) {
        try {
            if (!req.user) return next({ statusCode: 401, message: 'No autenticado' });
            // A temporary PIN (assigned by an admin) is replaced from the tablet session it
            // opened, proving the temporary PIN instead of the password. That session must
            // use this path: the password gate was lifted for it (auth middleware).
            const { pinMustChange } = await PinService.pinStatus(req.user.userId);
            const sessionDevice = pinMustChange
                ? await SessionService.deviceOf(AuthController.extractToken(req))
                : null;
            if (pinMustChange && SessionService.isDeviceTag(sessionDevice)) {
                await PinService.replaceTemporaryPin(
                    req.user.userId,
                    req.body?.pin,
                    req.body?.currentPin,
                    sessionDevice,
                );
            } else {
                await PinService.setPin(
                    req.user.userId,
                    req.body?.pin,
                    req.body?.currentPassword,
                    req.ip || (req.headers['x-forwarded-for'] as string) || '',
                );
            }
            res.json({ success: true, message: 'PIN actualizado' });
        } catch (error) {
            if (error instanceof PinError) {
                return next({ statusCode: error.statusCode, message: error.message });
            }
            next(error);
        }
    }

    static async changePassword(req: Request, res: Response, next: NextFunction) {
        try {
            const userId = req.user?.userId;
            if (!userId) return next({ statusCode: 401, message: 'No autenticado' });

            const { oldPassword, newPassword } = req.body;
            if (!oldPassword || !newPassword) {
                return next({ statusCode: 400, message: 'Contraseña actual y nueva son requeridas' });
            }

            await AuthService.changePassword(userId, oldPassword, newPassword);
            // All sessions were revoked server-side; clear the current auth cookie too.
            res.clearCookie('auth_token', { path: '/' });
            res.json({ success: true, message: 'Contraseña actualizada exitosamente' });
        } catch (error) {
            next({ statusCode: 400, message: error instanceof Error ? error.message : 'Error desconocido' });
        }
    }

    static async logout(req: Request, res: Response, next: NextFunction) {
        try {
            const token = AuthController.extractToken(req);
            if (token) {
                await prisma.$transaction(async (tx) => {
                    await SessionService.revokeByToken(token, tx);
                    await AuditLogService.log({
                        companyId: req.user!.companyId,
                        userId: req.user!.userId,
                        entityType: 'UserSession',
                        entityId: req.user!.userId,
                        action: 'LOGOUT',
                        details: { currentSession: true },
                    }, tx);
                });
            }
            res.clearCookie('auth_token', { path: '/' });
            res.json({ success: true, message: 'Sesión cerrada' });
        } catch (error) {
            next({ statusCode: 500, message: error instanceof Error ? error.message : 'Error desconocido' });
        }
    }

    // ── Sessions ──
    static async getSessions(req: Request, res: Response, next: NextFunction) {
        try {
            const userId = req.user!.userId;
            const sessions = await SessionService.listActive(userId);
            const currentToken = AuthController.extractToken(req);
            const currentHash = SessionService.hashToken(currentToken);
            const data = sessions.map((s: { tokenHash: string; id: string; device: string | null; ipAddress: string | null; createdAt: Date }) => {
                const { tokenHash, ...rest } = s;
                return { ...rest, isCurrent: tokenHash === currentHash };
            });
            res.json({ success: true, data });
        } catch (error) {
            next({ statusCode: 500, message: error instanceof Error ? error.message : 'Error desconocido' });
        }
    }

    static async revokeSession(req: Request, res: Response, next: NextFunction) {
        try {
            const userId = req.user!.userId;
            await SessionService.revoke(req.params.id, userId);
            res.json({ success: true, message: 'Sesión cerrada' });
        } catch (error) {
            next({ statusCode: 500, message: error instanceof Error ? error.message : 'Error desconocido' });
        }
    }

    static async revokeAllSessions(req: Request, res: Response, next: NextFunction) {
        try {
            const userId = req.user!.userId;
            const token = AuthController.extractToken(req);
            await SessionService.revokeAllExcept(userId, token);
            res.json({ success: true, message: 'Otras sesiones cerradas' });
        } catch (error) {
            next({ statusCode: 500, message: error instanceof Error ? error.message : 'Error desconocido' });
        }
    }

    // ── 2FA ──
    static async setup2FA(req: Request, res: Response, next: NextFunction) {
        try {
            const userId = req.user!.userId;
            const data = await TwoFactorService.setup(userId);
            res.json({ success: true, data });
        } catch (error) {
            next({ statusCode: 500, message: error instanceof Error ? error.message : 'Error desconocido' });
        }
    }

    static async verify2FA(req: Request, res: Response, next: NextFunction) {
        try {
            const userId = req.user!.userId;
            const { code } = req.body;
            if (!code) return next({ statusCode: 400, message: 'Código requerido' });
            const data = await TwoFactorService.verify(userId, code);
            res.json({ success: true, data });
        } catch (error) {
            next({ statusCode: 400, message: error instanceof Error ? error.message : 'Error desconocido' });
        }
    }

    static async disable2FA(req: Request, res: Response, next: NextFunction) {
        try {
            const userId = req.user!.userId;
            const { code } = req.body;
            if (!code) return next({ statusCode: 400, message: 'Código requerido' });
            const data = await TwoFactorService.disable(userId, code);
            res.json({ success: true, data });
        } catch (error) {
            next({ statusCode: 400, message: error instanceof Error ? error.message : 'Error desconocido' });
        }
    }

    static async regenerateRecoveryCodes(req: Request, res: Response, next: NextFunction) {
        try {
            const userId = req.user!.userId;
            const { code } = req.body;
            if (!code) return next({ statusCode: 400, message: 'Código TOTP requerido' });
            const data = await TwoFactorService.regenerateRecoveryCodes(userId, code);
            res.json({ success: true, data });
        } catch (error) {
            next({ statusCode: 400, message: error instanceof Error ? error.message : 'Error desconocido' });
        }
    }
}
