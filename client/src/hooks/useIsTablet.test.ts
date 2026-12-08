import { describe, expect, it } from 'vitest';
import { TABLET_MEDIA_QUERY, isTabletEnvironment } from './useIsTablet';

describe('isTabletEnvironment', () => {
    it('detecta tablet con puntero táctil, más de 600 px de ancho y alto de tablet', () => {
        expect(isTabletEnvironment((query) => ({ matches: query === TABLET_MEDIA_QUERY }))).toBe(true);
    });

    it('no es tablet si el media query no coincide (mouse o teléfono)', () => {
        expect(isTabletEnvironment(() => ({ matches: false }))).toBe(false);
    });

    it('no es tablet sin matchMedia', () => {
        expect(isTabletEnvironment(undefined)).toBe(false);
    });

    it('usa el media query acordado', () => {
        expect(TABLET_MEDIA_QUERY).toBe('(pointer: coarse) and (min-width: 601px) and (min-height: 500px)');
    });
});
