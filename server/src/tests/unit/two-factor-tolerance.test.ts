import { afterEach, beforeEach, describe, expect, it, jest } from '@jest/globals';
import { generate } from 'otplib';

jest.mock('../../utils/prisma', () => ({
    __esModule: true,
    default: { user: { findUnique: jest.fn(), updateMany: jest.fn() } },
}));

const prisma = require('../../utils/prisma').default as { user: { findUnique: jest.Mock<any>; updateMany: jest.Mock<any> } };
const { TwoFactorService } = require('../../services/twoFactor.service') as typeof import('../../services/twoFactor.service');

const SECRET = 'JBSWY3DPEHPK3PXPJBSWY3DPEHPK3PXP';
const T0 = 1_800_000_000_000; // ms, inicio de un paso de 30 s (1.8e9 / 30 es entero)

describe('TOTP: tolerancia de un paso hacia atrás con un solo uso', () => {
    let lastStep: number | null;
    beforeEach(() => {
        jest.useFakeTimers({ doNotFake: ['nextTick', 'setImmediate'] });
        jest.setSystemTime(T0 + 5_000);
        lastStep = null;
        prisma.user.findUnique.mockImplementation(async () => ({ twoFactorSecret: SECRET, twoFactorLastTimeStep: lastStep }));
        prisma.user.updateMany.mockImplementation(async (args: any) => {
            const step = args.data.twoFactorLastTimeStep;
            if (lastStep !== null && lastStep >= step) return { count: 0 };
            lastStep = step;
            return { count: 1 };
        });
    });
    afterEach(() => { jest.useRealTimers(); });

    const codeAt = (ms: number) => generate({ secret: SECRET, epoch: Math.floor(ms / 1000) });

    it('el código del paso actual se acepta una vez y luego se rechaza', async () => {
        const code = await codeAt(T0 + 5_000);
        await expect(TwoFactorService.validateCode(1, code)).resolves.toBe(true);
        await expect(TwoFactorService.validateCode(1, code)).resolves.toBe(false);
    });

    it('el código del paso anterior se acepta una vez y luego se rechaza', async () => {
        const code = await codeAt(T0 - 10_000);
        await expect(TwoFactorService.validateCode(1, code)).resolves.toBe(true);
        expect(lastStep).toBe(Math.floor(T0 / 30_000) - 1);
        await expect(TwoFactorService.validateCode(1, code)).resolves.toBe(false);
    });

    it('un código de dos pasos atrás se rechaza', async () => {
        const code = await codeAt(T0 - 40_000);
        await expect(TwoFactorService.validateCode(1, code)).resolves.toBe(false);
    });

    it('un código del paso siguiente se rechaza (solo pasado)', async () => {
        const code = await codeAt(T0 + 35_000);
        await expect(TwoFactorService.validateCode(1, code)).resolves.toBe(false);
    });
});
