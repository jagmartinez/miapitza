import { getZonedParts, isValidTimeZone, zonedDateTimeToUtc } from '../../utils/timezone';

/**
 * Horario de silencio con horas locales enteras. `inicio === fin` lo desactiva;
 * `inicio > fin` cruza la medianoche. Una zona inválida cae a UTC sin lanzar.
 */
const zona = (tz: string): string => (isValidTimeZone(tz) ? tz : 'UTC');

export function enSilencio(now: Date, tz: string, inicio: number, fin: number): boolean {
    if (inicio === fin) return false;
    const h = getZonedParts(now, zona(tz)).hour;
    return inicio < fin ? h >= inicio && h < fin : h >= inicio || h < fin;
}

/** Instante en que termina el silencio vigente; fuera de silencio devuelve `now`. */
export function finDelSilencio(now: Date, tz: string, inicio: number, fin: number): Date {
    if (!enSilencio(now, tz, inicio, fin)) return now;
    const z = zona(tz);
    const p = getZonedParts(now, z);
    // Cruza medianoche y ya pasó el inicio: el fin es mañana.
    const dia = inicio > fin && p.hour >= inicio ? 1 : 0;
    const base = new Date(Date.UTC(p.year, p.month - 1, p.day + dia));
    return zonedDateTimeToUtc(
        { year: base.getUTCFullYear(), month: base.getUTCMonth() + 1, day: base.getUTCDate(), hour: fin, minute: 0, second: 0 },
        z,
        'later',
    );
}
