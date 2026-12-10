import { generateSecret, verify, generateURI } from 'otplib';
import * as qrcode from 'qrcode';
import bcrypt from 'bcryptjs';
import crypto from 'crypto';
import { Prisma } from '@prisma/client';
import prisma from '../utils/prisma';
import { encrypt, decrypt, isEncrypted, isLegacyEncryptionCandidate } from '../utils/encryption';
import { BCRYPT_ROUNDS } from '../utils/password-policy';

const RECOVERY_CODE_COUNT = 10;

function decryptSecret(stored: string): string {
    if (!stored) return stored;
    if (isEncrypted(stored)) return decrypt(stored);
    // A structurally valid legacy envelope that cannot authenticate with the
    // configured key is corrupt (or belongs to another key). Never pass it to
    // the TOTP verifier as if it were plaintext.
    if (isLegacyEncryptionCandidate(stored)) {
        throw new Error('El secreto 2FA almacenado no se puede descifrar');
    }
    return stored;
}

/**
 * Verify a TOTP code. With `userId`, the code is also consumed: the accepted
 * time step is persisted on the user row with a conditional update, so the
 * same (or an older) code is rejected on every replica, and two concurrent
 * requests with the same code cannot both succeed.
 */
async function checkCode(token: string, storedSecret: string, userId?: number): Promise<boolean> {
    // otplib lanza con un token que no tiene 6 dígitos (p. ej. un código de recuperación): es un código inválido, no un error.
    if (!/^\d{6}$/.test(token)) return false;
    const secret = decryptSecret(storedSecret);
    let afterTimeStep: number | undefined;
    if (userId !== undefined) {
        const state = await prisma.user.findUnique({
            where: { id: userId },
            select: { twoFactorLastTimeStep: true },
        });
        afterTimeStep = state?.twoFactorLastTimeStep ?? undefined;
    }
    const result = await verify({
        secret,
        token,
        // Un paso (30 s) hacia atrás: tolera el reloj del teléfono y el cambio de paso al teclear. Nunca hacia delante.
        epochTolerance: [30, 0],
        ...(afterTimeStep !== undefined ? { afterTimeStep } : {}),
    });
    if (result.valid !== true) return false;
    if (userId === undefined) return true;

    const timeStep = (result as { timeStep?: unknown }).timeStep;
    // Fail closed: without a time step the code cannot be marked as consumed.
    if (typeof timeStep !== 'number' || !Number.isSafeInteger(timeStep)) return false;
    const consumed = await prisma.user.updateMany({
        where: {
            id: userId,
            OR: [
                { twoFactorLastTimeStep: null },
                { twoFactorLastTimeStep: { lt: timeStep } },
            ],
        },
        data: { twoFactorLastTimeStep: timeStep },
    });
    return consumed.count === 1;
}

function generateRecoveryCodes(): string[] {
    const codes: string[] = [];
    for (let i = 0; i < RECOVERY_CODE_COUNT; i++) {
        const raw = crypto.randomBytes(4).toString('hex');
        codes.push(`${raw.slice(0, 4)}-${raw.slice(4)}`);
    }
    return codes;
}

async function hashRecoveryCodes(codes: string[]): Promise<string[]> {
    return Promise.all(codes.map(c => bcrypt.hash(c, BCRYPT_ROUNDS)));
}

export class TwoFactorService {
    static async setup(userId: number) {
        const user = await prisma.user.findUnique({
            where: { id: userId },
            select: { username: true, twoFactorEnabled: true, company: { select: { name: true } } },
        });
        if (!user) throw new Error('User not found');
        if (user.twoFactorEnabled) {
            throw new Error('2FA ya está habilitado; desactívelo con un código válido antes de reconfigurarlo');
        }

        const secret = generateSecret();
        const issuer = user.company?.name || 'RestaurantPOS';
        const otpAuthUrl = generateURI({
            issuer,
            label: user.username,
            secret,
        });
        const qrCodeDataUrl = await qrcode.toDataURL(otpAuthUrl);

        // Never persist the TOTP secret in plaintext. If encryption is unavailable,
        // fail the setup rather than storing a recoverable secret.
        let storedSecret: string;
        try {
            storedSecret = encrypt(secret);
        } catch {
            throw new Error('No se puede configurar 2FA: el cifrado no está disponible');
        }

        await prisma.user.update({
            where: { id: userId },
            data: { twoFactorSecret: storedSecret, twoFactorEnabled: false },
        });

        return { qrCodeDataUrl };
    }

