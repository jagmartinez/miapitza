import { describe, expect, it, jest } from '@jest/globals';

jest.mock('../../utils/prisma', () => ({
    __esModule: true,
    default: { user: { findUnique: jest.fn(), updateMany: jest.fn() } },
}));

const prisma = require('../../utils/prisma').default as { user: { findUnique: jest.Mock<any>; updateMany: jest.Mock<any> } };
const { TwoFactorService } = require('../../services/twoFactor.service') as typeof import('../../services/twoFactor.service');

describe('TwoFactorService.validateCode con entrada que no es de 6 dígitos', () => {
    it.each(['ab12-cd34', 'abcd1234', '12345', '1234567', '', ' 123456', 'x'.repeat(64)])('%j devuelve false sin lanzar ni consumir', async code => {
        prisma.user.findUnique.mockResolvedValue({ twoFactorSecret: 'JBSWY3DPEHPK3PXP', twoFactorLastTimeStep: null });
        prisma.user.updateMany.mockClear();
        await expect(TwoFactorService.validateCode(1, code)).resolves.toBe(false);
        expect(prisma.user.updateMany).not.toHaveBeenCalled();
    });
});
