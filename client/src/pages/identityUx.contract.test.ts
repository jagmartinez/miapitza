import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';

const read = (path: string) => readFileSync(new URL(path, import.meta.url), 'utf8');
const login = read('./Login.tsx');
const loginCss = read('./Login.css');
const profile = read('./Profile.tsx');
const profileCss = read('./Profile.css');

describe('identity surfaces UX contract', () => {
    it('keeps authentication, 2FA, errors and accessible controls intact', () => {
        expect(login).toContain('login(username, password, needs2FA ? twoFactorCode : undefined)');
        expect(login).toContain('result?.requires2FA');
        expect(login).toContain('role="alert"');
        expect(login).toContain('autoComplete="one-time-code"');
        expect(login).toContain("twoFactorCode.length !== 6");
        expect(login).toContain("navigate(takeReturnPath() ?? '/dashboard', { replace: true })");
    });

    it('aligns login depth, panel, border and radius with the authenticated shell palette', () => {
        expect(loginCss).toContain('--login-bg: var(--ui-bg)');
        expect(loginCss).toContain('--login-panel: var(--ui-surface)');
        expect(loginCss).toContain('--login-border: var(--ui-border)');
        expect(loginCss).toContain('width: min(100%, 1700px)');
        expect(loginCss).toContain('@media (prefers-reduced-motion: reduce)');
    });

    it('models Profile as identity, company, security and HR access center', () => {
        expect(profile).toContain('Centro de cuenta');
        expect(profile).toContain('Seguridad de la cuenta');
        expect(profile).not.toContain('Administrar mi cuenta');
        expect(profile).toContain("user?.accountType === 'INTERNAL' && Boolean(user.employeeId)");
        expect(profile).toContain('Esta cuenta todavía no está vinculada a un empleado');
        expect(profile).toContain('Expediente laboral vinculado');
        expect(profile).toContain('ariaLabel="Secciones de mi perfil"');
        expect(profile).toContain('Promise.allSettled');
    });

    it('keeps Profile compact and makes Mi RH cards the primary navigation', () => {
        expect(profile).not.toContain('<aside className="profile-sidebar">');
        expect(profile).not.toContain('<MyHrNav />');
        expect(profile).toContain('className="profile-hr-grid"');
        expect(profile).toContain('to="/rh/mi-portal/horario"');
        expect(profile).toContain('to="/rh/marcaje"');
        expect(profile).toContain('to="/rh/biometria"');
        expect(profileCss).toContain('max-width: 880px');
        expect(profileCss).toContain('grid-template-columns: repeat(3, minmax(0, 1fr))');
        expect(profileCss).not.toMatch(/#[0-9a-fA-F]{3,8}\b|rgba?\(/);
    });
});
