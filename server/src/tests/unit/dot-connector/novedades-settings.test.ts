import { describe, expect, it, jest } from '@jest/globals';
import { SETTINGS_REGISTRY, SETTINGS_SECTIONS } from '../../../constants/settings-registry';
import { SettingsScopeService } from '../../../services/settings-scope.service';

interface Esperada { key: string; def: number; min: number; max: number; branchable: boolean; suffix?: string; label: string }
const ESPERADAS: Esperada[] = [
    { key: 'dot_quiet_start_hour', def: 23, min: 0, max: 23, branchable: false, label: 'Inicio del silencio' },
    { key: 'dot_quiet_end_hour', def: 7, min: 0, max: 23, branchable: false, label: 'Fin del silencio' },
    { key: 'dot_alerts_max_per_type', def: 3, min: 1, max: 20, branchable: false, label: 'Avisos por tipo' },
    { key: 'dot_alert_expiry_hours', def: 24, min: 1, max: 168, branchable: false, label: 'Vigencia de un aviso' },
    { key: 'dot_occupancy_alert_expiry_minutes', def: 120, min: 30, max: 1440, branchable: false, label: 'Vigencia del aviso de ocupación' },
    { key: 'dot_nps_low_score', def: 6, min: 0, max: 9, branchable: false, label: 'Calificación de cliente inconforme' },
    { key: 'dot_nps_drop_points', def: 15, min: 0, max: 200, branchable: false, label: 'Caída de NPS que avisa' },
    { key: 'dot_nps_min_responses', def: 10, min: 1, max: 1000, branchable: false, label: 'Respuestas mínimas para comparar NPS' },
    { key: 'dot_occupancy_high_pct', def: 90, min: 0, max: 100, branchable: true, suffix: '%', label: 'Ocupación alta' },
    { key: 'dot_cash_shift_max_hours', def: 14, min: 0, max: 72, branchable: true, suffix: 'h', label: 'Turno de caja prolongado' },
    { key: 'dot_cash_high_amount', def: 0, min: 0, max: 100000000, branchable: true, label: 'Efectivo alto en caja' },
];

describe('registro de settings dot_* de novedades', () => {
    it('las 11 claves existen en la sección asistente-ia con sus defaults', async () => {
        for (const e of ESPERADAS) {
            const def = SETTINGS_REGISTRY.find(x => x.key === e.key);
            expect(def).toBeDefined();
            expect(def).toMatchObject({
                section: 'asistente-ia', group: 'seguridad', type: 'integer', default: String(e.def),
                min: e.min, max: e.max, branchable: e.branchable, label: e.label,
            });
            if (e.suffix) expect(def?.suffix).toBe(e.suffix);
            expect(def?.description).toBeTruthy();
        }
        const resolved = Object.fromEntries(SETTINGS_REGISTRY.map(def => [def.key, { key: def.key, value: def.default, source: 'default', companyValue: def.default }]));
        jest.spyOn(SettingsScopeService, 'resolve').mockResolvedValue(resolved as never);
        for (const e of ESPERADAS) await expect(SettingsScopeService.getNumber(1, null, e.key)).resolves.toBe(e.def);
    });
    it('la sección asistente-ia sigue apareciendo una sola vez', () => {
        expect(SETTINGS_SECTIONS.filter(s => s.id === 'asistente-ia')).toEqual([
            { id: 'asistente-ia', group: 'seguridad', title: 'Asistente IA', description: 'Topes y avisos del asistente de ChatGPT.' },
        ]);
    });
    it('las descripciones de vigencia y silencio son las del plan', () => {
        const d = (k: string) => SETTINGS_REGISTRY.find(x => x.key === k)?.description;
        expect(d('dot_quiet_start_hour')).toBe('Hora local desde la que los avisos no urgentes esperan. Igual al fin = sin silencio.');
        expect(d('dot_alert_expiry_hours')).toContain('12 los urgentes y 3 los demás');
    });
});
