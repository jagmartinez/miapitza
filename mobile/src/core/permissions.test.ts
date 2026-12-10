import { can, canAny, isCashier, isWaiter } from './permissions';
import { user } from '../test/helpers';

const u = { ...user, permissions: ['orders.view', 'bills.split'] };

describe('permissions', () => {
    it('can() is false for a permission not in user.permissions', () => {
        expect(can(u, 'orders.view')).toBe(true);
        expect(can(u, 'payments.process')).toBe(false);
    });
    it("canAny(['payments.process','bills.split'])", () => {
        expect(canAny(u, ['payments.process', 'bills.split'])).toBe(true);
        expect(canAny(u, ['payments.process', 'x'])).toBe(false);
        expect(canAny(u, [])).toBe(false);
    });
    it('is false when permissions is not an array', () => {
        expect(can({ ...u, permissions: undefined }, 'orders.view')).toBe(false);
        expect(can({ ...u, permissions: 'orders.view' }, 'orders.view')).toBe(false);
    });
});

describe('roles extra (como los manda el login: objetos { id, name })', () => {
    it('un MESERO con rol extra CAJERO ve la caja', () => {
        const waiterCashier = { ...user, role: { id: 3, name: 'MESERO' }, roles: [{ id: 3, name: 'MESERO' }, { id: 4, name: 'CAJERO' }, { id: 7, name: 'EMPLEADO' }] };
        expect(isCashier(waiterCashier)).toBe(true);
        expect(isWaiter(waiterCashier)).toBe(true);
    });
    it('los nombres sueltos siguen valiendo y un mesero solo no es cajero', () => {
        expect(isCashier({ ...user, role: { id: 3, name: 'MESERO' }, roles: ['MESERO', 'CAJERO'] })).toBe(true);
        expect(isCashier({ ...user, role: { id: 3, name: 'MESERO' }, roles: [{ id: 3, name: 'MESERO' }] })).toBe(false);
    });
});
