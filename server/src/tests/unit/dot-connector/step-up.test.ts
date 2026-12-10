import { beforeEach, describe, expect, it, jest } from '@jest/globals';

jest.mock('../../../utils/prisma', () => ({ __esModule: true, default: { user: { findUnique: jest.fn() } } }));

const prisma = require('../../../utils/prisma').default as { user: { findUnique: jest.Mock<any> } };
const { TwoFactorService } = require('../../../services/twoFactor.service') as typeof import('../../../services/twoFactor.service');
const { loginAttemptService } = require('../../../services/login-attempt.service') as typeof import('../../../services/login-attempt.service');
const { AuditLogService } = require('../../../services/audit-log.service') as typeof import('../../../services/audit-log.service');
const { StepUpError, assert2fa, verifyStepUp } = require('../../../dot-connector/proposals/step-up') as typeof import('../../../dot-connector/proposals/step-up');

const USER = { userId: 7, companyId: 3 } as any;
const IP = '198.51.100.7';
const CODE = '123456';

let validateCode: jest.Mock<any>;
let validateRecovery: jest.Mock<any>;
let assertAllowed: jest.Mock<any>;
let recordFailure: jest.Mock<any>;
let recordSuccess: jest.Mock<any>;
let auditLog: jest.Mock<any>;

beforeEach(() => {
    jest.restoreAllMocks();
    prisma.user.findUnique.mockReset();
    prisma.user.findUnique.mockResolvedValue({ twoFactorEnabled: true });
    validateCode = jest.spyOn(TwoFactorService, 'validateCode').mockResolvedValue(false) as unknown as jest.Mock<any>;
    validateRecovery = jest.spyOn(TwoFactorService, 'validateRecoveryCode').mockResolvedValue(false) as unknown as jest.Mock<any>;
    assertAllowed = jest.spyOn(loginAttemptService, 'assertStepUpAllowed').mockResolvedValue(undefined) as unknown as jest.Mock<any>;
    recordFailure = jest.spyOn(loginAttemptService, 'recordStepUpFailure').mockResolvedValue(undefined) as unknown as jest.Mock<any>;
    recordSuccess = jest.spyOn(loginAttemptService, 'recordStepUpSuccess').mockResolvedValue(undefined) as unknown as jest.Mock<any>;
    auditLog = jest.spyOn(AuditLogService, 'log').mockResolvedValue({} as any) as unknown as jest.Mock<any>;
});

async function fail(p: Promise<unknown>): Promise<InstanceType<typeof StepUpError>> {
    try {
        await p;
    } catch (e) {
        expect(e).toBeInstanceOf(StepUpError);
        return e as InstanceType<typeof StepUpError>;
    }
    throw new Error('no lanzó');
}

describe('assert2fa', () => {
    it('lee twoFactorEnabled de la BD de ese usuario', async () => {
        await assert2fa(7);
        expect(prisma.user.findUnique).toHaveBeenCalledWith(expect.objectContaining({ where: { id: 7 } }));
    });

    it.each([[{ twoFactorEnabled: false }], [null]])('sin twoFactorEnabled (%j) → 403 REQUIERE_2FA', async (row) => {
        prisma.user.findUnique.mockResolvedValue(row);
        const e = await fail(assert2fa(7));
        expect(e).toMatchObject({
            status: 403, code: 'REQUIERE_2FA',
            message: 'Activa la verificación en dos pasos para decidir propuestas del asistente',
        });
    });
});

