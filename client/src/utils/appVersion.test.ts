import { describe, expect, it } from 'vitest';
import { isNewerBuild } from './appVersion';

describe('isNewerBuild', () => {
    it('avisa solo cuando el servidor publica otra compilación', () => {
        expect(isNewerBuild('abc', { build: 'def' })).toBe(true);
        expect(isNewerBuild('abc', { build: 'abc' })).toBe(false);
    });

    it('ignora respuestas raras o sin compilación conocida', () => {
        expect(isNewerBuild('abc', null)).toBe(false);
        expect(isNewerBuild('abc', { build: '' })).toBe(false);
        expect(isNewerBuild('abc', '<html>' as unknown)).toBe(false);
        expect(isNewerBuild('', { build: 'def' })).toBe(false);
    });
});
