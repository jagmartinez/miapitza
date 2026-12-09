import { describe, expect, it } from '@jest/globals';
import { assertDotEligible } from '../../../dot-connector/eligibility';
import type { AuthContext, AuthContextResult } from '../../../services/auth-context.service';

function ctx(over: Partial<AuthContext> = {}): AuthContext {
    return {
        userId: 7, role: 'ADMIN', roles: ['ADMIN'], companyId: 3, timezone: 'America/Mexico_City',
        permissions: [], accountType: 'INTERNAL', passwordChangeRequired: false, companyActive: true,
        authStamp: 'a'.repeat(64), ...over,
    };
}

const ok = (over: Partial<AuthContext> = {}): AuthContextResult => ({ ok: true, ctx: ctx(over) });

describe('assertDotEligible', () => {
    it('CAJERO → SIN_ALCANCE_EMPRESA', () => {
        const r = assertDotEligible(ok({ role: 'CAJERO', roles: ['CAJERO', 'MESERO'], branchId: 12 }));
        expect(r).toMatchObject({ ok: false, motivo: 'SIN_ALCANCE_EMPRESA' });
        expect(!r.ok && r.mensaje.length > 0).toBe(true);
    });

    it('SUPERADMIN con empresa inactiva → EMPRESA_INACTIVA', () => {
        const r = assertDotEligible(ok({ role: 'SUPERADMIN', roles: ['SUPERADMIN'], companyActive: false }));
        expect(r).toMatchObject({ ok: false, motivo: 'EMPRESA_INACTIVA' });
    });

    it('passwordChangeRequired → CAMBIO_CONTRASENA_PENDIENTE', () => {
        const r = assertDotEligible(ok({ passwordChangeRequired: true }));
        expect(r).toMatchObject({ ok: false, motivo: 'CAMBIO_CONTRASENA_PENDIENTE' });
    });

    it('ok:false → USUARIO_NO_VALIDO', () => {
        for (const reason of ['USER_NOT_FOUND_OR_INACTIVE', 'NO_COMPANY', 'COMPANY_OR_BRANCH_INACTIVE', 'BRANCH_NOT_ALLOWED'] as const) {
            expect(assertDotEligible({ ok: false, reason })).toMatchObject({ ok: false, motivo: 'USUARIO_NO_VALIDO' });
        }
    });

    it('ADMIN → ok', () => {
        const input = ok();
        expect(assertDotEligible(input)).toEqual(input);
    });

    it('rol secundario ADMIN cuenta como alcance de empresa', () => {
        expect(assertDotEligible(ok({ role: 'GERENTE', roles: ['GERENTE', 'ADMIN'] })).ok).toBe(true);
    });
});
