import { describe, expect, it } from '@jest/globals';
import { enSilencio, finDelSilencio } from '../../../dot-connector/novedades/silencio';

const TZ = 'America/Managua'; // UTC-6, sin horario de verano
/** Hora local de Managua en el día 2026-12-10 como instante UTC. */
const local = (day: number, hh: number, mm = 0) => new Date(Date.UTC(2026, 11, day, hh + 6, mm));

describe('tabla de silencio (America/Managua)', () => {
    it.each([
        ['23:30', local(10, 23, 30), 23, 7, true, local(11, 7).toISOString()],
        ['06:59', local(10, 6, 59), 23, 7, true, local(10, 7).toISOString()],
        ['07:00', local(10, 7), 23, 7, false, null],
        ['22:59', local(10, 22, 59), 23, 7, false, null],
        ['03:00 con 1-5', local(10, 3), 1, 5, true, local(10, 5).toISOString()],
        ['06:00 con 1-5', local(10, 6), 1, 5, false, null],
        ['cualquier hora con 7-7 (08:00)', local(10, 8), 7, 7, false, null],
        ['cualquier hora con 7-7 (03:00)', local(10, 3), 7, 7, false, null],
    ])('%s', (_n, now, inicio, fin, silencio, finEsperado) => {
        expect(enSilencio(now as Date, TZ, inicio as number, fin as number)).toBe(silencio);
        if (finEsperado) expect(finDelSilencio(now as Date, TZ, inicio as number, fin as number).toISOString()).toBe(finEsperado);
    });

    it('23:30 → 13:00Z del día siguiente', () => {
        expect(finDelSilencio(local(10, 23, 30), TZ, 23, 7).toISOString()).toBe('2026-12-11T13:00:00.000Z');
    });

    it('medianoche exacta está en silencio y termina a las 07:00 de ese día', () => {
        expect(enSilencio(local(11, 0), TZ, 23, 7)).toBe(true);
        expect(finDelSilencio(local(11, 0), TZ, 23, 7).toISOString()).toBe(local(11, 7).toISOString());
    });

    it('tz inválida → UTC sin lanzar', () => {
        const a = new Date('2026-12-10T23:30:00.000Z');
        expect(() => enSilencio(a, 'No/Existe', 23, 7)).not.toThrow();
        expect(enSilencio(a, 'No/Existe', 23, 7)).toBe(true);
        expect(finDelSilencio(a, 'No/Existe', 23, 7).toISOString()).toBe('2026-12-11T07:00:00.000Z');
        expect(enSilencio(new Date('2026-12-10T12:00:00.000Z'), 'No/Existe', 23, 7)).toBe(false);
    });

    it('fuera de silencio finDelSilencio devuelve el mismo instante', () => {
        const now = local(10, 12);
        expect(finDelSilencio(now, TZ, 23, 7)).toEqual(now);
    });
});
