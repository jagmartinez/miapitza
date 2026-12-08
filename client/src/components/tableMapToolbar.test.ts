import { describe, expect, it } from 'vitest';
import { nextCompactState } from './tableMapToolbar';

describe('nextCompactState', () => {
    it('pasa a compacto cuando la barra completa no cabe y recuerda el ancho que necesita', () => {
        expect(nextCompactState({ compact: false, neededWidth: 0 }, { clientWidth: 1000, scrollWidth: 1300 }))
            .toEqual({ compact: true, neededWidth: 1300 });
    });

    it('sigue compacto mientras no haya espacio para la barra completa (no oscila)', () => {
        const state = { compact: true, neededWidth: 1300 };
        expect(nextCompactState(state, { clientWidth: 1200, scrollWidth: 1200 })).toBe(state);
    });

    it('vuelve a la barra completa cuando el espacio alcanza', () => {
        expect(nextCompactState({ compact: true, neededWidth: 1300 }, { clientWidth: 1300, scrollWidth: 1300 }))
            .toEqual({ compact: false, neededWidth: 1300 });
    });

    it('sin desborde mantiene el estado', () => {
        const state = { compact: false, neededWidth: 0 };
        expect(nextCompactState(state, { clientWidth: 1400, scrollWidth: 1400 })).toBe(state);
    });
});
