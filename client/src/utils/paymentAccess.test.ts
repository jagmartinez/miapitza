import { describe, expect, it } from 'vitest';
import { centralShiftNotice, hasUsableCashShift, needsShiftWarning, isCashPaymentMethodType } from './paymentAccess';

describe('payment access contract', () => {
    it('uses the persisted method type and ignores the display label', () => {
        expect(isCashPaymentMethodType('CASH')).toBe(true);
        expect(isCashPaymentMethodType('CARD')).toBe(false);
        expect(isCashPaymentMethodType('OTHER')).toBe(false);
        expect(isCashPaymentMethodType(undefined)).toBe(false);
    });

    it('requires a current shift from the order branch for cash', () => {
        const status = {
            hasActiveShift: true,
            requiresClose: false,
            shift: { cashRegister: { branch: { id: 4 } } },
        };
        expect(hasUsableCashShift(status, 4)).toBe(true);
        expect(hasUsableCashShift(status, 5)).toBe(false);
        expect(hasUsableCashShift({ ...status, requiresClose: true }, 4)).toBe(false);
        expect(hasUsableCashShift({ ...status, hasActiveShift: false }, 4)).toBe(false);
    });

    it('accepts the branch central shift when the user has no own shift', () => {
        const central = { id: 7, userName: 'Ana', branchId: 4, requiresClose: false };
        const own = { hasActiveShift: false, requiresClose: false, shift: null };
        expect(hasUsableCashShift({ ...own, centralShift: central }, 4)).toBe(true);
        expect(hasUsableCashShift({ ...own, centralShift: central }, 5)).toBe(false);
        expect(hasUsableCashShift({ ...own, centralShift: { ...central, requiresClose: true } }, 4)).toBe(false);
        expect(hasUsableCashShift({ ...own, centralShift: null }, 4)).toBe(false);
        expect(hasUsableCashShift(own, 4)).toBe(false);
    });
});

describe('central shift notice', () => {
    const own = { hasActiveShift: false, requiresClose: false, shift: null };
    it('gives the required texts to a non-cashier and nothing to a cashier', () => {
        expect(centralShiftNotice(own, 4, false)).toBe('No hay caja abierta en esta sucursal: pide al cajero que abra turno.');
        expect(centralShiftNotice({ ...own, centralShift: { branchId: 4, userName: 'Ana', requiresClose: true } }, 4, false))
            .toBe('La caja abierta de Ana es de otro día: pídele que la cierre y abra una nueva.');
        expect(centralShiftNotice({ ...own, centralShift: { branchId: 4, userName: 'Ana', requiresClose: false } }, 4, false)).toBeNull();
        expect(centralShiftNotice(own, 4, true)).toBeNull();
        expect(centralShiftNotice(null, 4, false)).toBe('No se pudo verificar el estado de la caja. Revisa la conexión e inténtalo de nuevo.');
        expect(centralShiftNotice(null, 4, true)).toBeNull();
    });
});

describe('shift warning', () => {
    const own = { hasActiveShift: false, requiresClose: false, shift: null };
    const central = { id: 1, userName: 'Ana', branchId: 4, requiresClose: false };
    it('is skipped when the central shift is usable for the branch', () => {
        expect(needsShiftWarning({ ...own, centralShift: central }, 4)).toBe(false);
        expect(needsShiftWarning({ ...own, centralShift: central }, 5)).toBe(true);
        expect(needsShiftWarning({ ...own, centralShift: { ...central, requiresClose: true } }, 4)).toBe(true);
        expect(needsShiftWarning(own)).toBe(true);
        expect(needsShiftWarning({ hasActiveShift: true, requiresClose: true }, 4)).toBe(true);
    });
});
