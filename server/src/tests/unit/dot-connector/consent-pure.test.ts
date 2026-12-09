import { describe, expect, it } from '@jest/globals';
import type { DotConfig } from '../../../dot-connector/config';
import { applyConsentScopes, buildRedirect, consentCsp, displayNameFor, normalizeScopes } from '../../../dot-connector/consent';

// URL de prueba inventada (fixture); no se copia a producción.
const CB = 'https://chatgpt.com/connector/oauth/cb';

function makeCfg(over: Partial<DotConfig> = {}): DotConfig {
    return {
        publicBaseUrl: 'https://dot.test',
        resourceUrl: 'https://dot.test/mcp',
        publicOrigin: 'https://dot.test',
        webAppUrl: 'https://app.dot.test',
        redirectUriAllowlist: [CB, 'http://localhost:6274/cb', 'https://chatgpt.com/otro/cb'],
        cimdHostAllowlist: [],
        encKey: Buffer.alloc(32, 7),
        encKeyVersion: 1,
        refreshGraceMs: 60_000,
        ...over,
    };
}

describe('normalizeScopes', () => {
    it("[''] equivale a ausente → ['dot:read']", () => {
        expect(normalizeScopes([''])).toEqual(['dot:read']);
    });

    it("undefined y [] → ['dot:read']", () => {
        expect(normalizeScopes(undefined)).toEqual(['dot:read']);
        expect(normalizeScopes([])).toEqual(['dot:read']);
    });

    it('lo pedido nunca otorga: siempre [\'dot:read\'], también si pide dot:hr.decide', () => {
        expect(normalizeScopes(['dot:read'])).toEqual(['dot:read']);
        expect(normalizeScopes(['dot:read', 'dot:hr.decide', 'dot:read'])).toEqual(['dot:read']);
        expect(normalizeScopes(['dot:hr.decide'])).toEqual(['dot:read']);
        expect(normalizeScopes(['dot:admin'])).toEqual(['dot:read']);
    });
});

describe('applyConsentScopes', () => {
    it('solo la casilla otorga dot:hr.decide', () => {
        expect(applyConsentScopes(true)).toEqual(['dot:read', 'dot:hr.decide']);
        expect(applyConsentScopes(false)).toEqual(['dot:read']);
    });
});

describe('buildRedirect', () => {
    it('conserva la query previa y codifica state', () => {
        const out = new URL(buildRedirect('https://chatgpt.com/cb?x=1', 'CODE', 'a&code=x'));
        expect(out.searchParams.get('x')).toBe('1');
        expect(out.searchParams.getAll('code')).toEqual(['CODE']);
        expect(out.searchParams.get('state')).toBe('a&code=x');
    });

    it('sin state no agrega el parámetro', () => {
        const out = new URL(buildRedirect(CB, 'CODE'));
        expect(out.searchParams.has('state')).toBe(false);
        expect(out.searchParams.get('code')).toBe('CODE');
    });
});

describe('consentCsp', () => {
    it('incluye los orígenes de la allowlist', () => {
        expect(consentCsp(makeCfg())).toBe(
            "default-src 'none'; style-src 'unsafe-inline'; form-action 'self' https://chatgpt.com http://localhost:6274; frame-ancestors 'none'; base-uri 'none'",
        );
    });

    it("con allowlist vacía solo 'self'", () => {
        expect(consentCsp(makeCfg({ redirectUriAllowlist: [] }))).toContain("form-action 'self';");
    });
});

describe('displayNameFor', () => {
    it('ChatGPT solo para chatgpt.com, *.chatgpt.com y *.openai.com', () => {
        expect(displayNameFor(CB)).toBe('ChatGPT (chatgpt.com)');
        expect(displayNameFor('https://a.chatgpt.com/cb')).toBe('ChatGPT (a.chatgpt.com)');
        expect(displayNameFor('https://platform.openai.com/cb')).toBe('ChatGPT (platform.openai.com)');
        expect(displayNameFor('https://evilchatgpt.com/cb')).toBe('Aplicación externa (evilchatgpt.com)');
        expect(displayNameFor('https://chatgpt.com.evil.example/cb')).toBe('Aplicación externa (chatgpt.com.evil.example)');
        expect(displayNameFor('http://localhost:6274/cb')).toBe('Aplicación externa (localhost:6274)');
    });
});
