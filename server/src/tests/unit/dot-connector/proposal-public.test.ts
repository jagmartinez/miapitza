import { describe, expect, it } from '@jest/globals';
import { decisionInterna, decisionPublica, estadoPublico, tipoPublico } from '../../../dot-connector/proposals/public';

const now = new Date('2026-12-10T12:00:00Z');
const future = new Date(now.getTime() + 60_000);
const past = new Date(now.getTime() - 60_000);

describe('estadoPublico', () => {
    it('mapea cada estado', () => {
        expect(estadoPublico({ status: 'PENDING_CONFIRMATION', expiresAt: future }, now)).toBe('pendiente');
        expect(estadoPublico({ status: 'PENDING_CONFIRMATION', expiresAt: past }, now)).toBe('vencida');
        expect(estadoPublico({ status: 'PENDING_CONFIRMATION', expiresAt: now }, now)).toBe('vencida');
        expect(estadoPublico({ status: 'APPLYING', expiresAt: past }, now)).toBe('aplicando');
        expect(estadoPublico({ status: 'CONFIRMED', expiresAt: past }, now)).toBe('confirmada');
        expect(estadoPublico({ status: 'DECLINED', expiresAt: future }, now)).toBe('descartada');
        expect(estadoPublico({ status: 'EXPIRED', expiresAt: past }, now)).toBe('vencida');
        expect(estadoPublico({ status: 'CANCELLED', expiresAt: future }, now)).toBe('cancelada');
        expect(estadoPublico({ status: 'FAILED', expiresAt: future }, now)).toBe('fallida');
    });
});

describe('tipo y decisión públicos', () => {
    it('mapea tipo y decisión', () => {
        expect(tipoPublico('OVERTIME')).toBe('HORAS_EXTRA');
        expect(tipoPublico('LEAVE')).toBe('PERMISO');
        expect(decisionPublica('APPROVED')).toBe('APROBAR');
        expect(decisionPublica('REJECTED')).toBe('RECHAZAR');
    });
    it('decisionInterna es la inversa de decisionPublica', () => {
        for (const d of ['APPROVED', 'REJECTED'] as const) expect(decisionInterna(decisionPublica(d))).toBe(d);
    });
});