    static async verify(userId: number, code: string) {
        const user = await prisma.user.findUnique({
            where: { id: userId },
            select: { twoFactorSecret: true, companyId: true },
        });
        if (!user?.twoFactorSecret) throw new Error('2FA not set up');

        if (!(await checkCode(code, user.twoFactorSecret, userId))) throw new Error('Código inválido');

        const plainCodes = generateRecoveryCodes();
        const hashedCodes = await hashRecoveryCodes(plainCodes);

        await prisma.user.update({
            where: { id: userId },
            data: {
                twoFactorEnabled: true,
                twoFactorEnabledAt: new Date(),
                twoFactorRecoveryCodes: hashedCodes,
            },
        });

        await TwoFactorService.logAudit(userId, user.companyId, '2FA_ENABLED');

        return { enabled: true, recoveryCodes: plainCodes };
    }

    static async disable(userId: number, code: string) {
        const user = await prisma.user.findUnique({
            where: { id: userId },
            select: { twoFactorSecret: true, twoFactorEnabled: true, companyId: true },
        });
        if (!user?.twoFactorEnabled) throw new Error('2FA is not enabled');

        const secret = user.twoFactorSecret;
        if (!secret) throw new Error('Código inválido');

        if (!(await checkCode(code, secret, userId))) throw new Error('Código inválido');

        await prisma.user.update({
            where: { id: userId },
            data: {
                twoFactorEnabled: false,
                twoFactorSecret: null,
                twoFactorRecoveryCodes: Prisma.JsonNull,
                twoFactorEnabledAt: null,
            },
        });

        await TwoFactorService.logAudit(userId, user.companyId, '2FA_DISABLED');

        return { enabled: false };
    }

    static async validateCode(userId: number, code: string): Promise<boolean> {
        const user = await prisma.user.findUnique({
            where: { id: userId },
            select: { twoFactorSecret: true },
        });
        if (!user?.twoFactorSecret) return false;
        return await checkCode(code, user.twoFactorSecret, userId);
    }

    static async validateRecoveryCode(userId: number, code: string): Promise<boolean> {
        const user = await prisma.user.findUnique({
            where: { id: userId },
            select: { twoFactorRecoveryCodes: true, companyId: true },
        });

        const stored = user?.twoFactorRecoveryCodes;
        if (!stored || !Array.isArray(stored) || stored.length === 0) return false;

        const normalizedCode = code.trim().toLowerCase();

        for (let i = 0; i < stored.length; i++) {
            const match = await bcrypt.compare(normalizedCode, stored[i] as string);
            if (match) {
                const remaining = [...stored];
                remaining.splice(i, 1);
                const consumed = await prisma.user.updateMany({
                    where: {
                        id: userId,
                        twoFactorRecoveryCodes: { equals: stored as Prisma.InputJsonValue }
                    },
                    data: { twoFactorRecoveryCodes: remaining },
                });

                // Optimistic compare-and-swap makes recovery codes one-time even
                // when two login requests race with the same code.
                if (consumed.count !== 1) return false;

                await TwoFactorService.logAudit(
                    userId,
                    user!.companyId,
                    '2FA_RECOVERY_USED',
                    { remainingCodes: remaining.length }
                );

                return true;
            }
        }

        return false;
    }

    static async regenerateRecoveryCodes(userId: number, code: string) {
        const user = await prisma.user.findUnique({
            where: { id: userId },
            select: { twoFactorSecret: true, twoFactorEnabled: true, companyId: true },
        });
        if (!user?.twoFactorEnabled || !user.twoFactorSecret) {
            throw new Error('2FA is not enabled');
        }

        if (!(await checkCode(code, user.twoFactorSecret, userId))) {
            throw new Error('Código inválido');
        }

        const plainCodes = generateRecoveryCodes();
        const hashedCodes = await hashRecoveryCodes(plainCodes);

        await prisma.user.update({
            where: { id: userId },
            data: { twoFactorRecoveryCodes: hashedCodes },
        });

        await TwoFactorService.logAudit(userId, user.companyId, '2FA_RECOVERY_REGENERATED');

        return { recoveryCodes: plainCodes };
    }

    private static async logAudit(
        userId: number,
        companyId: number | null,
        action: string,
        details?: Record<string, unknown>
    ) {
        if (!companyId) return;
        try {
            await prisma.auditLog.create({
                data: {
                    companyId,
                    entityType: 'User',
                    entityId: userId,
                    action,
                    userId,
                    details: details ? (details as Prisma.InputJsonValue) : Prisma.JsonNull,
                },
            });
        } catch (error) {
            // Audit failure must not block the 2FA operation, but it must be
            // observable without logging any secret or recovery code.
            console.error('[TwoFactorService] Failed to persist 2FA audit event', {
                action,
                companyId,
                userId,
                error: error instanceof Error ? error.message : 'unknown error',
            });
        }
    }
}