describe('verifyStepUp', () => {
    it('sin twoFactorEnabled → 403 REQUIERE_2FA sin llamar a validateCode ni contar el intento', async () => {
        prisma.user.findUnique.mockResolvedValue({ twoFactorEnabled: false });
        const e = await fail(verifyStepUp(USER, CODE, IP));
        expect(e).toMatchObject({ status: 403, code: 'REQUIERE_2FA' });
        expect(validateCode).not.toHaveBeenCalled();
        expect(validateRecovery).not.toHaveBeenCalled();
        expect(assertAllowed).not.toHaveBeenCalled();
        expect(recordFailure).not.toHaveBeenCalled();
    });

    it('un código de 6 dígitos solo prueba validateCode (nunca bcrypt ni la contraseña)', async () => {
        await expect(verifyStepUp(USER, CODE, IP)).rejects.toBeInstanceOf(StepUpError);
        expect(validateCode).toHaveBeenCalledWith(7, CODE);
        expect(validateRecovery).not.toHaveBeenCalled();
        // Solo hay una lectura de usuario (twoFactorEnabled): no se pide ni se compara contraseña.
        expect(prisma.user.findUnique).toHaveBeenCalledTimes(1);
        expect(JSON.stringify(prisma.user.findUnique.mock.calls)).not.toMatch(/password/i);
    });

    it('un código que no tiene 6 dígitos (recuperación o texto) no llega a validateCode, que lanzaría; va directo al de recuperación', async () => {
        validateCode.mockRejectedValue(new Error('Token must be 6 digits, got 9'));
        validateRecovery.mockResolvedValue(true);
        await verifyStepUp(USER, 'ab12-cd34', IP);
        expect(validateCode).not.toHaveBeenCalled();
        expect(validateRecovery).toHaveBeenCalledWith(7, 'ab12-cd34');
        validateRecovery.mockResolvedValue(false);
        const e = await fail(verifyStepUp(USER, 'x'.repeat(64), IP));
        expect(e).toMatchObject({ status: 401, code: 'STEP_UP_INVALIDO' });
        expect(recordFailure).toHaveBeenCalledTimes(2);
    });

    it('anticipa el intento: se cuenta antes de validar y se vuelve a comprobar el bloqueo; el éxito lo limpia', async () => {
        const calls: string[] = [];
        assertAllowed.mockImplementation(async () => { calls.push('assert'); });
        recordFailure.mockImplementation(async () => { calls.push('record'); });
        validateCode.mockImplementation(async () => { calls.push('validate'); return true; });
        recordSuccess.mockImplementation(async () => { calls.push('success'); });
        await verifyStepUp(USER, CODE, IP);
        expect(calls).toEqual(['assert', 'record', 'assert', 'validate', 'success']);
    });

    it('el intento que alcanza el bloqueo no llega a validar (429)', async () => {
        assertAllowed.mockResolvedValueOnce(undefined).mockRejectedValueOnce(new Error('Account temporarily locked. Try again in 15 minutes'));
        const e = await fail(verifyStepUp(USER, CODE, IP));
        expect(e).toMatchObject({ status: 429, code: 'STEP_UP_BLOQUEADO' });
        expect(recordFailure).toHaveBeenCalledTimes(1);
        expect(validateCode).not.toHaveBeenCalled();
    });

    it('20 peticiones en paralelo no validan más de 5 códigos por ventana de bloqueo', async () => {
        let count = 0;
        let locked = false;
        assertAllowed.mockImplementation(async () => { if (locked) throw new Error('Account temporarily locked. Try again in 15 minutes'); });
        recordFailure.mockImplementation(async () => { await new Promise(r => setTimeout(r, 1)); count += 1; if (count >= 5) { count = 0; locked = true; } });
        validateCode.mockImplementation(async () => { await new Promise(r => setTimeout(r, 20)); return false; });
        const out = await Promise.allSettled(Array.from({ length: 20 }, () => verifyStepUp(USER, CODE, IP)));
        expect(validateCode.mock.calls.length).toBeLessThanOrEqual(5);
        expect(out.every(o => o.status === 'rejected')).toBe(true);
    });

    it('un TOTP válido no prueba el código de recuperación', async () => {
        validateCode.mockResolvedValue(true);
        await verifyStepUp(USER, CODE, IP);
        expect(validateRecovery).not.toHaveBeenCalled();
        expect(recordSuccess).toHaveBeenCalledWith(7, IP);
    });

    it('recorta espacios del código antes de validar', async () => {
        validateCode.mockResolvedValue(true);
        await verifyStepUp(USER, `  ${CODE} \n`, IP);
        expect(validateCode).toHaveBeenCalledWith(7, CODE);
    });

    it('fallo → recordStepUpFailure, AuditLog DOT_STEP_UP_FAILED sin el código, 401 STEP_UP_INVALIDO', async () => {
        const e = await fail(verifyStepUp(USER, CODE, IP));
        expect(e).toMatchObject({
            status: 401, code: 'STEP_UP_INVALIDO',
            message: 'Código inválido o ya usado; espera el siguiente código',
        });
        expect(recordFailure).toHaveBeenCalledWith(7, IP);
        expect(recordSuccess).not.toHaveBeenCalled();
        expect(auditLog).toHaveBeenCalledTimes(1);
        const entry = auditLog.mock.calls[0][0] as { action: string; companyId: number; userId: number };
        expect(entry).toMatchObject({ action: 'DOT_STEP_UP_FAILED', companyId: 3, userId: 7 });
        expect(JSON.stringify(entry)).not.toContain(CODE);
    });

    it('un fallo al auditar no cambia el 401 ni evita el conteo', async () => {
        auditLog.mockRejectedValue(new Error('db'));
        jest.spyOn(console, 'log').mockImplementation(() => undefined);
        const e = await fail(verifyStepUp(USER, CODE, IP));
        expect(e.status).toBe(401);
        expect(recordFailure).toHaveBeenCalled();
    });

    it('bloqueado (assertStepUpAllowed lanza) → 429 STEP_UP_BLOQUEADO sin validar', async () => {
        assertAllowed.mockRejectedValue(new Error('Account temporarily locked. Try again in 15 minutes'));
        const e = await fail(verifyStepUp(USER, CODE, IP));
        expect(e).toMatchObject({ status: 429, code: 'STEP_UP_BLOQUEADO', message: 'Demasiados intentos; espera unos minutos' });
        expect(validateCode).not.toHaveBeenCalled();
        expect(validateRecovery).not.toHaveBeenCalled();
        expect(recordFailure).not.toHaveBeenCalled();
    });

    it('un error de BD al comprobar el bloqueo no se convierte en 429', async () => {
        assertAllowed.mockRejectedValue(new Error('connection lost'));
        await expect(verifyStepUp(USER, CODE, IP)).rejects.toThrow('connection lost');
        expect(validateCode).not.toHaveBeenCalled();
    });

    it('éxito → recordStepUpSuccess; si ese registro halla un bloqueo nuevo → 429', async () => {
        validateCode.mockResolvedValue(true);
        await verifyStepUp(USER, CODE, IP);
        expect(recordSuccess).toHaveBeenCalledWith(7, IP);
        recordSuccess.mockRejectedValue(new Error('Account temporarily locked. Try again in 3 minutes'));
        const e = await fail(verifyStepUp(USER, CODE, IP));
        expect(e).toMatchObject({ status: 429, code: 'STEP_UP_BLOQUEADO' });
    });

    it('un error de BD en recordStepUpSuccess se propaga tal cual', async () => {
        validateCode.mockResolvedValue(true);
        recordSuccess.mockRejectedValue(new Error('connection lost'));
        await expect(verifyStepUp(USER, CODE, IP)).rejects.toThrow('connection lost');
    });
});
