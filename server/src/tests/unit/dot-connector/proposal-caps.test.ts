import { describe, expect, it, jest } from '@jest/globals';
import { SETTINGS_REGISTRY, SETTINGS_SECTIONS } from '../../../constants/settings-registry';
import { SettingsScopeService } from '../../../services/settings-scope.service';
import { exceedsCap, leaveNaturalDays, readDotCaps } from '../../../dot-connector/proposals/caps';

const d = (s: string) => new Date(`${s}T00:00:00.000Z`);
const caps = { overtimeMaxMinutes: 480, leaveMaxDays: 10, maxPerHour: 10, maxPerDay: 30, expiryMinutes: 1440 };

describe('readDotCaps', () => {
    it('sin valores guardados devuelve 480/10/10/30/1440', async () => {
        const resolved = Object.fromEntries(SETTINGS_REGISTRY.map(def => [def.key, { key: def.key, value: def.default, source: 'default', companyValue: def.default }]));
        const spy = jest.spyOn(SettingsScopeService, 'resolve').mockResolvedValue(resolved as never);
        await expect(readDotCaps(1)).resolves.toEqual(caps);
        expect(spy).toHaveBeenCalledTimes(1);
        expect(spy).toHaveBeenCalledWith(1, null);
    });
});

describe('leaveNaturalDays', () => {
    it('cuenta ambos extremos', () => {
        expect(leaveNaturalDays(d('2026-12-01'), d('2026-12-01'))).toBe(1);
        expect(leaveNaturalDays(d('2026-12-30'), d('2027-01-02'))).toBe(4);
    });
});

describe('exceedsCap', () => {
    it('horas extra sobre el tope', () => {
        expect(exceedsCap('OVERTIME', { requestedMinutes: 481 }, 'APPROVED', null, caps)).toEqual({ over: true, limite: 480, unidad: 'minutos' });
    });
    it('usa approvedMinutes cuando viene', () => {
        expect(exceedsCap('OVERTIME', { requestedMinutes: 900 }, 'APPROVED', 400, caps).over).toBe(false);
        expect(exceedsCap('OVERTIME', { requestedMinutes: 100 }, 'APPROVED', 500, caps).over).toBe(true);
    });
    it('approvedMinutes null usa requestedMinutes', () => {
        expect(exceedsCap('OVERTIME', { requestedMinutes: 480 }, 'APPROVED', null, caps).over).toBe(false);
    });
    it('rechazar nunca excede', () => {
        expect(exceedsCap('OVERTIME', { requestedMinutes: 900 }, 'REJECTED', null, caps).over).toBe(false);
        expect(exceedsCap('LEAVE', { startDate: d('2026-12-01'), endDate: d('2026-12-30') }, 'REJECTED', null, caps).over).toBe(false);
    });
    it('permiso de 11 días con tope 10', () => {
        expect(exceedsCap('LEAVE', { startDate: d('2026-12-01'), endDate: d('2026-12-11') }, 'APPROVED', null, caps)).toEqual({ over: true, limite: 10, unidad: 'días' });
        expect(exceedsCap('LEAVE', { startDate: d('2026-12-01'), endDate: d('2026-12-10') }, 'APPROVED', null, caps).over).toBe(false);
    });
});

describe('registro de settings dot_*', () => {
    const keys = ['dot_overtime_max_minutes', 'dot_leave_max_days', 'dot_proposals_max_per_hour', 'dot_proposals_max_per_day', 'dot_proposal_expiry_minutes'];
    it('cada clave está en SETTINGS_REGISTRY con sección asistente-ia y getNumber no lanza', async () => {
        for (const key of keys) {
            const def = SETTINGS_REGISTRY.find(x => x.key === key);
            expect(def?.section).toBe('asistente-ia');
            expect(def?.group).toBe('seguridad');
            expect(def?.type).toBe('integer');
            expect(def?.branchable).toBe(false);
        }
        const resolved = Object.fromEntries(SETTINGS_REGISTRY.map(def => [def.key, { key: def.key, value: def.default, source: 'default', companyValue: def.default }]));
        jest.spyOn(SettingsScopeService, 'resolve').mockResolvedValue(resolved as never);
        for (const key of keys) await expect(SettingsScopeService.getNumber(1, null, key)).resolves.toEqual(expect.any(Number));
    });
    it('la sección asistente-ia aparece una sola vez', () => {
        expect(SETTINGS_SECTIONS.filter(s => s.id === 'asistente-ia')).toEqual([
            { id: 'asistente-ia', group: 'seguridad', title: 'Asistente IA', description: 'Topes y avisos del asistente de ChatGPT.' },
        ]);
    });
});
